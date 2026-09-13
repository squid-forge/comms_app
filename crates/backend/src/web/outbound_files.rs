//! Outbound file allocation and source reattachment.
//!
//! The browser may disappear after only part of a source reached the encrypted
//! spool. A later authenticated client can reselect the same committed source;
//! exact metadata and SHA-256 matching reconnect it to that spool without
//! uploading the already durable prefix again.

use axum::{Extension, Json, extract::State};
use time::OffsetDateTime;

use crate::applets;
use crate::domain::state::*;
use crate::domain::storage::map_file_transfer_error;
use crate::server::boot::AppError;
use crate::support::util::token;
use crate::transport::settings_protocol::protocol_config;
use crate::web::responses::FileTransferStatusResponse;

pub(crate) async fn client_file_transfer_start(
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
    Json(input): Json<FileTransferStartInput>,
) -> Result<Json<FileTransferStartResponse>, AppError> {
    let protocol = protocol_config().file;
    let total_chunks = validate_source(&input, protocol.chunk_bytes)?;
    if !state.read_inner().settings.peer.verified {
        return Err(AppError::forbidden(
            "verify the active peer identity before sending files",
        ));
    }

    let now = OffsetDateTime::now_utc().unix_timestamp();
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (pairing_id, cache) = {
        let mut inner = state.write_inner();
        prune_outbound_file_transfers(&mut inner, now);
        let pairing_id = inner
            .pairing
            .as_ref()
            .map(|pairing| pairing.pairing_id.clone())
            .ok_or_else(|| {
                AppError::bad_request("configure a peer handshake link in Settings first")
            })?;
        (pairing_id, inner.receive_cache_context())
    };

    let _spool_guard = state.outbound_file_lock.lock().await;
    if let Some((transfer_id, staged_chunks)) = applets::file_transfer::list_outbound_spools(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &cache,
    )
    .into_iter()
    .find(|spool| source_matches(&spool.metadata, &pairing_id, &input, total_chunks))
    .and_then(|spool| {
        (spool.acknowledged_indices.len() < spool.metadata.total_chunks)
            .then_some((spool.metadata.transfer_id, spool.staged_chunks))
    }) {
        let mut inner = state.write_inner();
        let transfer = inner
            .outbound_file_transfers
            .get_mut(&transfer_id)
            .ok_or_else(|| AppError::internal("durable file allocation is unavailable"))?;
        if transfer.batch_in_flight {
            return Err(AppError::bad_request(
                "the selected file is already being staged by another window",
            ));
        }
        transfer.owner_session_id = session.session_id;
        transfer.last_activity_at_unix = now;
        return Ok(Json(FileTransferStartResponse {
            transfer_id,
            protocol,
            staged_chunks,
            resumed: true,
        }));
    }

    let transfer_id = token("file", 18);
    {
        let mut inner = state.write_inner();
        while inner.outbound_file_transfers.len() >= MAX_OUTBOUND_FILE_TRANSFERS {
            let Some(completed_id) = inner
                .outbound_file_transfers
                .iter()
                .filter(|(_, transfer)| {
                    transfer.acknowledged_indices.len() == transfer.total_chunks
                        && transfer.acknowledged_bytes == transfer.size
                })
                .min_by_key(|(_, transfer)| transfer.last_activity_at_unix)
                .map(|(transfer_id, _)| transfer_id.clone())
            else {
                break;
            };
            inner.outbound_file_transfers.remove(&completed_id);
        }
        if inner.outbound_file_transfers.len() >= MAX_OUTBOUND_FILE_TRANSFERS {
            return Err(AppError::bad_request(
                "too many active outbound file transfers",
            ));
        }
    }

    applets::file_transfer::create_outbound_spool(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &cache,
        &applets::file_transfer::OutboundSpoolMetadata {
            transfer_id: transfer_id.clone(),
            client_transfer_id: input.client_transfer_id.clone(),
            owner_session_id: session.session_id.clone(),
            pairing_id: pairing_id.clone(),
            file_name: input.file_name.clone(),
            mime_type: input.mime_type.clone(),
            caption: input.caption.clone(),
            content_sha256: input.content_sha256.clone(),
            size: input.size,
            total_chunks,
        },
    )
    .await
    .map_err(map_file_transfer_error)?;
    state.write_inner().outbound_file_transfers.insert(
        transfer_id.clone(),
        OutboundFileTransfer {
            owner_session_id: session.session_id,
            client_transfer_id: input.client_transfer_id,
            pairing_id,
            file_name: input.file_name,
            mime_type: input.mime_type,
            content_sha256: input.content_sha256,
            size: input.size,
            total_chunks,
            caption: Some(input.caption),
            last_activity_at_unix: now,
            offer_sent: false,
            batch_in_flight: false,
            paused_locally: false,
            paused_by_peer: false,
            acknowledged_indices: Default::default(),
            acknowledged_bytes: 0,
        },
    );
    Ok(Json(FileTransferStartResponse {
        transfer_id,
        protocol,
        staged_chunks: 0,
        resumed: false,
    }))
}

pub(crate) async fn client_file_transfer_status(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<FileTransferDeliverInput>,
) -> Result<Json<FileTransferStatusResponse>, AppError> {
    if !applets::file_transfer::valid_transfer_id(&input.transfer_id) {
        return Err(AppError::bad_request("invalid transfer id"));
    }
    let (pairing_id, acknowledged, total_chunks) = {
        let inner = state.read_inner();
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before querying transfer status",
            ));
        }
        let transfer = inner
            .outbound_file_transfers
            .get(&input.transfer_id)
            .ok_or_else(|| AppError::bad_request("unknown file transfer"))?;
        (
            transfer.pairing_id.clone(),
            transfer.acknowledged_indices.len(),
            transfer.total_chunks,
        )
    };
    let entry = crate::transport::file_recovery::query_and_heal_transfer(
        &state,
        &pairing_id,
        &input.transfer_id,
    )
    .await?;
    Ok(Json(match entry {
        Some(entry) => FileTransferStatusResponse {
            transfer_id: input.transfer_id,
            queried: true,
            complete: entry.complete,
            received_chunks: entry.received_chunks,
            total_chunks: entry.total_chunks,
        },
        None => FileTransferStatusResponse {
            transfer_id: input.transfer_id,
            queried: false,
            complete: false,
            received_chunks: acknowledged,
            total_chunks,
        },
    }))
}

fn validate_source(input: &FileTransferStartInput, chunk_bytes: usize) -> Result<usize, AppError> {
    if !applets::file_transfer::valid_transfer_id(&input.client_transfer_id) {
        return Err(AppError::bad_request("client transfer id is invalid"));
    }
    if input.file_name.trim().is_empty() || input.file_name.chars().count() > 255 {
        return Err(AppError::bad_request(
            "file name must be between 1 and 255 characters",
        ));
    }
    if input.mime_type.chars().count() > 120 {
        return Err(AppError::bad_request("file MIME type is too long"));
    }
    if input.caption.chars().count() > 8_000 {
        return Err(AppError::bad_request("file caption is too long"));
    }
    if !applets::file_transfer::valid_content_sha256(&input.content_sha256) {
        return Err(AppError::bad_request(
            "file content commitment must be a lowercase SHA-256 digest",
        ));
    }
    applets::file_transfer::file_chunk_count(input.size, chunk_bytes).ok_or_else(|| {
        AppError::bad_request("file transfer size exceeds the large-file safety ceiling")
    })
}

fn source_matches(
    metadata: &applets::file_transfer::OutboundSpoolMetadata,
    pairing_id: &str,
    input: &FileTransferStartInput,
    total_chunks: usize,
) -> bool {
    metadata.pairing_id == pairing_id
        && metadata.client_transfer_id == input.client_transfer_id
        && metadata.file_name == input.file_name
        && metadata.mime_type == input.mime_type
        && metadata.caption == input.caption
        && metadata.content_sha256 == input.content_sha256
        && metadata.size == input.size
        && metadata.total_chunks == total_chunks
}

pub(crate) fn prune_outbound_file_transfers(inner: &mut InnerState, now_unix: i64) {
    inner.outbound_file_transfers.retain(|_, transfer| {
        let complete = transfer.acknowledged_indices.len() == transfer.total_chunks
            && transfer.acknowledged_bytes == transfer.size;
        !complete
            || now_unix.saturating_sub(transfer.last_activity_at_unix)
                <= OUTBOUND_FILE_TRANSFER_TTL_SECONDS
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source_input() -> FileTransferStartInput {
        FileTransferStartInput {
            client_transfer_id: "client-file-a".to_string(),
            file_name: "archive.bin".to_string(),
            mime_type: "application/octet-stream".to_string(),
            content_sha256: "a".repeat(64),
            size: 1_024,
            caption: "release".to_string(),
        }
    }

    #[test]
    fn source_reattachment_requires_every_committed_identity_field() {
        let input = source_input();
        let metadata = applets::file_transfer::OutboundSpoolMetadata {
            transfer_id: "file-a".to_string(),
            client_transfer_id: input.client_transfer_id.clone(),
            owner_session_id: "old-session".to_string(),
            pairing_id: "pair-a".to_string(),
            file_name: input.file_name.clone(),
            mime_type: input.mime_type.clone(),
            caption: input.caption.clone(),
            content_sha256: input.content_sha256.clone(),
            size: input.size,
            total_chunks: 1,
        };
        assert!(source_matches(&metadata, "pair-a", &input, 1));

        let mut changed = source_input();
        changed.content_sha256 = "b".repeat(64);
        assert!(!source_matches(&metadata, "pair-a", &changed, 1));
        assert!(!source_matches(&metadata, "pair-b", &input, 1));
        changed = source_input();
        changed.client_transfer_id = "client-file-b".to_string();
        assert!(!source_matches(&metadata, "pair-a", &changed, 1));
        let mut legacy = metadata.clone();
        legacy.client_transfer_id.clear();
        assert!(!source_matches(&legacy, "pair-a", &input, 1));
        changed = source_input();
        changed.caption = "different intent".to_string();
        assert!(!source_matches(&metadata, "pair-a", &changed, 1));
    }
}
