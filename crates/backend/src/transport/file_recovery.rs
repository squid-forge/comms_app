//! Receiver-status recovery for outbound file transfers.
//!
//! Owns the sender-side application of receiver completion reports
//! (`file_transfer_status`) and the pairing-scoped `file_status_query`
//! exchange that heals a completion whose delivery response and pushed
//! report were both lost — without browser-tab or new peer activity
//! (REVIEW:F07).

use serde_json::{Value, json};
use std::path::Path;
use tracing::{debug, warn};

use crate::applets;
use crate::applets::file_transfer::{
    FileResumeEntry, FileStatusQuery, FileTransferStatus, ReceiveCacheContext,
};
use crate::domain::state::{AppState, InnerState, PeerMessageEntry, WsEvent};
use crate::domain::storage::map_file_transfer_error;
use crate::server::boot::AppError;
use crate::transport::payload::{
    decode_payload_body, mark_file_offer_completed, retained_verified_pairing,
};
use crate::transport::peer::send_payload_to_expected_peer;

/// Startup recovery asks the receiver at most this many times before falling
/// back to the existing redelivery/push paths.
const RECOVERY_ATTEMPTS: usize = 3;
const RECOVERY_RETRY_DELAYS_MS: [u64; 2] = [2_000, 10_000];

/// Apply an inbound `file_transfer_status`: the receiver's pushed report that
/// it completed a transfer. Heals the crash window where the final chunk batch
/// reached the receiver but the sender never processed its acknowledgement —
/// without it the sender's history keeps `complete: false` and the UI renders
/// "Transfer interrupted" while the peer holds the finished file.
///
/// Idempotent and replay-safe via the recorded envelope id. When the sender's
/// own delivery loop already recorded completion, the report is accepted as a
/// no-op.
pub(crate) async fn apply_inbound_file_transfer_status(
    state: &AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let input = decode_and_validate_status(payload)?;
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        if !retained_verified_pairing(&inner, pairing_id) {
            return Err(AppError::forbidden(
                "peer relationship changed during file transfer status",
            ));
        }
        if inner.peer_envelope_seen(envelope_id) {
            return Ok(json!({ "accepted": true }));
        }
        if offer_or_allocation_complete(&inner, pairing_id, &input.transfer_id) {
            return Ok(json!({ "accepted": true }));
        }
    }
    let candidate = state.read_inner().clone();
    apply_completion_locked(state, pairing_id, &input, candidate, Some(envelope_id)).await?;
    Ok(json!({ "accepted": true }))
}

/// Sender-side completion healing from a queried receiver status. Shared by
/// the pushed-report path and status-query recovery; returns whether the
/// durable state actually changed.
pub(crate) async fn heal_completed_transfer_from_status(
    state: &AppState,
    pairing_id: &str,
    input: &FileTransferStatus,
) -> Result<bool, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        if !retained_verified_pairing(&inner, pairing_id) {
            return Err(AppError::forbidden(
                "peer relationship changed during file transfer status",
            ));
        }
        if offer_or_allocation_complete(&inner, pairing_id, &input.transfer_id) {
            return Ok(false);
        }
    }
    let candidate = state.read_inner().clone();
    apply_completion_locked(state, pairing_id, input, candidate, None).await
}

/// The receiver's answer to one pairing-scoped `file_status_query`: the
/// durable receive-cache entry for that transfer, falling back to the
/// completion mirrored into the retained inbound offer once the cache entry
/// was evicted. Answers only for transfers offered inbound by this exact
/// pairing.
pub(crate) fn receiver_transfer_status(
    inner: &InnerState,
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    pairing_id: &str,
    transfer_id: &str,
) -> Option<FileResumeEntry> {
    if !applets::file_transfer::valid_transfer_id(transfer_id) {
        return None;
    }
    let offer = inner
        .peer_messages
        .get(pairing_id)?
        .iter()
        .find(|message| {
            message.direction == "received"
                && message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
                && message.payload.get("transferId").and_then(Value::as_str) == Some(transfer_id)
        })?;
    if let Some(entry) = applets::file_transfer::find_resume_entry(file_dir, cache, transfer_id) {
        return Some(entry);
    }
    resume_from_offer_history(offer, transfer_id)
}

fn resume_from_offer_history(
    offer: &PeerMessageEntry,
    transfer_id: &str,
) -> Option<FileResumeEntry> {
    let payload = &offer.payload;
    let total_chunks = payload
        .get("totalChunks")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| *value > 0)?;
    let complete = payload.get("complete").and_then(Value::as_bool) == Some(true);
    let received_chunks = if complete {
        total_chunks
    } else {
        payload
            .get("receivedChunks")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or(0)
            .min(total_chunks)
    };
    Some(FileResumeEntry {
        transfer_id: transfer_id.to_string(),
        file_name: payload
            .get("fileName")
            .and_then(Value::as_str)
            .unwrap_or("file")
            .to_string(),
        mime_type: payload
            .get("mimeType")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream")
            .to_string(),
        caption: payload
            .get("caption")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        content_sha256: payload
            .get("contentSha256")
            .and_then(Value::as_str)
            .filter(|value| applets::file_transfer::valid_content_sha256(value))
            .unwrap_or("")
            .to_string(),
        total_chunks,
        received_chunks,
        complete,
        paused: false,
        path: None,
        storage_mode: "ephemeralEncrypted".to_string(),
        saved_path: None,
        saved_storage_mode: None,
        direction: None,
    })
}

/// Ask the active receiver for one transfer's durable status. `Ok(None)` means
/// the receiver answered but does not know this transfer in the active
/// pairing, or this relationship is known not to support status queries;
/// transport failures surface as errors.
pub(crate) async fn query_peer_transfer_status(
    state: &AppState,
    pairing_id: &str,
    transfer_id: &str,
) -> Result<Option<FileResumeEntry>, AppError> {
    {
        let inner = state.read_inner();
        let negotiated =
            crate::transport::relationship_store::relationship_capabilities(&inner, pairing_id);
        if !crate::transport::capabilities::allows(
            negotiated,
            applets::file_transfer::FILE_STATUS_QUERY_KIND,
        ) {
            debug!(
                transfer_id = %transfer_id,
                "skipping status query for a peer that cannot answer it"
            );
            return Ok(None);
        }
    }
    let delivery = send_payload_to_expected_peer(
        state,
        applets::file_transfer::status_query_payload(&FileStatusQuery {
            transfer_id: transfer_id.to_string(),
        }),
        pairing_id,
    )
    .await?;
    Ok(delivery
        .transfer
        .filter(|entry| entry.transfer_id == transfer_id))
}

/// Query the receiver and, when it reports a validated completion, apply it
/// locally. Returns the receiver's status when the query was answered.
pub(crate) async fn query_and_heal_transfer(
    state: &AppState,
    pairing_id: &str,
    transfer_id: &str,
) -> Result<Option<FileResumeEntry>, AppError> {
    let Some(entry) = query_peer_transfer_status(state, pairing_id, transfer_id).await? else {
        return Ok(None);
    };
    if entry.complete && entry.received_chunks == entry.total_chunks {
        let status = FileTransferStatus {
            transfer_id: entry.transfer_id.clone(),
            content_sha256: entry.content_sha256.clone(),
            total_chunks: entry.total_chunks,
            received_chunks: entry.received_chunks,
            complete: true,
        };
        if applets::file_transfer::validate_status(&status).is_ok() {
            match heal_completed_transfer_from_status(state, pairing_id, &status).await {
                Ok(changed) => {
                    if changed {
                        debug!(
                            transfer_id = %transfer_id,
                            "status-query recovery recorded the receiver's completion"
                        );
                    }
                }
                Err(error) => {
                    warn!(
                        error = ?error,
                        transfer_id = %transfer_id,
                        "status-query recovery could not apply the receiver's completion"
                    );
                }
            }
        }
    }
    Ok(Some(entry))
}

/// Kick off bounded best-effort recovery of incomplete outbound transfers for
/// the active pairing. Runs without any browser tab; unanswered queries fall
/// back to the existing redelivery, push, and visible-tab polling paths.
pub(crate) fn spawn_outbound_transfer_recovery(state: AppState) {
    tokio::spawn(async move {
        for attempt in 1..=RECOVERY_ATTEMPTS {
            let Some((pairing_id, transfer_ids)) = recoverable_outbound_transfers(&state) else {
                return;
            };
            if transfer_ids.is_empty() {
                return;
            }
            let mut retry_needed = false;
            for transfer_id in transfer_ids {
                match query_and_heal_transfer(&state, &pairing_id, &transfer_id).await {
                    Ok(_) => {}
                    Err(error) => {
                        debug!(
                            attempt,
                            error = ?error,
                            transfer_id = %transfer_id,
                            "outbound transfer status query failed during recovery"
                        );
                        retry_needed = true;
                    }
                }
            }
            if !retry_needed {
                return;
            }
            let delay = RECOVERY_RETRY_DELAYS_MS
                .get(attempt - 1)
                .copied()
                .unwrap_or_default();
            tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
        }
    });
}

/// Incomplete, already-offered outbound transfers for the verified active
/// pairing. `None` means recovery cannot run (no pairing, unverified peer, or
/// no configured capsule).
fn recoverable_outbound_transfers(state: &AppState) -> Option<(String, Vec<String>)> {
    recoverable_outbound_transfers_locked(&state.read_inner())
}

fn recoverable_outbound_transfers_locked(inner: &InnerState) -> Option<(String, Vec<String>)> {
    if !inner.settings.peer.verified || inner.settings.peer.capsule_addr.is_empty() {
        return None;
    }
    let pairing_id = inner.pairing.as_ref()?.pairing_id.clone();
    let transfer_ids = inner
        .outbound_file_transfers
        .iter()
        .filter(|(_, transfer)| {
            transfer.pairing_id == pairing_id
                && transfer.offer_sent
                && (transfer.acknowledged_indices.len() < transfer.total_chunks
                    || transfer.acknowledged_bytes < transfer.size)
        })
        .map(|(transfer_id, _)| transfer_id.clone())
        .collect::<Vec<_>>();
    Some((pairing_id, transfer_ids))
}

fn decode_and_validate_status(payload: &Value) -> Result<FileTransferStatus, AppError> {
    decode_payload_body(
        payload,
        applets::file_transfer::FILE_TRANSFER_STATUS_KIND,
        "invalid inbound file transfer status",
    )
    .and_then(|input: FileTransferStatus| {
        applets::file_transfer::validate_status(&input)
            .map_err(map_file_transfer_error)
            .map(|()| input)
    })
}

fn offer_or_allocation_complete(inner: &InnerState, pairing_id: &str, transfer_id: &str) -> bool {
    inner
        .outbound_file_transfers
        .get(transfer_id)
        .map(|transfer| {
            transfer.acknowledged_indices.len() == transfer.total_chunks
                && transfer.acknowledged_bytes == transfer.size
        })
        .unwrap_or_else(|| {
            inner.peer_messages.get(pairing_id).is_some_and(|messages| {
                messages.iter().any(|message| {
                    message.message_id == format!("file-offer-{transfer_id}")
                        && message.payload.get("complete").and_then(Value::as_bool) == Some(true)
                })
            })
        })
}

struct CompletionPlan {
    sizes: Vec<(usize, usize)>,
    in_flight: bool,
    updated_offer: Option<PeerMessageEntry>,
}

/// Validate the report against its allocation and apply completion to the
/// candidate: mark every chunk acknowledged, drop the allocation when no
/// delivery is in flight, and mirror completion into the sent offer.
fn complete_outbound_candidate(
    candidate: &mut InnerState,
    pairing_id: &str,
    input: &FileTransferStatus,
) -> Result<CompletionPlan, AppError> {
    let transfer_id = input.transfer_id.as_str();
    let (sizes, total_chunks, size, in_flight) = {
        let transfer = candidate
            .outbound_file_transfers
            .get(transfer_id)
            .ok_or_else(|| AppError::bad_request("unknown file transfer status target"))?;
        if transfer.pairing_id != pairing_id
            || transfer.content_sha256 != input.content_sha256
            || transfer.total_chunks != input.total_chunks
        {
            return Err(AppError::bad_request(
                "file transfer status does not match its allocation",
            ));
        }
        let sizes = applets::file_transfer::full_chunk_sizes(transfer.size, transfer.total_chunks)
            .ok_or_else(|| AppError::bad_request("file transfer status is inconsistent"))?;
        (
            sizes,
            transfer.total_chunks,
            transfer.size,
            transfer.batch_in_flight,
        )
    };
    // When a delivery is in flight, its own acknowledgement path still owns
    // the final cleanup; this report only makes the completion durable so a
    // lost response cannot regress it. Without a live delivery nobody else
    // will record the completion, so finish the transfer here.
    if let Some(transfer) = candidate.outbound_file_transfers.get_mut(transfer_id) {
        for (index, chunk_size) in &sizes {
            if transfer.acknowledged_indices.insert(*index) {
                transfer.acknowledged_bytes = transfer
                    .acknowledged_bytes
                    .saturating_add(*chunk_size as u64);
            }
        }
    }
    if !in_flight {
        candidate.outbound_file_transfers.remove(transfer_id);
    }
    let updated_offer = candidate
        .peer_messages
        .get_mut(pairing_id)
        .and_then(|messages| mark_file_offer_completed(messages, transfer_id, total_chunks, size));
    Ok(CompletionPlan {
        sizes,
        in_flight,
        updated_offer: updated_offer.map(|(message, _)| message),
    })
}

/// Persist the candidate, swap it in, and update the encrypted outbound spool
/// under the repository-wide mutation → file-cache lock order. When
/// `envelope_id` is present it is recorded on the candidate after allocation
/// validation and before the durable commit, making the destructive report
/// idempotent. Returns whether the sent offer's completion actually changed.
async fn apply_completion_locked(
    state: &AppState,
    pairing_id: &str,
    input: &FileTransferStatus,
    mut candidate: InnerState,
    envelope_id: Option<&str>,
) -> Result<bool, AppError> {
    let plan = complete_outbound_candidate(&mut candidate, pairing_id, input)?;
    let changed = plan.updated_offer.is_some();
    if let Some(envelope_id) = envelope_id
        && (!candidate.replay_capacity_available()
            || !candidate.record_peer_envelope(envelope_id.to_string()))
    {
        return Err(AppError::too_many_requests(
            "peer replay window is saturated; retry after older envelopes expire",
        ));
    }
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    candidate.sessions = state.read_inner().sessions.clone();
    *state.write_inner() = candidate;
    let cache = state.read_inner().receive_cache_context();
    {
        let _spool_guard = state.outbound_file_lock.lock().await;
        if let Err(error) = applets::file_transfer::mark_outbound_acknowledged(
            state.file_dir.as_ref().map(|path| path.as_path()),
            &cache,
            &input.transfer_id,
            &plan.sizes,
            true,
            None,
        )
        .await
        {
            warn!(
                error = ?error,
                transfer_id = %input.transfer_id,
                "receiver-completed file staging could not be fully acknowledged"
            );
        }
        if !plan.in_flight
            && let Err(error) = applets::file_transfer::remove_outbound_spool(
                state.file_dir.as_ref().map(|path| path.as_path()),
                &cache,
                &input.transfer_id,
            )
            .await
        {
            warn!(
                error = ?error,
                transfer_id = %input.transfer_id,
                "receiver-completed file staging could not be removed"
            );
        }
    }
    if let Some(entry) = plan.updated_offer {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            direction: None,
            pairing_id: Some(pairing_id.to_string()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(changed)
}

#[cfg(test)]
#[path = "file_recovery_tests.rs"]
mod tests;
