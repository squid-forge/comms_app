//! Authenticated HTTP routes for received-file preview, download, encrypted
//! download, and local cache removal. Moved out of the peer-envelope transport
//! so that module stays focused on sealing/authenticating capsules.

use axum::{
    Extension, Json,
    body::{Body, Bytes},
    extract::{Path, State},
    http::{HeaderValue, header},
    response::Response,
};
use futures_util::stream;
use serde::Serialize;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tokio::io::AsyncReadExt;
use tracing::{debug, warn};

use crate::applets;
use crate::domain::config::STORAGE_MODE_GPG;
use crate::domain::state::*;
use crate::domain::storage::*;
use crate::server::boot::*;
use crate::support::util::format_time;
use crate::transport::peer::send_payload_to_peer;
use crate::web::responses::*;

pub(crate) async fn file_transfer_control(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<applets::file_transfer::FileTransferControl>,
) -> Result<Json<FileControlResponse>, AppError> {
    applets::file_transfer::validate_control(&input).map_err(map_file_transfer_error)?;
    if !state.read_inner().settings.peer.verified {
        return Err(AppError::forbidden(
            "verify the active peer identity before controlling a file transfer",
        ));
    }
    let mut usage = state.inbound_file_lock.lock().await;
    let (known, incoming, outgoing, should_notify_peer, pairing_id, cache) = {
        let inner = state.read_inner();
        let pairing_id = inner.settings.peer.pairing_id.clone();
        let incoming = incoming_transfer_exists(&inner, &pairing_id, &input.transfer_id);
        let outgoing = inner
            .outbound_file_transfers
            .contains_key(&input.transfer_id);
        let should_notify_peer = incoming
            || inner
                .outbound_file_transfers
                .get(&input.transfer_id)
                .is_some_and(|transfer| transfer.offer_sent && transfer.spooled);
        (
            incoming || usage.contains(&input.transfer_id) || outgoing,
            incoming || usage.contains(&input.transfer_id),
            outgoing,
            should_notify_peer,
            pairing_id,
            inner.receive_cache_context(),
        )
    };
    if !known {
        return Err(AppError::bad_request("unknown file transfer"));
    }
    if incoming {
        if usage.contains(&input.transfer_id) {
            applets::file_transfer::set_receive_cache_paused(
                state.file_dir.as_ref().map(|path| path.as_path()),
                &input.transfer_id,
                &cache,
                input.paused,
            )
            .await
            .map_err(map_file_transfer_error)?;
        }
        usage.set_paused(&input.transfer_id, input.paused);
        if let Ok(mut memory) = state.memory_receives.lock() {
            memory.pause(&cache, &input.transfer_id, input.paused);
        }
    }
    if outgoing
        && let Some(transfer) = state
            .write_inner()
            .outbound_file_transfers
            .get_mut(&input.transfer_id)
        && transfer.pairing_id == pairing_id
    {
        transfer.paused_locally = input.paused;
    }
    if outgoing {
        let _spool_guard = state.outbound_file_lock.lock().await;
        if state
            .read_inner()
            .outbound_file_transfers
            .get(&input.transfer_id)
            .is_some_and(|transfer| transfer.spooled)
        {
            applets::file_transfer::mark_outbound_acknowledged(
                state.file_dir.as_ref().map(|path| path.as_path()),
                &cache,
                &input.transfer_id,
                &[],
                false,
                Some(input.paused),
            )
            .await
            .map_err(map_file_transfer_error)?;
        }
    }
    drop(usage);
    if !should_notify_peer {
        return Ok(Json(FileControlResponse::Local(LocalFileControlResponse {
            accepted: true,
            local_only: true,
        })));
    }
    let result =
        send_payload_to_peer(&state, applets::file_transfer::control_payload(&input)).await;
    if result.is_err() {
        let mut usage = state.inbound_file_lock.lock().await;
        let (pairing_unchanged, incoming_still_exists, cache) = {
            let inner = state.read_inner();
            (
                inner.settings.peer.pairing_id == pairing_id,
                incoming_transfer_exists(&inner, &pairing_id, &input.transfer_id)
                    || usage.contains(&input.transfer_id),
                inner.receive_cache_context(),
            )
        };
        if pairing_unchanged && incoming && incoming_still_exists {
            if usage.contains(&input.transfer_id)
                && let Err(error) = applets::file_transfer::set_receive_cache_paused(
                    state.file_dir.as_ref().map(|path| path.as_path()),
                    &input.transfer_id,
                    &cache,
                    !input.paused,
                )
                .await
            {
                warn!(error = ?error, transfer_id = %input.transfer_id, "failed to restore durable receive pause state");
            }
            usage.set_paused(&input.transfer_id, !input.paused);
            if let Ok(mut memory) = state.memory_receives.lock() {
                memory.pause(&cache, &input.transfer_id, !input.paused);
            }
        }
        if pairing_unchanged
            && outgoing
            && let Some(transfer) = state
                .write_inner()
                .outbound_file_transfers
                .get_mut(&input.transfer_id)
            && transfer.pairing_id == pairing_id
        {
            transfer.paused_locally = !input.paused;
        }
        if pairing_unchanged && outgoing {
            let _spool_guard = state.outbound_file_lock.lock().await;
            if let Err(error) = applets::file_transfer::mark_outbound_acknowledged(
                state.file_dir.as_ref().map(|path| path.as_path()),
                &cache,
                &input.transfer_id,
                &[],
                false,
                Some(!input.paused),
            )
            .await
            {
                warn!(error = ?error, transfer_id = %input.transfer_id, "failed to restore durable outbound pause state");
            }
        }
    }
    result.map(|delivery| Json(FileControlResponse::Peer(Box::new(delivery))))
}

fn incoming_transfer_exists(inner: &InnerState, pairing_id: &str, transfer_id: &str) -> bool {
    inner.peer_messages.get(pairing_id).is_some_and(|messages| {
        messages.iter().any(|message| {
            message.direction == "received"
                && message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
                && message.payload.get("transferId").and_then(Value::as_str) == Some(transfer_id)
        })
    })
}

pub(crate) async fn save_conversation(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<SaveConversationInput>,
) -> Result<Json<SaveConversationResponse>, AppError> {
    let Some(file_dir) = state.history_export_dir.as_ref() else {
        return Err(AppError::bad_request(
            "history export folder is not configured",
        ));
    };

    let (save_mode, pairing_id, peer_label, messages) = {
        let inner = state.read_inner();
        let save_mode =
            explicit_save_mode_locked(&inner, &input.storage_mode, &input.gpg_recipient)?;
        let pairing_id = input
            .pairing_id
            .as_deref()
            .unwrap_or(&inner.settings.peer.pairing_id)
            .trim()
            .to_string();
        if pairing_id.is_empty() {
            return Err(AppError::bad_request("pairing id is required"));
        }
        if !inner.allowed_pairing_ids.contains(&pairing_id) {
            return Err(AppError::forbidden(
                "pairing id is not allowed by this instance",
            ));
        }
        let messages = inner
            .peer_messages
            .get(&pairing_id)
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter(is_conversation_message)
            .collect::<Vec<_>>();
        let peer_label = inner
            .relationships
            .values()
            .find(|peer| peer.pairing_id == pairing_id)
            .map(|peer| peer.label.clone())
            .unwrap_or_else(|| "Peer".to_string());
        (save_mode, pairing_id, peer_label, messages)
    };
    if messages.is_empty() {
        return Err(AppError::bad_request(
            "conversation has no savable messages",
        ));
    }

    let document = json!({
        "savedAt": format_time(OffsetDateTime::now_utc()),
        "kind": "conversation",
        "pairingId": pairing_id,
        "peerLabel": peer_label,
        "messages": messages,
    });
    let storage_mode = STORAGE_MODE_GPG.to_string();
    let file_dir = file_dir.as_path().to_path_buf();
    let path = tokio::task::spawn_blocking(move || {
        save_json_document(
            &file_dir,
            "saved-conversations",
            "conversation",
            &save_mode,
            &document,
        )
    })
    .await
    .map_err(|error| AppError::internal(error.to_string()))??;

    Ok(Json(SaveConversationResponse {
        saved: true,
        path,
        storage_mode,
    }))
}

pub(crate) async fn save_file_transfer(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<SaveFileInput>,
) -> Result<Json<SaveFileResponse>, AppError> {
    let file_dir = state.file_dir.as_ref().map(|path| path.as_path());
    let (mode, cache) = {
        let inner = state.read_inner();
        (
            explicit_file_storage_mode_locked(&input.storage_mode, &input.gpg_recipient)?,
            inner.receive_cache_context(),
        )
    };
    // GPG export is intentionally outside the global inbound-file lock. A
    // concurrent remove can make this operation fail cleanly, but a slow or
    // stuck external process cannot block unrelated transfers.
    let saved = applets::file_transfer::save_completed_transfer(
        file_dir,
        &input.transfer_id,
        &mode,
        &cache,
    )
    .await
    .map_err(map_file_transfer_error)?;
    Ok(Json(SaveFileResponse {
        saved: saved.saved,
        complete: saved.complete,
        transfer_id: saved.transfer_id,
        received_chunks: saved.received_chunks,
        total_chunks: saved.total_chunks,
        storage_mode: mode.label().to_string(),
        download_url: format!("/api/files/encrypted/{}", input.transfer_id),
    }))
}

pub(crate) async fn file_resume(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<FileSettings>, AppError> {
    debug!("file resume state read");
    let cache = state.read_inner().receive_cache_context();
    Ok(Json(file_settings(&state, &cache)))
}

pub(crate) async fn file_preview(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(transfer_id): Path<String>,
) -> Result<Response, AppError> {
    require_valid_transfer_id(&transfer_id)?;
    let cache = state.read_inner().receive_cache_context();
    if let Some(response) =
        crate::web::file_consent::memory_file_response(&state, &cache, &transfer_id, true)?
    {
        return Ok(response);
    }
    let (bytes, mime_type) = applets::file_transfer::read_completed_transfer(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &transfer_id,
        &cache,
    )
    .await
    .map_err(map_file_transfer_error)?;
    Response::builder()
        .header(header::CONTENT_TYPE, mime_type)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
        .body(Body::from(bytes))
        .map_err(|error| AppError::internal(error.to_string()))
}

pub(crate) async fn file_download(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(transfer_id): Path<String>,
) -> Result<Response, AppError> {
    require_valid_transfer_id(&transfer_id)?;
    let cache = state.read_inner().receive_cache_context();
    if let Some(response) =
        crate::web::file_consent::memory_file_response(&state, &cache, &transfer_id, false)?
    {
        return Ok(response);
    }
    let (reader, _mime_type, file_name) = applets::file_transfer::open_completed_transfer_download(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &transfer_id,
        &cache,
    )
    .await
    .map_err(map_file_transfer_error)?;
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{file_name}\""))
        .map_err(|error| AppError::internal(error.to_string()))?;
    let body = Body::from_stream(stream::try_unfold(reader, |mut reader| async move {
        reader
            .next()
            .await
            .map(|chunk| chunk.map(|bytes| (Bytes::from(bytes), reader)))
            .map_err(|_| std::io::Error::other("file download stream failed"))
    }));
    Response::builder()
        .header(header::CONTENT_TYPE, "application/octet-stream")
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
        .body(body)
        .map_err(|error| AppError::internal(error.to_string()))
}

pub(crate) async fn encrypted_file_download(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(transfer_id): Path<String>,
) -> Result<Response, AppError> {
    require_valid_transfer_id(&transfer_id)?;
    let cache = state.read_inner().receive_cache_context();
    let (file, file_name, size) = applets::file_transfer::open_saved_encrypted_transfer(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &transfer_id,
        &cache,
    )
    .await
    .map_err(map_file_transfer_error)?;
    let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{file_name}\""))
        .map_err(|error| AppError::internal(error.to_string()))?;
    let body = Body::from_stream(stream::try_unfold(
        (file, size),
        |(mut file, remaining)| async move {
            if remaining == 0 {
                return Ok::<_, std::io::Error>(None);
            }
            let mut chunk = vec![0; remaining.min(64 * 1024) as usize];
            let read = file.read(&mut chunk).await?;
            if read == 0 {
                return Ok(None);
            }
            chunk.truncate(read);
            Ok(Some((Bytes::from(chunk), (file, remaining - read as u64))))
        },
    ));
    Response::builder()
        .header(header::CONTENT_TYPE, "application/pgp-encrypted")
        .header(header::CONTENT_DISPOSITION, disposition)
        .header(header::CONTENT_LENGTH, size)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
        .body(body)
        .map_err(|error| AppError::internal(error.to_string()))
}

/// Local-only cleanup of one received transfer's cache and staging file.
///
/// Unlike `client_delete_file` (delete-for-both), this intentionally does NOT
/// require `peer.verified`: it discards only the local receive cache and never
/// touches the peer or another pairing's data. A user may legitimately want to
/// discard a received file before the peer has been verified.
pub(crate) async fn file_remove(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(transfer_id): Path<String>,
) -> Result<Json<FileRemoveResponse>, AppError> {
    require_valid_transfer_id(&transfer_id)?;
    let _mutation = state.persistent_mutation_lock.lock().await;
    let mut receive_guard = state.inbound_file_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    let cache = {
        let inner = state.read_inner();
        crate::transport::file_consent::revoke_incoming(&state, &inner, &transfer_id)?;
        inner.receive_cache_context()
    };
    if state.file_dir.is_some() {
        applets::file_transfer::remove_receive_cache_transfer(
            state.file_dir.as_ref().map(|path| path.as_path()),
            &transfer_id,
            &cache,
        )
        .await
        .map_err(map_file_transfer_error)?;
        applets::file_transfer::remove_outbound_spool(
            state.file_dir.as_ref().map(|path| path.as_path()),
            &cache,
            &transfer_id,
        )
        .await
        .map_err(map_file_transfer_error)?;
    }
    state
        .write_inner()
        .outbound_file_transfers
        .remove(&transfer_id);
    receive_guard.remove(&transfer_id);
    Ok(Json(FileRemoveResponse {
        removed: true,
        transfer_id,
    }))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileRemoveResponse {
    removed: bool,
    transfer_id: String,
}

/// Reject path-supplied transfer IDs early, before any cache or filesystem work.
/// Downstream applet layers re-check this, so this is defense-in-depth and
/// cheaper rejection.
fn require_valid_transfer_id(transfer_id: &str) -> Result<(), AppError> {
    if applets::chat::valid_reference(transfer_id, applets::chat::FILE_TRANSFER_ID_MAX_CHARS) {
        Ok(())
    } else {
        Err(AppError::bad_request("invalid transfer id"))
    }
}

#[cfg(test)]
mod tests {
    use super::incoming_transfer_exists;
    use crate::domain::{
        config::StorageSettings,
        state::{InnerState, PeerMessageEntry},
    };

    #[test]
    fn incoming_transfer_lookup_is_pairing_scoped() {
        let mut inner = InnerState::new(StorageSettings::default());
        inner.peer_messages.insert(
            "pair-a".to_string(),
            vec![PeerMessageEntry {
                message_id: "offer-a".to_string(),
                direction: "received".to_string(),
                received_at: "2026-01-01T00:00:00Z".to_string(),
                pairing_id: "pair-a".to_string(),
                from_peer_id: "peer-a".to_string(),
                from_display_name: "Peer A".to_string(),
                payload: serde_json::json!({
                    "kind": "file_offer",
                    "transferId": "shared-transfer-id",
                }),
            }],
        );
        assert!(incoming_transfer_exists(
            &inner,
            "pair-a",
            "shared-transfer-id"
        ));
        assert!(!incoming_transfer_exists(
            &inner,
            "pair-b",
            "shared-transfer-id"
        ));
    }
}
