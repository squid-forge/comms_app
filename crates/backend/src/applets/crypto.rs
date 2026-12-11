use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit, Payload},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use time::{Duration, OffsetDateTime};

use crate::support::util::{b64, now, random_id, random_nonce, unb64};
use zeroize::Zeroizing;

/// Reject envelopes whose `sentAt` differs from the receiver's wall clock by
/// more than this window. The dedup map (`seen_peer_envelope_ids`,
/// 32 768 entries) is the primary replay defense and is persisted with a hash
/// scoped to each retained pairing; this freshness window bounds replay after
/// capacity eviction. It does
/// not protect a compromised pairing key, which can authenticate newly forged
/// envelopes. The window is generous because peers may have skewed clocks and
/// the system intentionally has no NTP requirement. Freshness therefore trusts
/// the host wall clock: administrators must keep it reasonably synchronized,
/// and a local clock rollback can delay expiry until corrected.
pub(crate) const ENVELOPE_FRESHNESS_WINDOW_SECONDS: i64 = 24 * 60 * 60;

/// AES-256-GCM authenticated envelope key plus a public, non-secret pairing
/// identifier derived from the same material.
///
/// Once a post-quantum upgrade completes, `hybrid` holds an ML-KEM-768-backed
/// envelope key and outbound envelopes switch to `version: 3`. The classical
/// secret is retained so in-flight `version: 2` envelopes (including the
/// upgrade exchange itself) keep decrypting.
#[derive(Debug, Clone)]
pub(crate) struct PairingMaterial {
    pub pairing_id: String,
    secret: Zeroizing<[u8; 32]>,
    hybrid: Option<Zeroizing<[u8; 32]>>,
    /// Whether the peer has proven possession of the hybrid key (by sending a
    /// version-3 envelope) or produced it (by confirming our offer). Outbound
    /// envelopes stay classical until then so no message is ever unreadable.
    send_hybrid: bool,
}

/// Envelope version for the classical invite + X25519 bound key.
pub(crate) const ENVELOPE_VERSION_CLASSICAL: u64 = 2;
/// Envelope version for the hybrid key upgraded with ML-KEM-768.
pub(crate) const ENVELOPE_VERSION_HYBRID: u64 = 3;

impl PairingMaterial {
    pub(crate) fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

    pub(crate) fn secret_owned(&self) -> Zeroizing<[u8; 32]> {
        self.secret.clone()
    }

    /// The key an outbound envelope should use right now.
    pub(crate) fn active_secret(&self) -> (&[u8; 32], u64) {
        match (&self.hybrid, self.send_hybrid) {
            (Some(hybrid), true) => (hybrid, ENVELOPE_VERSION_HYBRID),
            _ => (&self.secret, ENVELOPE_VERSION_CLASSICAL),
        }
    }

    /// Whether this pairing has completed a post-quantum upgrade.
    pub(crate) fn hybrid_secret(&self) -> Option<&Zeroizing<[u8; 32]>> {
        self.hybrid.as_ref()
    }

    /// Install the ML-KEM-backed envelope key for this pairing.
    pub(crate) fn install_hybrid(&mut self, hybrid: Zeroizing<[u8; 32]>) {
        self.hybrid = Some(hybrid);
    }

    /// Mark outbound envelopes as hybrid. Only safe once the peer can read
    /// them: after it confirmed our offer, or after it sent us a hybrid
    /// envelope.
    pub(crate) fn enable_hybrid_sends(&mut self) {
        self.send_hybrid = self.hybrid.is_some();
    }

    /// Encrypt one payload with the currently active envelope key.
    pub(crate) fn encrypt_payload(
        &self,
        from_peer_id: &str,
        from_display_name: &str,
        payload: Value,
    ) -> Result<Value, String> {
        let (secret, version) = self.active_secret();
        encrypt_payload_versioned(
            &self.pairing_id,
            secret,
            from_peer_id,
            from_display_name,
            payload,
            version,
        )
    }

    /// Decrypt one envelope with the key its `version` selects. Version 2
    /// always uses the classical secret so pre-upgrade traffic keeps working.
    pub(crate) fn decrypt_payload(&self, envelope: &Value) -> Result<Value, String> {
        let version = envelope_version(envelope);
        if version == ENVELOPE_VERSION_HYBRID {
            let hybrid = self
                .hybrid
                .as_ref()
                .ok_or_else(|| "post-quantum envelope key is not available".to_string())?;
            decrypt_payload_versioned(hybrid, envelope, version)
        } else {
            decrypt_payload_versioned(&self.secret, envelope, ENVELOPE_VERSION_CLASSICAL)
        }
    }
}

/// Read the envelope version, defaulting to the classical version so
/// historical envelopes without an explicit version keep decrypting.
pub(crate) fn envelope_version(envelope: &Value) -> u64 {
    envelope
        .get("version")
        .and_then(Value::as_u64)
        .unwrap_or(ENVELOPE_VERSION_CLASSICAL)
}

/// Derive the symmetric pairing secret from the two peers' invite keys.
///
/// The derivation is intentionally symmetric (the two invite keys are sorted
/// before hashing) so both peers converge on the same secret without a round
/// trip. It relies on the invite keys being high-entropy shared secrets: the
/// backend generates them with 32 bytes of OS randomness via
/// `support::util::token("osi_invite", 32)`, so offline brute-force is not
/// feasible. If a future protocol revision allows user-chosen invite strings,
/// switch this to an HKDF + salt + work factor (e.g. Argon2) before relaxing
/// the entropy assumption. `bind_identity_pairing` mixes in the X25519
/// shared secret as additional hardening so an attacker who somehow obtains
/// the invite keys still cannot forge a pairing without one peer's identity
/// private key.
pub(crate) fn derive_invite_pairing(
    local_invite_key: &str,
    peer_invite_key: &str,
) -> Result<PairingMaterial, String> {
    let local = local_invite_key.trim();
    let peer = peer_invite_key.trim();
    if local.is_empty() || peer.is_empty() {
        return Err("both invite keys are required".to_string());
    }

    let mut ordered = [local, peer];
    ordered.sort();
    let seed = Zeroizing::new(
        format!("comms-app-invite-pair-v2:{}:{}", ordered[0], ordered[1]).into_bytes(),
    );
    let secret = sha256_zeroizing(&seed);
    let pairing_id_seed =
        Zeroizing::new(format!("comms-app-pairing-id-v2:{}", b64(secret.as_ref())).into_bytes());
    let pairing_id = b64(sha256_zeroizing(&pairing_id_seed).as_ref());

    Ok(PairingMaterial {
        pairing_id,
        secret,
        hybrid: None,
        send_hybrid: false,
    })
}

/// Mix the X25519-derived shared secret into the pairing material so the
/// envelope key depends on both invite keys *and* the peers' long-term
/// identity keys. See `derive_invite_pairing` for the threat model.
pub(crate) fn bind_identity_pairing(
    invite_pairing: PairingMaterial,
    identity_shared_secret: &[u8; 32],
    local_identity_public_key: &str,
    peer_identity_public_key: &str,
) -> Result<PairingMaterial, String> {
    let local = local_identity_public_key.trim();
    let peer = peer_identity_public_key.trim();
    if local.is_empty() || peer.is_empty() {
        return Err("both identity public keys are required".to_string());
    }
    let mut ordered = [local, peer];
    ordered.sort();
    let mut input = Zeroizing::new(Vec::new());
    input.extend_from_slice(b"comms-app-identity-bound-pair-v3:");
    input.extend_from_slice(invite_pairing.secret());
    input.extend_from_slice(b":");
    input.extend_from_slice(identity_shared_secret);
    input.extend_from_slice(b":");
    input.extend_from_slice(ordered[0].as_bytes());
    input.extend_from_slice(b":");
    input.extend_from_slice(ordered[1].as_bytes());
    let secret = sha256_zeroizing(&input);
    let pairing_id_seed = Zeroizing::new(
        format!(
            "comms-app-identity-bound-pairing-id-v3:{}",
            b64(secret.as_ref())
        )
        .into_bytes(),
    );
    let pairing_id = b64(sha256_zeroizing(&pairing_id_seed).as_ref());

    Ok(PairingMaterial {
        pairing_id,
        secret,
        hybrid: None,
        send_hybrid: false,
    })
}

/// Derive the stable, opaque identifier for one pair of long-term device
/// identities. Invite rotation intentionally does not participate in this
/// derivation: it changes the transport pairing/key epoch, not the relationship.
///
/// The identifier is safe to expose to the local client because it is derived
/// from the X25519 shared secret, not from public fingerprints alone. It must
/// still be treated as private metadata and kept out of diagnostics.
pub(crate) fn derive_relationship_id(
    identity_shared_secret: &[u8; 32],
    local_identity_public_key: &str,
    peer_identity_public_key: &str,
) -> Result<String, String> {
    let local = local_identity_public_key.trim();
    let peer = peer_identity_public_key.trim();
    if local.is_empty() || peer.is_empty() {
        return Err("both identity public keys are required".to_string());
    }
    let mut ordered = [local, peer];
    ordered.sort();
    let mut input = Zeroizing::new(Vec::new());
    input.extend_from_slice(b"comms-app-relationship-id-v1:");
    input.extend_from_slice(identity_shared_secret);
    input.extend_from_slice(b":");
    input.extend_from_slice(ordered[0].as_bytes());
    input.extend_from_slice(b":");
    input.extend_from_slice(ordered[1].as_bytes());
    Ok(format!("rel_{}", b64(sha256_zeroizing(&input).as_ref())))
}

fn sha256_zeroizing(bytes: &[u8]) -> Zeroizing<[u8; 32]> {
    Zeroizing::new(Sha256::digest(bytes).into())
}

pub(crate) fn encrypt_payload(
    pairing_id: &str,
    secret: &[u8; 32],
    from_peer_id: &str,
    from_display_name: &str,
    payload: Value,
) -> Result<Value, String> {
    encrypt_payload_versioned(
        pairing_id,
        secret,
        from_peer_id,
        from_display_name,
        payload,
        ENVELOPE_VERSION_CLASSICAL,
    )
}

/// Encrypt one payload under a specific envelope version. The version selects
/// the AAD domain so a stripped or escalated `version` field can never
/// reinterpret an envelope under a different key.
pub(crate) fn encrypt_payload_versioned(
    pairing_id: &str,
    secret: &[u8; 32],
    from_peer_id: &str,
    from_display_name: &str,
    payload: Value,
    version: u64,
) -> Result<Value, String> {
    let nonce = random_nonce();
    let envelope_id = random_id("env");
    let sent_at = now();
    let cipher = Aes256Gcm::new_from_slice(secret).map_err(|error| error.to_string())?;
    let plaintext = Zeroizing::new(
        serde_json::to_vec(&json!({
            "messageId": random_id("msg"),
            "sentAt": &sent_at,
            "payload": payload,
        }))
        .map_err(|error| error.to_string())?,
    );
    let aad = envelope_aad(
        pairing_id,
        &envelope_id,
        from_peer_id,
        from_display_name,
        &sent_at,
        version,
    );
    let ciphertext = cipher
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: plaintext.as_ref(),
                aad: aad.as_ref(),
            },
        )
        .map_err(|_| "failed to encrypt payload".to_string())?;

    Ok(json!({
        "version": version,
        "pairingId": pairing_id,
        "envelopeId": envelope_id,
        "kind": "secure",
        "fromPeerId": from_peer_id,
        "fromDisplayName": from_display_name,
        "sentAt": sent_at,
        "body": {
            "nonce": b64(&nonce),
            "ciphertext": b64(&ciphertext),
        }
    }))
}

pub(crate) fn decrypt_payload(secret: &[u8; 32], envelope: &Value) -> Result<Value, String> {
    decrypt_payload_versioned(secret, envelope, envelope_version(envelope))
}

/// Decrypt one envelope under a specific envelope version. The caller selects
/// the version (and therefore the key) from the envelope's own `version`
/// field; the field is bound into the AAD below.
pub(crate) fn decrypt_payload_versioned(
    secret: &[u8; 32],
    envelope: &Value,
    version: u64,
) -> Result<Value, String> {
    if envelope_version(envelope) != version {
        return Err("secure envelope version does not match its key".to_string());
    }
    if !matches!(
        version,
        ENVELOPE_VERSION_CLASSICAL | ENVELOPE_VERSION_HYBRID
    ) {
        return Err("unsupported secure envelope version".to_string());
    }
    let body = envelope
        .get("body")
        .ok_or_else(|| "missing secure envelope body".to_string())?;
    let nonce = body
        .get("nonce")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing secure envelope nonce".to_string())
        .and_then(unb64)?;
    let ciphertext = body
        .get("ciphertext")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing secure envelope ciphertext".to_string())
        .and_then(unb64)?;

    if nonce.len() != 12 {
        return Err("invalid secure envelope nonce".to_string());
    }
    let nonce: [u8; 12] = nonce
        .try_into()
        .map_err(|_| "invalid secure envelope nonce".to_string())?;

    let pairing_id = envelope
        .get("pairingId")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing pairing id".to_string())?;
    let envelope_id = envelope
        .get("envelopeId")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing envelope id".to_string())?;
    let from_peer_id = envelope
        .get("fromPeerId")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing from peer id".to_string())?;
    let from_display_name = envelope
        .get("fromDisplayName")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing from display name".to_string())?;
    let sent_at = envelope
        .get("sentAt")
        .and_then(Value::as_str)
        .ok_or_else(|| "missing sent at".to_string())?;
    let aad = envelope_aad(
        pairing_id,
        envelope_id,
        from_peer_id,
        from_display_name,
        sent_at,
        version,
    );

    let cipher = Aes256Gcm::new_from_slice(secret).map_err(|error| error.to_string())?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                (&nonce).into(),
                Payload {
                    msg: ciphertext.as_ref(),
                    aad: aad.as_ref(),
                },
            )
            .map_err(|_| "failed to decrypt payload".to_string())?,
    );
    let mut value =
        serde_json::from_slice::<Value>(&plaintext).map_err(|error| error.to_string())?;
    // Check time only after GCM authentication so unauthenticated metadata
    // cannot select a distinct rejection path. The encrypted copy must match
    // the authenticated outer timestamp exactly.
    enforce_freshness(sent_at)?;
    if value.get("sentAt").and_then(Value::as_str) != Some(sent_at) {
        return Err("secure envelope timestamps do not match".to_string());
    }
    value
        .get_mut("payload")
        .map(std::mem::take)
        .ok_or_else(|| "secure payload was empty".to_string())
}

/// Parse `sent_at` as RFC 3339 and reject malformed or stale envelopes.
fn enforce_freshness(sent_at: &str) -> Result<(), String> {
    let parsed =
        time::OffsetDateTime::parse(sent_at, &time::format_description::well_known::Rfc3339)
            .map_err(|_| "secure envelope sentAt is not valid RFC 3339".to_string())?;
    let now = OffsetDateTime::now_utc();
    let skew = (now - parsed).abs();
    if skew > Duration::seconds(ENVELOPE_FRESHNESS_WINDOW_SECONDS) {
        return Err("secure envelope is outside the freshness window".to_string());
    }
    Ok(())
}

/// Associated-data binding for one envelope. The classical domain is kept
/// byte-identical across releases so pre-upgrade peers keep interop; hybrid
/// envelopes bind their version so a downgraded `version` field can never be
/// reinterpreted under the classical key.
fn envelope_aad(
    pairing_id: &str,
    envelope_id: &str,
    from_peer_id: &str,
    from_display_name: &str,
    sent_at: &str,
    version: u64,
) -> Vec<u8> {
    let mut aad = Vec::new();
    if version == ENVELOPE_VERSION_CLASSICAL {
        aad.extend_from_slice(b"comms-aad-v1:");
        push_aad_field(&mut aad, pairing_id.as_bytes());
        push_aad_field(&mut aad, envelope_id.as_bytes());
        push_aad_field(&mut aad, from_peer_id.as_bytes());
        push_aad_field(&mut aad, from_display_name.as_bytes());
        push_aad_field(&mut aad, sent_at.as_bytes());
        return aad;
    }
    aad.extend_from_slice(b"comms-aad-v3:");
    push_aad_field(&mut aad, &version.to_le_bytes());
    push_aad_field(&mut aad, pairing_id.as_bytes());
    push_aad_field(&mut aad, envelope_id.as_bytes());
    push_aad_field(&mut aad, from_peer_id.as_bytes());
    push_aad_field(&mut aad, from_display_name.as_bytes());
    push_aad_field(&mut aad, sent_at.as_bytes());
    aad
}

fn push_aad_field(out: &mut Vec<u8>, value: &[u8]) {
    out.extend_from_slice(&(value.len() as u64).to_le_bytes());
    out.extend_from_slice(value);
}

#[cfg(test)]
#[path = "crypto_tests.rs"]
mod tests;
