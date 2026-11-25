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
#[derive(Debug, Clone)]
pub(crate) struct PairingMaterial {
    pub pairing_id: String,
    secret: Zeroizing<[u8; 32]>,
}

impl PairingMaterial {
    pub(crate) fn secret(&self) -> &[u8; 32] {
        &self.secret
    }

    pub(crate) fn secret_owned(&self) -> Zeroizing<[u8; 32]> {
        self.secret.clone()
    }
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

    Ok(PairingMaterial { pairing_id, secret })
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

    Ok(PairingMaterial { pairing_id, secret })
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
        "version": 2,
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

fn envelope_aad(
    pairing_id: &str,
    envelope_id: &str,
    from_peer_id: &str,
    from_display_name: &str,
    sent_at: &str,
) -> Vec<u8> {
    let mut aad = Vec::new();
    aad.extend_from_slice(b"comms-aad-v1:");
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
