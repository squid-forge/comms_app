#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessagesResponse {
    pairing_id: String,
    messages: Vec<PeerMessageEntry>,
}

pub(crate) async fn client_messages(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<MessagesResponse>, AppError> {
    let inner = state.read_inner();
    let messages = inner
        .settings
        .peer
        .pairing_id
        .is_empty()
        .then(Vec::new)
        .unwrap_or_else(|| {
            inner
                .peer_messages
                .get(&inner.settings.peer.pairing_id)
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(is_conversation_message)
                .collect()
        });
    Ok(Json(MessagesResponse {
        pairing_id: inner.settings.peer.pairing_id.clone(),
        messages,
    }))
}

pub(crate) async fn client_file_chunk_batch(
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
    Json(input): Json<FileChunkBatchInput>,
) -> Result<Json<FileStageResponse>, AppError> {
    let input = ValidatedChunkBatch::new(input).map_err(map_file_transfer_error)?;
    let chunk_sizes = input.chunk_sizes();
    let first = input.chunks()[0].clone();
    let (cache, _batch_lease) = claim_outbound_batch(&state, &session, &first, chunk_sizes)?;
    let _spool_guard = state.outbound_file_lock.lock().await;
    validate_staging_scope(&state, &session, &first, chunk_sizes)?;
    let staged = applets::file_transfer::stage_outbound_batch(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &cache,
        input.input(),
    )
    .await
    .map_err(map_file_transfer_error)?;
    Ok(Json(staging_response(staged)))
}

pub(super) fn claim_outbound_batch(
    state: &AppState,
    session: &SessionRecord,
    first: &applets::file_transfer::FileChunkInput,
    chunk_sizes: &[(usize, usize)],
) -> Result<
    (
        applets::file_transfer::ReceiveCacheContext,
        OutboundBatchLease,
    ),
    AppError,
> {
    let mut batch_lease = OutboundBatchLease::new(state.clone(), first.transfer_id.clone());
    let cache = {
        let mut inner = state.write_inner();
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before staging files",
            ));
        }
        let current_pairing_id = inner
            .pairing
            .as_ref()
            .map(|pairing| pairing.pairing_id.clone())
            .ok_or_else(|| AppError::bad_request("active peer changed during the file transfer"))?;
        let transfer = inner
            .outbound_file_transfers
            .get_mut(&first.transfer_id)
            .ok_or_else(|| AppError::bad_request("unknown file transfer allocation"))?;
        validate_outbound_file_batch(
            transfer,
            &session.session_id,
            &current_pairing_id,
            first,
            chunk_sizes,
        )?;
        if transfer.owner_session_id.is_empty() {
            transfer.owner_session_id = session.session_id.clone();
        }
        if transfer.batch_in_flight {
            return Err(AppError::bad_request(
                "a file batch is already being staged for this transfer",
            ));
        }
        if transfer.paused_locally {
            return Err(AppError::bad_request(
                "file transfer is paused by the sender",
            ));
        }
        transfer.last_activity_at_unix = OffsetDateTime::now_utc().unix_timestamp();
        transfer.batch_in_flight = true;
        batch_lease.arm();
        inner.receive_cache_context()
    };
    Ok((cache, batch_lease))
}

pub(super) fn validate_staging_scope(
    state: &AppState,
    session: &SessionRecord,
    first: &applets::file_transfer::FileChunkInput,
    chunk_sizes: &[(usize, usize)],
) -> Result<(), AppError> {
    let inner = state.read_inner();
    if !inner.settings.peer.verified {
        return Err(AppError::forbidden("active peer verification was revoked"));
    }
    let pairing = inner
        .pairing
        .as_ref()
        .ok_or_else(|| AppError::bad_request("active peer changed during the file transfer"))?;
    let transfer = inner
        .outbound_file_transfers
        .get(&first.transfer_id)
        .ok_or_else(|| AppError::bad_request("file transfer allocation was removed"))?;
    validate_outbound_file_batch(
        transfer,
        &session.session_id,
        &pairing.pairing_id,
        first,
        chunk_sizes,
    )?;
    if transfer.paused_locally {
        return Err(AppError::bad_request(
            "file transfer is paused by the sender",
        ));
    }
    Ok(())
}

pub(super) fn staging_response(
    staged: applets::file_transfer::OutboundSpoolEntry,
) -> FileStageResponse {
    FileStageResponse {
        staged: true,
        transfer: OutboundTransferStatus {
            transfer_id: staged.metadata.transfer_id,
            file_name: staged.metadata.file_name,
            mime_type: staged.metadata.mime_type,
            caption: staged.metadata.caption,
            content_sha256: staged.metadata.content_sha256,
            total_chunks: staged.metadata.total_chunks,
            staged_chunks: Some(staged.staged_chunks),
            received_chunks: staged.acknowledged_indices.len(),
            complete: false,
            outgoing: true,
            total_bytes: staged.metadata.size,
        },
    }
}

pub(crate) async fn client_file_transfer_deliver(
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
    Json(input): Json<FileTransferDeliverInput>,
) -> Result<Json<FileDeliveryResponse>, AppError> {
    let cache = state.read_inner().receive_cache_context();
    let (spool, batch) = applets::file_transfer::outbound_spool_batch(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &cache,
        &input.transfer_id,
    )
    .await
    .map_err(map_file_transfer_error)?;
    if batch.chunks.is_empty() {
        return Ok(Json(FileDeliveryResponse::Pending(
            PendingFileDeliveryResponse {
                transfer: OutboundTransferStatus {
                    transfer_id: spool.metadata.transfer_id,
                    file_name: spool.metadata.file_name,
                    mime_type: spool.metadata.mime_type,
                    caption: spool.metadata.caption,
                    content_sha256: spool.metadata.content_sha256,
                    total_chunks: spool.metadata.total_chunks,
                    staged_chunks: None,
                    received_chunks: spool.acknowledged_indices.len(),
                    complete: spool.acknowledged_indices.len() == spool.metadata.total_chunks,
                    outgoing: true,
                    total_bytes: spool.metadata.size,
                },
            },
        )));
    }
    let batch = ValidatedChunkBatch::new(batch).map_err(map_file_transfer_error)?;
    deliver_outbound_batch(state, session, batch)
        .await
        .map(|response| Json(FileDeliveryResponse::Delivered(Box::new(response))))
}

async fn deliver_outbound_batch(
    state: AppState,
    session: SessionRecord,
    input: ValidatedChunkBatch,
) -> Result<DeliveredFileResponse, AppError> {
    let chunk_sizes = input.chunk_sizes();
    let first = input.chunks()[0].clone();
    debug!(
        chunks = input.chunks().len(),
        first_index = first.index,
        "client file chunk batch send requested"
    );
    let mut batch_lease = OutboundBatchLease::new(state.clone(), first.transfer_id.clone());
    let (pairing_id, should_send_offer, cache, client_transfer_id) = {
        let mut inner = state.write_inner();
        prune_outbound_file_transfers(&mut inner, OffsetDateTime::now_utc().unix_timestamp());
        let current_pairing_id = inner
            .pairing
            .as_ref()
            .map(|pairing| pairing.pairing_id.clone())
            .ok_or_else(|| AppError::bad_request("active peer changed during the file transfer"))?;
        let transfer = inner
            .outbound_file_transfers
            .get_mut(&first.transfer_id)
            .ok_or_else(|| AppError::bad_request("unknown or expired file transfer allocation"))?;
        validate_outbound_file_batch(
            transfer,
            &session.session_id,
            &current_pairing_id,
            &first,
            chunk_sizes,
        )?;
        if transfer.owner_session_id.is_empty() {
            transfer.owner_session_id = session.session_id.clone();
        }
        if transfer.batch_in_flight {
            return Err(AppError::bad_request(
                "a file batch is already in flight for this transfer",
            ));
        }
        if transfer.paused_locally {
            return Err(AppError::bad_request(
                "file transfer is paused by the sender",
            ));
        }
        if transfer.paused_by_peer {
            return Err(AppError::bad_request(
                "file transfer is paused by the receiver",
            ));
        }
        if let Some(caption) = transfer.caption.as_ref() {
            if caption != &first.caption {
                return Err(AppError::bad_request(
                    "file transfer caption does not match its allocation",
                ));
            }
        } else {
            transfer.caption = Some(first.caption.clone());
        }
        if !transfer.offer_sent && !input.chunks().iter().any(|chunk| chunk.index == 0) {
            return Err(AppError::bad_request(
                "the first file batch must include chunk zero",
            ));
        }
        transfer.last_activity_at_unix = OffsetDateTime::now_utc().unix_timestamp();
        batch_lease.arm();
        transfer.batch_in_flight = true;
        let (pairing_id, should_send_offer, client_transfer_id) = (
            transfer.pairing_id.clone(),
            !transfer.offer_sent,
            transfer.client_transfer_id.clone(),
        );
        let cache = inner.receive_cache_context();
        (pairing_id, should_send_offer, cache, client_transfer_id)
    };

    let mut offer_message = None;
    if should_send_offer {
        let offer_payload = applets::file_transfer::offer_payload(
            &first,
            (!client_transfer_id.is_empty()).then_some(client_transfer_id.as_str()),
        );
        let _ = send_payload_to_expected_peer(&state, offer_payload.clone(), &pairing_id).await?;
        {
            let _spool_guard = state.outbound_file_lock.lock().await;
            applets::file_transfer::mark_outbound_acknowledged(
                state.file_dir.as_ref().map(|path| path.as_path()),
                &cache,
                &first.transfer_id,
                &[],
                true,
                None,
            )
            .await
            .map_err(map_file_transfer_error)?;
        }
        let _mutation_guard = state.persistent_mutation_lock.lock().await;
        let (candidate, entry) = {
            let inner = state.read_inner();
            let (from_peer_id, from_display_name) = (
                inner.client_identity.client_id.clone(),
                inner.client_identity.display_name.clone(),
            );
            let mut candidate = inner.clone();
            let transfer = candidate
                .outbound_file_transfers
                .get_mut(&first.transfer_id)
                .ok_or_else(|| {
                    AppError::bad_request("active peer changed during the file transfer")
                })?;
            if transfer.pairing_id != pairing_id {
                return Err(AppError::bad_request(
                    "active peer changed during the file transfer",
                ));
            }
            transfer.offer_sent = true;
            let mut history_payload = offer_payload;
            history_payload["complete"] = json!(false);
            history_payload["receivedChunks"] = json!(0);
            history_payload["size"] = json!(transfer.size);
            let entry = PeerMessageEntry {
                message_id: format!("file-offer-{}", first.transfer_id),
                direction: "sent".to_string(),
                received_at: format_time(OffsetDateTime::now_utc()),
                pairing_id: pairing_id.clone(),
                from_peer_id,
                from_display_name,
                payload: history_payload,
            };
            push_peer_message_locked(&mut candidate, entry.clone());
            (candidate, entry)
        };
        if let Err(error) = persist_before_commit(state.persist_snapshot(&candidate), || {
            let messages = candidate
                .peer_messages
                .get(&pairing_id)
                .cloned()
                .unwrap_or_default();
            let mut inner = state.write_inner();
            if let Some(transfer) = inner.outbound_file_transfers.get_mut(&first.transfer_id) {
                transfer.offer_sent = true;
            }
            inner.peer_messages.insert(pairing_id.clone(), messages);
        })
        .await
        {
            warn!(error = %error, transfer_id = %first.transfer_id, "peer accepted file offer but local history persistence failed");
            return Err(AppError::internal(
                "the peer accepted the file offer, but local history could not be written; retry delivery",
            ));
        }
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            direction: None,
            pairing_id: Some(pairing_id.clone()),
            settings: None,
            message: Some(entry.clone()),
            transfer: None,
        });
        offer_message = Some(entry);
    }

    let delivery = send_payload_to_expected_peer(
        &state,
        applets::file_transfer::chunk_batch_payload(input.input()),
        &pairing_id,
    )
    .await?;
    let peer_acknowledgement = delivery
        .transfer
        .clone()
        .ok_or_else(|| AppError::bad_request("peer did not return file progress"))?;
    let mut response = DeliveredFileResponse {
        delivery,
        message: None,
        persistence_warning: None,
    };
    validate_peer_file_acknowledgement(&first, chunk_sizes, &peer_acknowledgement)?;
    // Completion updates both the encrypted outbound spool and durable message
    // history. Serialize it with every other durable snapshot before taking the
    // spool lock (the repository-wide mutation -> file-cache lock order), or an
    // older concurrent settings/history snapshot can roll this acknowledgement
    // back on disk.
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    applets::file_transfer::mark_outbound_acknowledged(
        state.file_dir.as_ref().map(|path| path.as_path()),
        &cache,
        &first.transfer_id,
        chunk_sizes,
        true,
        None,
    )
    .await
    .map_err(map_file_transfer_error)?;
    let completed_offer = {
        let mut inner = state.write_inner();
        let (transfer_complete, total_chunks, size) = {
            let transfer = inner
                .outbound_file_transfers
                .get_mut(&first.transfer_id)
                .ok_or_else(|| {
                    AppError::bad_request("active peer changed during the file transfer")
                })?;
            for &(index, size) in chunk_sizes {
                if transfer.acknowledged_indices.insert(index) {
                    transfer.acknowledged_bytes =
                        transfer.acknowledged_bytes.saturating_add(size as u64);
                }
            }
            (
                transfer.acknowledged_indices.len() == transfer.total_chunks
                    && transfer.acknowledged_bytes == transfer.size,
                transfer.total_chunks,
                transfer.size,
            )
        };
        if transfer_complete {
            inner
                .peer_messages
                .get_mut(&pairing_id)
                .and_then(|messages| {
                    crate::transport::payload::mark_file_offer_completed(
                        messages,
                        &first.transfer_id,
                        total_chunks,
                        size,
                    )
                })
        } else {
            None
        }
    };
    if let Some((message, changed)) = completed_offer {
        if let Err(error) = state.persist().await {
            warn!(error = %error, transfer_id = %first.transfer_id, "peer acknowledged completed file but local history persistence failed");
            response.persistence_warning = Some(
                "The file was delivered, but it could not be saved in this device’s history."
                    .to_string(),
            );
        }
        if changed {
            state.broadcast(WsEvent {
                event_type: "peer_message".to_string(),
                direction: None,
                pairing_id: Some(pairing_id.clone()),
                settings: None,
                message: Some(message.clone()),
                transfer: None,
            });
        }
        offer_message = Some(message);
    }
    if let Some(message) = offer_message {
        response.message = Some(message);
    }
    if peer_acknowledgement.complete {
        if let Err(error) = applets::file_transfer::remove_outbound_spool(
            state.file_dir.as_ref().map(|path| path.as_path()),
            &cache,
            &first.transfer_id,
        )
        .await
        {
            warn!(error = ?error, transfer_id = %first.transfer_id, "completed outbound staging data could not be removed");
            response.persistence_warning = Some(
                "The file was delivered, but its temporary encrypted copy could not be removed."
                    .to_string(),
            );
        } else {
            state
                .write_inner()
                .outbound_file_transfers
                .remove(&first.transfer_id);
        }
    }
    Ok(response)
}

pub(super) struct OutboundBatchLease {
    state: AppState,
    transfer_id: String,
    armed: bool,
}

impl OutboundBatchLease {
    fn new(state: AppState, transfer_id: String) -> Self {
        Self {
            state,
            transfer_id,
            armed: false,
        }
    }

    fn arm(&mut self) {
        self.armed = true;
    }
}

impl Drop for OutboundBatchLease {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        if let Some(transfer) = self
            .state
            .write_inner()
            .outbound_file_transfers
            .get_mut(&self.transfer_id)
        {
            transfer.batch_in_flight = false;
        }
    }
}

pub(super) fn clear_receive_cache(
    state: &AppState,
    usage: &mut ReceiveCacheUsage,
) -> Result<(), AppError> {
    if let Some(file_dir) = state.file_dir.as_ref() {
        applets::file_transfer::clear_receive_cache(file_dir.as_path())
            .map_err(|error| AppError::internal(error.to_string()))?;
        applets::file_transfer::clear_outbound_cache(file_dir.as_path())
            .map_err(|error| AppError::internal(error.to_string()))?;
    }
    usage.clear();
    Ok(())
}

fn validate_outbound_file_batch(
    transfer: &OutboundFileTransfer,
    session_id: &str,
    pairing_id: &str,
    first: &applets::file_transfer::FileChunkInput,
    chunk_sizes: &[(usize, usize)],
) -> Result<(), AppError> {
    if !transfer.owner_session_id.is_empty() && transfer.owner_session_id != session_id {
        return Err(AppError::forbidden(
            "file transfer allocation belongs to another client session",
        ));
    }
    if transfer.pairing_id != pairing_id {
        return Err(AppError::bad_request(
            "file transfer allocation belongs to a different peer",
        ));
    }
    if transfer.file_name != first.file_name
        || transfer.mime_type != first.mime_type
        || transfer.content_sha256 != first.content_sha256
        || transfer.total_chunks != first.total_chunks
    {
        return Err(AppError::bad_request(
            "file chunk metadata does not match its allocation",
        ));
    }
    for (index, size) in chunk_sizes {
        if *index >= transfer.total_chunks {
            return Err(AppError::bad_request(
                "file chunk index exceeds its allocation",
            ));
        }
        let expected = if (*index).checked_add(1) == Some(transfer.total_chunks) {
            // The allocation uses div_ceil, but reject malformed inputs rather
            // than relying on usize subtraction if this is reused inbound.
            let preceding_chunks = transfer
                .total_chunks
                .checked_sub(1)
                .ok_or_else(|| AppError::bad_request("file chunk count is inconsistent"))?;
            let full_chunks_bytes = applets::file_transfer::MAX_FILE_CHUNK_BYTES
                .checked_mul(preceding_chunks)
                .ok_or_else(|| AppError::bad_request("file chunk count is inconsistent"))?;
            let transfer_size = usize::try_from(transfer.size)
                .map_err(|_| AppError::bad_request("file size does not fit this platform"))?;
            if transfer_size < full_chunks_bytes {
                return Err(AppError::bad_request(
                    "file chunk count is larger than the file size allows",
                ));
            }
            transfer_size - full_chunks_bytes
        } else {
            applets::file_transfer::MAX_FILE_CHUNK_BYTES
        };
        if *size != expected {
            return Err(AppError::bad_request(format!(
                "file chunk {index} has {size} bytes; expected {expected}"
            )));
        }
    }
    Ok(())
}

fn validate_peer_file_acknowledgement(
    first: &applets::file_transfer::FileChunkInput,
    chunk_sizes: &[(usize, usize)],
    acknowledgement: &applets::file_transfer::FileResumeEntry,
) -> Result<(), AppError> {
    if acknowledgement.transfer_id != first.transfer_id
        || acknowledgement.content_sha256 != first.content_sha256
        || acknowledgement.total_chunks != first.total_chunks
        || acknowledgement.received_chunks > acknowledgement.total_chunks
    {
        return Err(AppError::bad_request(
            "peer file acknowledgement does not match the transfer",
        ));
    }
    let required_prefix = chunk_sizes
        .iter()
        .map(|(index, _)| index.saturating_add(1))
        .max()
        .unwrap_or_default();
    if acknowledgement.received_chunks < required_prefix {
        return Err(AppError::bad_request(format!(
            "peer confirmed only {} of {} required file chunks",
            acknowledgement.received_chunks, required_prefix
        )));
    }
    if acknowledgement.complete != (acknowledgement.received_chunks == first.total_chunks) {
        return Err(AppError::bad_request(
            "peer file completion acknowledgement is inconsistent",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[path = "file_allocation_tests.rs"]
mod file_allocation_tests;
use anyhow::Result;
use axum::{Extension, Json, extract::State};
use serde::Serialize;
use serde_json::json;
use time::OffsetDateTime;
use tracing::{debug, warn};

use crate::applets;
use crate::applets::file_transfer::{FileChunkBatchInput, ReceiveCacheUsage, ValidatedChunkBatch};
use crate::domain::durable_commit::persist_before_commit;
use crate::domain::state::*;
use crate::domain::storage::*;
use crate::server::boot::*;
use crate::support::util::*;
use crate::transport::peer::*;
use crate::transport::settings_protocol::*;
use crate::web::outbound_files::prune_outbound_file_transfers;
use crate::web::responses::*;
