use axum::{
    Extension, Json,
    extract::{Path, State},
};
use serde::Serialize;
use tracing::{debug, info, warn};

use crate::domain::state::*;
use crate::domain::storage::clean_text;
use crate::server::boot::*;
use crate::support::util::*;
use crate::transport::settings_protocol::*;
use crate::web::handlers::clear_receive_cache;

#[derive(Debug, Serialize)]
pub(crate) struct HealthResponse {
    ok: bool,
}

/// Adopt live transient state the candidate snapshot could not have observed.
/// Sessions and the active media session are mutated under their own locks by
/// paths that do not hold `persistent_mutation_lock`; committing a candidate
/// without these copies would silently roll such concurrent writes back.
fn adopt_live_transient_state(state: &AppState, candidate: &mut InnerState) {
    let inner = state.read_inner();
    candidate.sessions = inner.sessions.clone();
    candidate.active_media_session = inner.active_media_session.clone();
}

#[derive(Debug, Serialize)]
pub(crate) struct ForgetResponse {
    forgotten: bool,
}

pub(crate) async fn health() -> Json<HealthResponse> {
    Json(HealthResponse { ok: true })
}

pub(crate) async fn client_forget(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<ForgetResponse>, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let mut candidate = {
        let mut candidate = state.read_inner().clone();
        candidate.peer_messages.clear();
        candidate.outbound_file_transfers.clear();
        candidate.settings.contacts.clear();
        candidate.relationships.clear();
        candidate.pairings.clear();
        candidate.allowed_pairing_ids.clear();
        candidate.pairing = None;
        candidate.settings.peer = Default::default();
        candidate.active_media_session = None;
        candidate.clear_seen_peer_envelopes();
        candidate.rotate_receive_cache_scope();
        candidate.revoke_all_sessions();
        candidate
    };
    let mut receive_guard = state.inbound_file_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    // Forgetting intentionally invalidates every browser session, including
    // sessions created while the candidate was being written.
    candidate.sessions.clear();
    *state.write_inner() = candidate;
    state.broadcast(WsEvent {
        event_type: "auth_revoked".to_string(),
        direction: None,
        pairing_id: None,
        settings: None,
        message: None,
        transfer: None,
    });
    if let Err(error) = clear_receive_cache(&state, &mut receive_guard) {
        warn!(error = %error.message, "forgotten receive-cache generations could not be garbage-collected");
    }
    Ok(Json(ForgetResponse { forgotten: true }))
}

pub(crate) async fn client_handshake_link(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<HandshakeLinkResponse>, AppError> {
    let inner = state.read_inner();
    Ok(Json(handshake_link_response(&state, &inner)))
}

pub(crate) async fn client_peer_link(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<PeerLinkInput>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let peer = parse_handshake_link(&input.link).map_err(AppError::bad_request)?;
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, settings, cache, peer_changed, event) = {
        let mut candidate = state.read_inner().clone();
        let previous_pairing_id = candidate.settings.peer.pairing_id.clone();
        apply_peer_settings_locked(&mut candidate, peer)?;
        // The link visible before this successful mutation is now consumed.
        // Existing relationships retain their private local half, while every
        // subsequent contact receives a fresh invitation secret.
        if candidate.settings.peer.local_invite_key == candidate.client_invite_key {
            candidate.client_invite_key = token("osi_invite", 32);
        }
        let peer_changed = previous_pairing_id != candidate.settings.peer.pairing_id;
        if peer_changed {
            candidate.rotate_receive_cache_scope();
        }
        info!(
            peer_configured = !candidate.settings.peer.pairing_id.is_empty(),
            "peer link applied by Rust backend"
        );
        (
            candidate.clone(),
            state.settings_snapshot(&candidate),
            candidate.receive_cache_context(),
            peer_changed,
            settings_event(&state, &candidate),
        )
    };
    let mut receive_guard = if peer_changed {
        Some(state.inbound_file_lock.lock().await)
    } else {
        None
    };
    let _spool_guard = if peer_changed {
        Some(state.outbound_file_lock.lock().await)
    } else {
        None
    };
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    let mut candidate = candidate;
    adopt_live_transient_state(&state, &mut candidate);
    *state.write_inner() = candidate;
    if peer_changed
        && let Some(usage) = receive_guard.as_deref_mut()
        && let Err(error) = clear_receive_cache(&state, usage)
    {
        warn!(error = %error.message, "inactive receive-cache generations could not be garbage-collected");
    }
    state.broadcast(event);
    let response = bootstrap_response(&state, settings, &cache);
    Ok(Json(response))
}

pub(crate) async fn client_peer_verification(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<PeerVerificationInput>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, settings, cache, event) = {
        let mut candidate = state.read_inner().clone();
        let active_pairing_id = candidate.settings.peer.pairing_id.as_str();
        if active_pairing_id.is_empty() || active_pairing_id != input.pairing_id {
            return Err(AppError::bad_request(
                "peer verification does not match the active pairing",
            ));
        }
        candidate.settings.peer.verified = input.verified;
        let relationship_id = candidate.settings.peer.relationship_id.clone();
        if let Some(peer) = candidate.relationships.get_mut(&relationship_id) {
            peer.verified = input.verified;
        }
        if let Some(contact) = candidate
            .settings
            .contacts
            .iter_mut()
            .find(|contact| contact.relationship_id == relationship_id)
        {
            contact.verified = input.verified;
            contact.pairing_id = input.pairing_id.clone();
        }
        (
            candidate.clone(),
            state.settings_snapshot(&candidate),
            candidate.receive_cache_context(),
            settings_event(&state, &candidate),
        )
    };
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    {
        let mut inner = state.write_inner();
        if inner.settings.peer.pairing_id != input.pairing_id {
            return Err(AppError::bad_request(
                "active peer changed while verification was being saved",
            ));
        }
        inner.settings.peer.verified = input.verified;
        let relationship_id = inner.settings.peer.relationship_id.clone();
        if let Some(peer) = inner.relationships.get_mut(&relationship_id) {
            peer.verified = input.verified;
        }
        if let Some(contact) = inner
            .settings
            .contacts
            .iter_mut()
            .find(|contact| contact.relationship_id == relationship_id)
        {
            contact.verified = input.verified;
            contact.pairing_id = input.pairing_id.clone();
        }
    }
    state.broadcast(event);
    if input.verified {
        // Kick the post-quantum key upgrade now that peer data may flow. It is
        // idempotent and retrying, so a failure here never blocks verification.
        let upgrade_state = state.clone();
        let pairing_id = state.read_inner().settings.peer.pairing_id.clone();
        if !pairing_id.is_empty() {
            tokio::spawn(async move {
                crate::transport::pq_upgrade::run_upgrade(&upgrade_state, &pairing_id).await;
            });
        }
    }
    Ok(Json(bootstrap_response(&state, settings, &cache)))
}

pub(crate) async fn client_identity(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<DisplayNameUpdate>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, settings, cache, event) = {
        let mut candidate = state.read_inner().clone();
        let display_name = clean_text(&input.display_name, 80)?;
        candidate.client_identity.display_name = display_name.clone();
        candidate.settings.display_name = display_name;
        candidate.settings.identity_configured = true;
        info!("client display name updated");
        (
            candidate.clone(),
            state.settings_snapshot(&candidate),
            candidate.receive_cache_context(),
            settings_event(&state, &candidate),
        )
    };
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    {
        let mut inner = state.write_inner();
        inner.client_identity.display_name = candidate.client_identity.display_name;
        inner.settings.display_name = candidate.settings.display_name;
        inner.settings.identity_configured = true;
    }
    state.broadcast(event);
    let response = bootstrap_response(&state, settings, &cache);
    Ok(Json(response))
}

pub(crate) async fn client_settings(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let (settings, cache) = {
        let inner = state.read_inner();
        debug!(
            pairing_configured = !inner.settings.peer.pairing_id.is_empty(),
            "client settings read"
        );
        (
            state.settings_snapshot(&inner),
            inner.receive_cache_context(),
        )
    };
    Ok(Json(bootstrap_response(&state, settings, &cache)))
}

pub(crate) async fn client_active_peer(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<ActivePeerInput>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (mut candidate, settings, cache, changed, event) = {
        let mut candidate = state.read_inner().clone();
        let previous_pairing_id = candidate.settings.peer.pairing_id.clone();
        activate_relationship_locked(&mut candidate, &input.relationship_id)?;
        let changed = previous_pairing_id != candidate.settings.peer.pairing_id;
        if changed {
            candidate.rotate_receive_cache_scope();
        }
        (
            candidate.clone(),
            state.settings_snapshot(&candidate),
            candidate.receive_cache_context(),
            changed,
            settings_event(&state, &candidate),
        )
    };
    let mut receive_guard = if changed {
        Some(state.inbound_file_lock.lock().await)
    } else {
        None
    };
    let _spool_guard = if changed {
        Some(state.outbound_file_lock.lock().await)
    } else {
        None
    };
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    adopt_live_transient_state(&state, &mut candidate);
    *state.write_inner() = candidate;
    if let Some(usage) = receive_guard.as_deref_mut()
        && let Err(error) = clear_receive_cache(&state, usage)
    {
        warn!(error = %error.message, "inactive receive-cache generations could not be garbage-collected");
    }
    state.broadcast(event);
    Ok(Json(bootstrap_response(&state, settings, &cache)))
}

pub(crate) async fn client_remove_relationship(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(relationship_id): Path<String>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (mut candidate, settings, cache, removed_active, event) = {
        let mut candidate = state.read_inner().clone();
        let removed_active = candidate.settings.peer.relationship_id == relationship_id;
        if !remove_relationship_locked(&mut candidate, &relationship_id) {
            return Err(AppError::bad_request(
                "contact relationship is not available",
            ));
        }
        if removed_active {
            candidate.rotate_receive_cache_scope();
        }
        (
            candidate.clone(),
            state.settings_snapshot(&candidate),
            candidate.receive_cache_context(),
            removed_active,
            settings_event(&state, &candidate),
        )
    };
    let mut receive_guard = if removed_active {
        Some(state.inbound_file_lock.lock().await)
    } else {
        None
    };
    let _spool_guard = if removed_active {
        Some(state.outbound_file_lock.lock().await)
    } else {
        None
    };
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    adopt_live_transient_state(&state, &mut candidate);
    *state.write_inner() = candidate;
    if let Some(usage) = receive_guard.as_deref_mut()
        && let Err(error) = clear_receive_cache(&state, usage)
    {
        warn!(error = %error.message, "removed relationship cache could not be garbage-collected");
    }
    state.broadcast(event);
    Ok(Json(bootstrap_response(&state, settings, &cache)))
}

pub(crate) async fn rotate_invite_key(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<BootstrapResponse>, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (mut candidate, settings, cache, event) = {
        let mut candidate = state.read_inner().clone();
        candidate.client_invite_key = token("osi_invite", 32);
        let active_relationship_id = candidate.settings.peer.relationship_id.clone();
        if !active_relationship_id.is_empty() {
            remove_relationship_locked(&mut candidate, &active_relationship_id);
        }
        candidate.rotate_receive_cache_scope();
        info!("client invite key rotated and active relationship removed");
        (
            candidate.clone(),
            state.settings_snapshot(&candidate),
            candidate.receive_cache_context(),
            settings_event(&state, &candidate),
        )
    };
    let mut receive_guard = state.inbound_file_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    adopt_live_transient_state(&state, &mut candidate);
    *state.write_inner() = candidate;
    if let Err(error) = clear_receive_cache(&state, &mut receive_guard) {
        warn!(error = %error.message, "rotated receive-cache generations could not be garbage-collected");
    }
    state.broadcast(event);

    Ok(Json(bootstrap_response(&state, settings, &cache)))
}
