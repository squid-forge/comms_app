//! Post-quantum envelope key upgrade for the active peer pairing.
//!
//! The classical pairing secret binds out-of-band invite keys with an X25519
//! agreement. X25519 falls to Shor's algorithm, so this module upgrades the
//! envelope key with an ML-KEM-768 (FIPS 203) contribution once a pairing is
//! verified.
//!
//! Protocol (capability-gated on `pq_offer`, so peers from earlier releases
//! never see these payloads):
//!
//! 1. The designated initiator (smaller identity public key — the same total
//!    order `bind_identity_pairing` sorts with) generates a one-use ML-KEM
//!    offer keypair and sends `pq_offer { offerId, kemPublicKey }` in a normal
//!    envelope under the classical key.
//! 2. The responder encapsulates a fresh shared secret to that offer key,
//!    derives and persists the hybrid envelope key, and returns
//!    `pqConfirm { offerId, kemCiphertext }` in the envelope response.
//! 3. The initiator decapsulates the confirm, derives the same hybrid key,
//!    and persists it. Outbound envelopes then switch to `version: 3`.
//!
//! Outbound envelopes stay classical until each side has proof the peer holds
//! the hybrid key (confirm processed, or an inbound `version: 3` envelope), so
//! the exchange can finish alongside classical traffic. Retries reuse the
//! pending offer and the responder's cached confirm.

use std::collections::HashMap;

use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::applets::crypto::{ENVELOPE_VERSION_HYBRID, PairingMaterial};
use crate::applets::pq::{
    PQ_MAX_TOKEN_CHARS, PqOfferKey, derive_hybrid_secret, encapsulate_to_offer, encode_ciphertext,
    encode_public_key, parse_confirm_ciphertext, parse_offer_public_key,
};
use crate::domain::config::{HybridConfirm, PeerSettings};
use crate::domain::state::AppState;
use crate::server::boot::AppError;
use crate::support::util::{b64, random_id, unb64};

/// Payload kind for the ML-KEM offer message. Doubles as the capability token
/// gating the whole exchange.
pub(crate) const PQ_OFFER_KIND: &str = "pq_offer";

/// How long one in-flight offer blocks a re-attempt for the same pairing.
const OFFER_RETRY_SECONDS: i64 = 30;

struct PendingOffer {
    offer_id: String,
    key: PqOfferKey,
    attempted_at: i64,
}

/// Unfinished initiator offers. The responder stores its confirmation with
/// its derived key so it can answer retries after a restart.
#[derive(Default)]
pub(crate) struct PqExchanges {
    pending: HashMap<String, PendingOffer>,
    in_flight: Vec<String>,
}

fn now() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_secs() as i64)
        .unwrap_or_default()
}

/// Whether this pairing should run the exchange as its initiator: the local
/// identity sorts first (the same total order `bind_identity_pairing` uses),
/// the peer advertised `pq_offer`, and no hybrid key exists yet.
pub(crate) fn should_initiate(inner: &crate::domain::state::InnerState, pairing_id: &str) -> bool {
    let Some(pairing) = inner.pairings.get(pairing_id) else {
        return false;
    };
    if pairing.hybrid_secret().is_some() {
        return false;
    }
    let Some(peer) = inner
        .relationships
        .values()
        .find(|peer| peer.pairing_id == pairing_id)
    else {
        return false;
    };
    if !peer.verified
        || !crate::transport::capabilities::allows(
            crate::transport::relationship_store::relationship_capabilities(inner, pairing_id),
            PQ_OFFER_KIND,
        )
    {
        return false;
    }
    let local = inner.identity_keypair.public_identity();
    local.public_key < peer.peer_identity_public_key
}

/// Start (or retry) the upgrade for one pairing. Safe to call repeatedly:
/// one offer stays pending until a matching confirm arrives, completed
/// pairings are left alone, and a retry reuses the same offer key so a
/// superseded confirm can never desynchronize the two sides.
pub(crate) async fn run_upgrade(state: &AppState, pairing_id: &str) {
    let offer = {
        let mut exchanges = state
            .pq_exchanges
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if exchanges.in_flight.iter().any(|id| id == pairing_id) {
            return;
        }
        if let Some(pending) = exchanges.pending.get(pairing_id)
            && now() - pending.attempted_at < OFFER_RETRY_SECONDS
        {
            return;
        }
        if !should_initiate(&state.read_inner(), pairing_id) {
            return;
        }
        let (offer_id, key, payload) = match exchanges.pending.remove(pairing_id) {
            // Retrying keeps the identical offer so every confirm the peer
            // may have cached stays valid.
            Some(pending) => {
                let payload = offer_payload(&pending.offer_id, pending.key.public_key());
                (pending.offer_id, pending.key, payload)
            }
            None => {
                let key = PqOfferKey::generate();
                let offer_id = random_id("pqo");
                let payload = offer_payload(&offer_id, key.public_key());
                (offer_id, key, payload)
            }
        };
        exchanges.in_flight.push(pairing_id.to_string());
        exchanges.pending.insert(
            pairing_id.to_string(),
            PendingOffer {
                offer_id: offer_id.clone(),
                key,
                attempted_at: now(),
            },
        );
        (offer_id, payload)
    };
    let outcome =
        crate::transport::peer_delivery::send_payload_to_expected_peer(state, offer.1, pairing_id)
            .await;
    if let Ok(response) = outcome
        && let Some(confirm) = response.pq_confirm.as_ref()
    {
        let _ = accept_confirm(state, pairing_id, &offer.0, confirm).await;
    }
    state
        .pq_exchanges
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .in_flight
        .retain(|id| id != pairing_id);
}

/// Build the `pq_offer` payload for one pending exchange.
pub(crate) fn offer_payload(offer_id: &str, public_key: &[u8]) -> Value {
    json!({
        "kind": PQ_OFFER_KIND,
        "offerId": offer_id,
        "kemPublicKey": encode_public_key(public_key),
    })
}

/// Validate and canonicalize an inbound `pq_offer` payload.
pub(crate) fn canonical_offer(payload: &Value) -> Result<Value, AppError> {
    let offer_id = payload
        .get("offerId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if offer_id.is_empty() || offer_id.len() > 64 {
        return Err(AppError::bad_request("invalid post-quantum offer id"));
    }
    let public_key = payload
        .get("kemPublicKey")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if public_key.len() > PQ_MAX_TOKEN_CHARS {
        return Err(AppError::bad_request("post-quantum offer key is too large"));
    }
    parse_offer_public_key(public_key).map_err(AppError::bad_request)?;
    Ok(json!({
        "kind": PQ_OFFER_KIND,
        "offerId": offer_id,
        "kemPublicKey": public_key,
    }))
}

/// Process the `pqConfirm` returned with our offer. Only the confirm matching
/// the currently pending offer is accepted, so a raced supersession can never
/// leave the two sides on different hybrid keys.
pub(crate) async fn accept_confirm(
    state: &AppState,
    pairing_id: &str,
    expected_offer_id: &str,
    confirm: &Value,
) -> Result<(), AppError> {
    let offer_id = confirm
        .get("offerId")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if offer_id != expected_offer_id {
        return Err(AppError::bad_request("post-quantum confirm is stale"));
    }
    let ciphertext = parse_confirm_ciphertext(
        confirm
            .get("kemCiphertext")
            .and_then(Value::as_str)
            .unwrap_or_default(),
    )
    .map_err(AppError::bad_request)?;
    let shared = {
        let exchanges = state
            .pq_exchanges
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let pending = exchanges.pending.get(pairing_id).ok_or_else(|| {
            AppError::bad_request("no pending post-quantum offer for this confirm")
        })?;
        if pending.offer_id != offer_id {
            return Err(AppError::bad_request("post-quantum confirm is stale"));
        }
        pending
            .key
            .decapsulate(&ciphertext)
            .ok_or_else(|| AppError::bad_request("post-quantum confirm did not decapsulate"))?
    };
    {
        let _mutation_guard = state.persistent_mutation_lock.lock().await;
        let hybrid = hybrid_for(state, pairing_id, &shared)?;
        commit_hybrid(state, pairing_id, hybrid, true, None).await?;
    }
    state
        .pq_exchanges
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .pending
        .remove(pairing_id);
    Ok(())
}

/// Answer an inbound `pq_offer`: encapsulate once per offer id, install the
/// hybrid key, and return the `pqConfirm` for the envelope response.
pub(crate) async fn respond_offer(
    state: &AppState,
    pairing_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let offer = canonical_offer(payload)?;
    let offer_id = offer["offerId"].as_str().unwrap_or_default().to_string();
    let public_key = offer["kemPublicKey"].as_str().unwrap_or_default();
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        let peer = inner
            .relationships
            .values()
            .find(|peer| peer.verified && peer.pairing_id == pairing_id)
            .ok_or_else(|| {
                AppError::forbidden("post-quantum upgrade requires a verified pairing")
            })?;
        if peer.peer_identity_public_key >= inner.identity_keypair.public_identity().public_key {
            return Err(AppError::bad_request(
                "unexpected post-quantum offer sender",
            ));
        }
        if peer.pairing_hybrid_pairing_id == pairing_id
            && let Some(confirm) = peer.pairing_hybrid_confirm.as_ref()
            && confirm.offer_id == offer_id
        {
            return Ok(json!({ "accepted": true, "pqConfirm": confirm }));
        }
    }
    let key_bytes = unb64(public_key).map_err(AppError::bad_request)?;
    let (ciphertext, shared) = encapsulate_to_offer(&key_bytes)
        .ok_or_else(|| AppError::bad_request("post-quantum offer key is invalid"))?;
    let hybrid = hybrid_for(state, pairing_id, &shared)?;
    let confirm = HybridConfirm {
        offer_id,
        kem_ciphertext: encode_ciphertext(&ciphertext),
    };
    commit_hybrid(state, pairing_id, hybrid, false, Some(&confirm)).await?;
    Ok(json!({ "accepted": true, "pqConfirm": confirm }))
}

pub(crate) async fn note_peer_hybrid(
    state: &AppState,
    received_with: &PairingMaterial,
) -> Result<(), AppError> {
    if received_with.active_secret().1 == ENVELOPE_VERSION_HYBRID {
        return Ok(());
    }
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let pairing_id = &received_with.pairing_id;
    let Some(hybrid) = received_with.hybrid_secret() else {
        return Ok(());
    };
    {
        let inner = state.read_inner();
        let current = inner
            .pairings
            .get(pairing_id)
            .ok_or_else(|| AppError::forbidden("pairing material is not configured"))?;
        if current.hybrid_secret() != Some(hybrid) {
            return Err(AppError::bad_request("pairing key changed during receipt"));
        }
        if current.active_secret().1 == ENVELOPE_VERSION_HYBRID {
            return Ok(());
        }
    }
    commit_hybrid(state, pairing_id, hybrid.clone(), true, None).await
}

/// Combine the classical pairing secret with the ML-KEM shared secret.
fn hybrid_for(
    state: &AppState,
    pairing_id: &str,
    kem_shared: &[u8; 32],
) -> Result<Zeroizing<[u8; 32]>, AppError> {
    let inner = state.read_inner();
    let material = inner
        .pairings
        .get(pairing_id)
        .ok_or_else(|| AppError::forbidden("pairing material is not configured"))?;
    Ok(derive_hybrid_secret(material.secret(), kem_shared))
}

/// Persist and install the hybrid envelope key for one pairing: the derived
/// material, the active selection, the retained relationship, and the
/// durable snapshot all move together. `ready_to_send` flips outbound
/// envelopes to the hybrid key immediately (initiator after the confirm) or
/// leaves them classical until the peer proves possession.
async fn commit_hybrid(
    state: &AppState,
    pairing_id: &str,
    hybrid: Zeroizing<[u8; 32]>,
    ready_to_send: bool,
    confirm: Option<&HybridConfirm>,
) -> Result<(), AppError> {
    let secret_b64 = b64(hybrid.as_ref());
    let mut candidate = state.read_inner().clone();
    let ready_to_send = if let Some(material) = candidate.pairings.get(pairing_id)
        && material.active_secret().1 == ENVELOPE_VERSION_HYBRID
    {
        if material
            .hybrid_secret()
            .is_some_and(|current| **current != *hybrid)
        {
            return Err(AppError::bad_request("pairing already uses a hybrid key"));
        }
        true
    } else {
        ready_to_send
    };
    {
        let Some(material) = candidate.pairings.get_mut(pairing_id) else {
            return Err(AppError::forbidden("pairing material is not configured"));
        };
        material.install_hybrid(hybrid);
        if ready_to_send {
            material.enable_hybrid_sends();
        }
    }
    if candidate
        .pairing
        .as_ref()
        .is_some_and(|active| active.pairing_id == pairing_id)
    {
        candidate.pairing = candidate.pairings.get(pairing_id).cloned();
    }
    let record = |peer: &mut PeerSettings| {
        peer.pairing_hybrid_secret = secret_b64.clone();
        peer.pairing_hybrid_pairing_id = pairing_id.to_string();
        peer.pairing_hybrid_ready = ready_to_send;
        if let Some(confirm) = confirm {
            peer.pairing_hybrid_confirm = Some(confirm.clone());
        }
    };
    if candidate.settings.peer.pairing_id == pairing_id {
        record(&mut candidate.settings.peer);
    }
    if let Some(relationship) = candidate
        .relationships
        .values_mut()
        .find(|peer| peer.pairing_id == pairing_id)
    {
        record(relationship);
    }
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    let mut inner = state.write_inner();
    if let Some(material) = candidate.pairings.get(pairing_id) {
        inner
            .pairings
            .insert(pairing_id.to_string(), material.clone());
    }
    if inner
        .pairing
        .as_ref()
        .is_some_and(|active| active.pairing_id == pairing_id)
    {
        inner.pairing = inner.pairings.get(pairing_id).cloned();
    }
    if inner.settings.peer.pairing_id == pairing_id {
        inner.settings.peer = candidate.settings.peer.clone();
    }
    if let Some(relationship) = inner
        .relationships
        .values_mut()
        .find(|peer| peer.pairing_id == pairing_id)
    {
        record(relationship);
    }
    Ok(())
}

#[cfg(test)]
#[path = "pq_upgrade_tests.rs"]
mod tests;
