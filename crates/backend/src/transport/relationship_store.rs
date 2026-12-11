//! Retained peer relationship key material and active-conversation selection.

use crate::applets;
use crate::domain::config::{ContactSettings, PeerSettings, normalize_contacts, trim_limited};
use crate::domain::identity::fingerprint_for_public_key_b64;
use crate::domain::state::{AppState, InnerState};
use crate::domain::storage::normalized_peer_label;
use crate::server::boot::AppError;
use crate::transport::connection_policy::ConnectionPolicy;
use time::OffsetDateTime;

// Keep backend key retention aligned with the authoritative contact roster;
// otherwise a 65th hidden relationship could consume resources without being
// selectable or removable from the UI.
pub(crate) const MAX_RETAINED_RELATIONSHIPS: usize = crate::domain::config::MAX_CONTACTS;

pub(crate) fn apply_peer_settings_locked(
    inner: &mut InnerState,
    peer: PeerSettings,
) -> Result<(), AppError> {
    let previous_peer = inner.settings.peer.clone();
    let previous_pairing_id = inner.settings.peer.pairing_id.clone();
    let capsule_addr = trim_limited(&peer.capsule_addr, 8192);
    if !capsule_addr.is_empty() {
        ConnectionPolicy::default()
            .validate_peer_capsule_addr(&capsule_addr)
            .map_err(AppError::bad_request)?;
    }
    let peer_invite_key = peer.peer_invite_key.trim().to_string();
    let peer_identity_public_key = peer.peer_identity_public_key.trim().to_string();
    let peer_identity_fingerprint = peer.peer_identity_fingerprint.trim().to_string();
    let supplied_local_invite_key = peer.local_invite_key.trim().to_string();
    if !peer_invite_key.is_empty() && !valid_handshake_token(&peer_invite_key, 128) {
        return Err(AppError::bad_request("peer invite key is invalid"));
    }
    if !peer_identity_public_key.is_empty() && !valid_handshake_token(&peer_identity_public_key, 64)
    {
        return Err(AppError::bad_request("peer identity public key is invalid"));
    }
    if !peer_identity_fingerprint.is_empty()
        && !valid_handshake_token(&peer_identity_fingerprint, 64)
    {
        return Err(AppError::bad_request(
            "peer identity fingerprint is invalid",
        ));
    }
    if !supplied_local_invite_key.is_empty()
        && !valid_handshake_token(&supplied_local_invite_key, 128)
    {
        return Err(AppError::bad_request("local invite key is invalid"));
    }
    let (pairing, relationship_id, local_invite_key) = if peer_invite_key.is_empty() {
        (None, String::new(), String::new())
    } else {
        if peer_identity_public_key.is_empty() {
            return Err(AppError::bad_request(
                "peer identity public key is required in handshake links",
            ));
        }
        let local_identity = inner.identity_keypair.public_identity();
        if peer_invite_key == inner.client_invite_key
            || peer_identity_public_key == local_identity.public_key
        {
            return Err(AppError::bad_request(
                "cannot pair this instance with its own handshake link",
            ));
        }
        if !peer_identity_fingerprint.is_empty() {
            let expected_fingerprint = fingerprint_for_public_key_b64(&peer_identity_public_key)
                .map_err(AppError::bad_request)?;
            if expected_fingerprint != peer_identity_fingerprint {
                return Err(AppError::bad_request(
                    "peer identity fingerprint does not match public key",
                ));
            }
        }
        let identity_secret = inner
            .identity_keypair
            .derive_peer_key(&peer_identity_public_key)
            .map_err(AppError::bad_request)?;
        let relationship_id = applets::crypto::derive_relationship_id(
            &identity_secret,
            &local_identity.public_key,
            &peer_identity_public_key,
        )
        .map_err(AppError::bad_request)?;
        // Re-applying the same remote link is idempotent even after the next
        // one-use local invitation has been generated. A changed remote link
        // for the same long-term identity intentionally consumes the current
        // invitation and creates a fresh pairing epoch.
        let local_invite_key = if !supplied_local_invite_key.is_empty() {
            supplied_local_invite_key.clone()
        } else {
            inner
                .relationships
                .get(&relationship_id)
                .filter(|saved| saved.peer_invite_key == peer_invite_key)
                .map(|saved| saved.local_invite_key.clone())
                .filter(|saved| !saved.is_empty())
                .unwrap_or_else(|| inner.client_invite_key.clone())
        };
        let invite_pairing =
            applets::crypto::derive_invite_pairing(&local_invite_key, &peer_invite_key)
                .map_err(AppError::bad_request)?;
        let mut pairing = applets::crypto::bind_identity_pairing(
            invite_pairing,
            &identity_secret,
            &local_identity.public_key,
            &peer_identity_public_key,
        )
        .map_err(AppError::bad_request)?;
        // Re-attach a retained post-quantum upgrade, but only for the exact
        // pairing epoch it was derived under: a re-pair must renegotiate.
        if peer.pairing_hybrid_pairing_id == pairing.pairing_id
            && !peer.pairing_hybrid_secret.is_empty()
            && let Some(hybrid) = decode_hybrid_secret(&peer.pairing_hybrid_secret)
        {
            pairing.install_hybrid(hybrid);
            if peer.pairing_hybrid_ready {
                pairing.enable_hybrid_sends();
            }
        }
        (Some(pairing), relationship_id, local_invite_key)
    };
    let pairing_id = pairing
        .as_ref()
        .map(|material| material.pairing_id.clone())
        .unwrap_or_default();
    let previous_relationship =
        if previous_peer.relationship_id == relationship_id && !relationship_id.is_empty() {
            Some(previous_peer.clone())
        } else {
            inner.relationships.get(&relationship_id).cloned()
        };
    let verified = !pairing_id.is_empty()
        && previous_relationship
            .as_ref()
            .filter(|saved| saved.pairing_id == pairing_id)
            .map(|saved| saved.verified)
            .unwrap_or(peer.verified);
    // A re-pair with a refreshed advertisement replaces what was learned;
    // re-applying the same link keeps capabilities learned since.
    let peer_capabilities = peer.peer_capabilities.or_else(|| {
        previous_relationship
            .as_ref()
            .filter(|saved| saved.pairing_id == pairing_id)
            .and_then(|saved| saved.peer_capabilities.clone())
    });
    let normalized_peer = PeerSettings {
        label: normalized_peer_label(&peer.label),
        capsule_addr,
        peer_invite_key,
        peer_identity_public_key,
        peer_identity_fingerprint,
        local_invite_key,
        relationship_id,
        pairing_id,
        verified,
        peer_capabilities,
        pairing_hybrid_secret: peer.pairing_hybrid_secret,
        pairing_hybrid_pairing_id: peer.pairing_hybrid_pairing_id,
        pairing_hybrid_ready: peer.pairing_hybrid_ready,
        pairing_hybrid_confirm: peer.pairing_hybrid_confirm,
    };
    if !normalized_peer.relationship_id.is_empty() {
        let active_is_retained = !previous_peer.relationship_id.is_empty()
            && inner
                .relationships
                .contains_key(&previous_peer.relationship_id);
        let retained_count = inner.relationships.len()
            + usize::from(!previous_peer.relationship_id.is_empty() && !active_is_retained);
        let relationship_exists = normalized_peer.relationship_id == previous_peer.relationship_id
            || inner
                .relationships
                .contains_key(&normalized_peer.relationship_id);
        if !relationship_exists && retained_count >= MAX_RETAINED_RELATIONSHIPS {
            return Err(AppError::bad_request(
                "contact relationship limit reached; remove a contact before adding another",
            ));
        }

        if !normalized_peer.capsule_addr.is_empty() {
            let remote_id =
                crate::transport::capsule::decode_endpoint_addr(&normalized_peer.capsule_addr)
                    .map_err(|error| {
                        AppError::bad_request(format!("invalid peer capsule address: {error}"))
                    })?
                    .id;
            let duplicate_in_retained = inner.relationships.values().any(|saved| {
                saved.relationship_id != normalized_peer.relationship_id
                    && ConnectionPolicy::default()
                        .allows_capsule_remote(&saved.capsule_addr, &remote_id)
            });
            let duplicate_active = previous_peer.relationship_id != normalized_peer.relationship_id
                && ConnectionPolicy::default()
                    .allows_capsule_remote(&previous_peer.capsule_addr, &remote_id);
            if duplicate_in_retained || duplicate_active {
                return Err(AppError::bad_request(
                    "peer capsule endpoint is already assigned to another contact",
                ));
            }
        }
    }
    if !previous_peer.relationship_id.is_empty() {
        inner
            .relationships
            .insert(previous_peer.relationship_id.clone(), previous_peer);
    }
    inner.settings.peer = normalized_peer.clone();
    let pairing_changed = previous_pairing_id != inner.settings.peer.pairing_id;
    inner.pairing = pairing.clone();
    if let Some(previous) = previous_relationship
        && previous.pairing_id != inner.settings.peer.pairing_id
    {
        inner.pairings.remove(&previous.pairing_id);
        inner.allowed_pairing_ids.remove(&previous.pairing_id);
        if inner.history_trimmed.remove(&previous.pairing_id) {
            inner
                .history_trimmed
                .insert(inner.settings.peer.pairing_id.clone());
        }
        if let Some(mut history) = inner.peer_messages.remove(&previous.pairing_id) {
            for message in &mut history {
                message.pairing_id = inner.settings.peer.pairing_id.clone();
            }
            inner
                .peer_messages
                .insert(inner.settings.peer.pairing_id.clone(), history);
        }
    }
    if pairing_changed {
        inner.outbound_file_transfers.clear();
        inner.active_media_session = None;
    }
    if let Some(pairing) = pairing {
        inner
            .pairings
            .insert(pairing.pairing_id.clone(), pairing.clone());
        inner.allowed_pairing_ids.insert(pairing.pairing_id.clone());
        inner.relationships.insert(
            normalized_peer.relationship_id.clone(),
            normalized_peer.clone(),
        );
        upsert_relationship_contact(inner, &normalized_peer)?;
    }
    Ok(())
}

fn upsert_relationship_contact(
    inner: &mut InnerState,
    peer: &PeerSettings,
) -> Result<(), AppError> {
    let existing = inner
        .settings
        .contacts
        .iter()
        .find(|contact| contact.relationship_id == peer.relationship_id)
        .cloned();
    inner
        .settings
        .contacts
        .retain(|contact| contact.relationship_id != peer.relationship_id);
    inner.settings.contacts.push(ContactSettings {
        relationship_id: peer.relationship_id.clone(),
        pairing_id: peer.pairing_id.clone(),
        nickname: existing
            .as_ref()
            .map(|contact| contact.nickname.clone())
            .filter(|nickname| !nickname.is_empty())
            .unwrap_or_else(|| peer.label.clone()),
        label: existing
            .as_ref()
            .map(|contact| contact.label.clone())
            .unwrap_or_default(),
        verified: peer.verified,
        last_seen_at: existing
            .map(|contact| contact.last_seen_at)
            .unwrap_or_else(|| crate::support::util::format_time(OffsetDateTime::now_utc())),
    });
    inner.settings.contacts = normalize_contacts(std::mem::take(&mut inner.settings.contacts))
        .map_err(AppError::internal)?;
    Ok(())
}

/// Select a retained relationship without re-importing or exposing its secret
/// invitation. Inbound admission for the other retained relationships remains
/// enabled; only UI-scoped files/media and new outbound actions move.
pub(crate) fn activate_relationship_locked(
    inner: &mut InnerState,
    relationship_id: &str,
) -> Result<(), AppError> {
    let relationship_id = relationship_id.trim();
    let peer = inner
        .relationships
        .get(relationship_id)
        .cloned()
        .ok_or_else(|| AppError::bad_request("contact relationship is not available"))?;
    let pairing = inner
        .pairings
        .get(&peer.pairing_id)
        .cloned()
        .ok_or_else(|| AppError::internal("contact pairing material is unavailable"))?;
    if inner.settings.peer.relationship_id != relationship_id {
        inner.outbound_file_transfers.clear();
        inner.active_media_session = None;
    }
    inner.settings.peer = peer;
    inner.pairing = Some(pairing);
    Ok(())
}

pub(crate) fn remove_relationship_locked(inner: &mut InnerState, relationship_id: &str) -> bool {
    let relationship_id = relationship_id.trim();
    let Some(peer) = inner.relationships.remove(relationship_id) else {
        return false;
    };
    inner.pairings.remove(&peer.pairing_id);
    inner.allowed_pairing_ids.remove(&peer.pairing_id);
    inner.clear_media_for_pairing(&peer.pairing_id);
    inner.peer_messages.remove(&peer.pairing_id);
    inner.history_trimmed.remove(&peer.pairing_id);
    inner
        .outbound_file_transfers
        .retain(|_, transfer| transfer.pairing_id != peer.pairing_id);
    inner
        .settings
        .contacts
        .retain(|contact| contact.relationship_id != relationship_id);
    if inner.settings.peer.relationship_id == relationship_id {
        inner.settings.peer = PeerSettings::default();
        inner.pairing = None;
    }
    true
}

fn valid_handshake_token(value: &str, max_bytes: usize) -> bool {
    !value.is_empty()
        && value.len() <= max_bytes
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

/// Decode a persisted hybrid envelope secret. Malformed or truncated values
/// fail closed: the pairing simply renegotiates a fresh upgrade.
fn decode_hybrid_secret(value: &str) -> Option<zeroize::Zeroizing<[u8; 32]>> {
    let bytes = crate::support::util::unb64(value).ok()?;
    let secret: [u8; 32] = bytes.as_slice().try_into().ok()?;
    Some(zeroize::Zeroizing::new(secret))
}

/// Capabilities advertised for one pairing: the retained relationship's set
/// when that pairing is active or retained. `None` means no advertisement.
pub(crate) fn relationship_capabilities<'a>(
    inner: &'a InnerState,
    pairing_id: &str,
) -> Option<&'a [String]> {
    inner
        .relationships
        .values()
        .find(|peer| peer.pairing_id == pairing_id)
        .and_then(|peer| peer.peer_capabilities.as_deref())
        .or_else(|| {
            let active = &inner.settings.peer;
            (active.pairing_id == pairing_id)
                .then_some(active.peer_capabilities.as_deref())
                .flatten()
        })
}

/// Record what a rejection taught us about a peer's protocol support and
/// persist it on the relationship. Best-effort by design: a lost update is
/// relearned on the next rejected envelope.
pub(crate) async fn record_peer_capabilities(
    state: &AppState,
    pairing_id: &str,
    advertised: Vec<String>,
) {
    let negotiated = crate::transport::capabilities::negotiate(&advertised);
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let mut candidate = state.read_inner().clone();
    let mut changed = false;
    let active_matches = candidate.settings.peer.pairing_id == pairing_id;
    if active_matches
        && candidate.settings.peer.peer_capabilities.as_deref() != Some(negotiated.as_slice())
    {
        candidate.settings.peer.peer_capabilities = Some(negotiated.clone());
        changed = true;
    }
    for peer in candidate
        .relationships
        .values_mut()
        .filter(|peer| peer.pairing_id == pairing_id)
    {
        if peer.peer_capabilities.as_deref() != Some(negotiated.as_slice()) {
            peer.peer_capabilities = Some(negotiated.clone());
            changed = true;
        }
    }
    if !changed {
        return;
    }
    match state.persist_snapshot(&candidate).await {
        Ok(()) => {
            candidate.sessions = state.read_inner().sessions.clone();
            *state.write_inner() = candidate;
            tracing::debug!(
                pairing_id = %pairing_id,
                capabilities = ?negotiated,
                "recorded peer protocol capabilities from rejection feedback"
            );
        }
        Err(error) => {
            tracing::warn!(
                error = %error,
                pairing_id = %pairing_id,
                "peer capability feedback could not be persisted"
            );
        }
    }
}
