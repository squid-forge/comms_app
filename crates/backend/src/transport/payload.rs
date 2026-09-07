//! Canonical decoding of inbound peer payloads and control handlers that
//! mutate conversation history without inserting a new message.
//!
//! Extracted from `transport/peer.rs` so the peer-envelope transport stays
//! under its size ceiling and so payload dispatch owns its own control kinds
//! (such as delete-for-both-parties) in one place.

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tracing::warn;

use crate::applets;
use crate::applets::chat::{
    CHAT_DELETE_KIND, CONVERSATION_CLEAR_KIND, ChatDeleteInput, ChatInput, ConversationClearInput,
    FILE_DELETE_KIND, FILE_NOTE_KIND, FileDeleteInput, FileNoteInput, REPLY_TO_MAX_CHARS,
};
use crate::applets::file_transfer::{FileChunkBatchInput, FileChunkInput, ValidatedChunkBatch};
use crate::domain::state::{InnerState, PeerMessageEntry, WsEvent};
use crate::domain::storage::{map_file_transfer_error, payload_kind};
use crate::server::boot::AppError;
use crate::support::util::format_time;

/// Decode and re-encode an inbound payload into its canonical form, returning
/// the canonical payload and any validated file-chunk batch that persistence
/// must consume.
pub(crate) fn canonical_inbound_payload(
    payload: &Value,
) -> Result<(Value, Option<ValidatedChunkBatch>), AppError> {
    let mut file_batch = None;
    let payload = match payload_kind(payload) {
        "chat" => {
            let input: ChatInput =
                decode_payload_body(payload, "chat", "invalid inbound chat message")?;
            if input.body.trim().is_empty() || input.body.chars().count() > 20_000 {
                return Err(AppError::bad_request("invalid inbound chat message"));
            }
            if !input.reply_to.is_empty()
                && !applets::chat::valid_reference(&input.reply_to, REPLY_TO_MAX_CHARS)
            {
                return Err(AppError::bad_request("invalid inbound chat reply target"));
            }
            if !input.client_message_id.is_empty()
                && !applets::chat::valid_reference(
                    &input.client_message_id,
                    applets::chat::REPLY_TO_MAX_CHARS,
                )
            {
                return Err(AppError::bad_request("invalid inbound client message id"));
            }
            let reply = if input.reply_to.is_empty() {
                None
            } else {
                Some(input.reply_to.as_str())
            };
            let client_message_id = if input.client_message_id.is_empty() {
                None
            } else {
                Some(input.client_message_id.as_str())
            };
            applets::chat::payload_with_reply_and_client_id(input.body, reply, client_message_id)
        }
        CHAT_DELETE_KIND => {
            let input: ChatDeleteInput =
                decode_payload_body(payload, CHAT_DELETE_KIND, "invalid inbound chat delete")?;
            applets::chat::delete_payload(input.message_id)
        }
        CONVERSATION_CLEAR_KIND => {
            let _: ConversationClearInput = decode_payload_body(
                payload,
                CONVERSATION_CLEAR_KIND,
                "invalid inbound conversation clear",
            )?;
            applets::chat::conversation_clear_payload()
        }
        FILE_DELETE_KIND => {
            let input: FileDeleteInput =
                decode_payload_body(payload, FILE_DELETE_KIND, "invalid inbound file delete")?;
            if !applets::chat::valid_reference(
                &input.transfer_id,
                applets::chat::FILE_TRANSFER_ID_MAX_CHARS,
            ) {
                return Err(AppError::bad_request("invalid inbound file delete"));
            }
            applets::chat::file_delete_payload(input.transfer_id)
        }
        FILE_NOTE_KIND => {
            let input: FileNoteInput =
                decode_payload_body(payload, FILE_NOTE_KIND, "invalid inbound file note")?;
            let note = input.note.trim();
            if !applets::chat::valid_reference(
                &input.transfer_id,
                applets::chat::FILE_TRANSFER_ID_MAX_CHARS,
            ) || note.is_empty()
                || note.chars().count() > applets::chat::FILE_NOTE_MAX_CHARS
            {
                return Err(AppError::bad_request("invalid inbound file note"));
            }
            applets::chat::file_note_payload(input.transfer_id, note.to_string())
        }
        "file_offer" => {
            let (input, client_transfer_id) = applets::file_transfer::parse_offer_payload(payload)
                .map_err(map_file_transfer_error)?;
            applets::file_transfer::offer_payload(&input, client_transfer_id.as_deref())
        }
        "file_chunk" => {
            let input: FileChunkInput =
                decode_payload_body(payload, "file_chunk", "invalid inbound file chunk")?;
            let batch = ValidatedChunkBatch::new(FileChunkBatchInput {
                chunks: vec![input],
            })
            .map_err(map_file_transfer_error)?;
            let payload = applets::file_transfer::chunk_payload(&batch.chunks()[0]);
            file_batch = Some(batch);
            payload
        }
        "file_chunk_batch" => {
            let input: FileChunkBatchInput = decode_payload_body(
                payload,
                "file_chunk_batch",
                "invalid inbound file chunk batch",
            )?;
            let batch = ValidatedChunkBatch::new(input).map_err(map_file_transfer_error)?;
            let payload = applets::file_transfer::chunk_batch_payload(batch.input());
            file_batch = Some(batch);
            payload
        }
        applets::file_transfer::FILE_TRANSFER_CONTROL_KIND => {
            let input = decode_payload_body(
                payload,
                applets::file_transfer::FILE_TRANSFER_CONTROL_KIND,
                "invalid inbound file transfer control",
            )?;
            applets::file_transfer::validate_control(&input).map_err(map_file_transfer_error)?;
            applets::file_transfer::control_payload(&input)
        }
        applets::file_transfer::FILE_TRANSFER_STATUS_KIND => {
            let input = decode_payload_body(
                payload,
                applets::file_transfer::FILE_TRANSFER_STATUS_KIND,
                "invalid inbound file transfer status",
            )?;
            applets::file_transfer::validate_status(&input).map_err(map_file_transfer_error)?;
            applets::file_transfer::status_payload(&input)
        }
        "iroh_media_control" => {
            let control = decode_payload_field(
                payload,
                "iroh_media_control",
                "control",
                "invalid inbound media control",
            )?;
            applets::iroh_media::validate_control(&control).map_err(AppError::bad_request)?;
            applets::iroh_media::payload(control)
        }
        "iroh_media_packet" => {
            let packet = decode_payload_field(
                payload,
                "iroh_media_packet",
                "packet",
                "invalid inbound media packet",
            )?;
            applets::iroh_media::validate_packet(&packet).map_err(AppError::bad_request)?;
            applets::iroh_media::packet_payload(packet)
        }
        "iroh_media_packet_batch" => {
            let input = decode_payload_body(
                payload,
                "iroh_media_packet_batch",
                "invalid inbound media packet batch",
            )?;
            applets::iroh_media::validate_packet_batch(&input).map_err(AppError::bad_request)?;
            applets::iroh_media::packet_batch_payload(input)
        }
        _ => return Err(AppError::bad_request("unsupported inbound payload kind")),
    };
    Ok((payload, file_batch))
}

/// Clear app-owned content for the active conversation without changing its
/// pairing, verification, relationship identity, or local browser sessions.
///
/// `envelope_id` is present for a peer-requested clear. Recording it before the
/// state commit makes the destructive control idempotent while the retained
/// replay set prevents already-seen messages from reappearing after the wipe.
pub(crate) async fn clear_active_conversation(
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: Option<&str>,
    require_verified: bool,
) -> Result<bool, AppError> {
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        if !inner.allowed_pairing_ids.contains(pairing_id)
            || inner
                .pairing
                .as_ref()
                .is_none_or(|pairing| pairing.pairing_id != pairing_id)
        {
            return Err(AppError::forbidden(
                "active peer changed during conversation clear",
            ));
        }
        if require_verified && !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before clearing peer data",
            ));
        }
        if envelope_id.is_some_and(|id| inner.peer_envelope_seen(id)) {
            return Ok(false);
        }
    }

    let mut candidate = state.read_inner().clone();
    if let Some(id) = envelope_id
        && (!candidate.replay_capacity_available()
            || !candidate.record_peer_envelope(id.to_string()))
    {
        return Err(AppError::too_many_requests(
            "peer replay window is saturated; retry after older envelopes expire",
        ));
    }
    if !candidate.clear_conversation_data(pairing_id) {
        return Err(AppError::bad_request(
            "active conversation changed during clear",
        ));
    }

    let mut receive_guard = state.inbound_file_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    candidate.sessions = state.read_inner().sessions.clone();
    *state.write_inner() = candidate;
    receive_guard.clear();
    if let Some(file_dir) = state.file_dir.as_ref()
        && let Err(error) =
            applets::file_transfer::clear_conversation_file_cache(file_dir.as_path())
    {
        warn!(
            error = %error,
            "inaccessible conversation file residue could not be removed"
        );
    }
    drop(receive_guard);
    state.broadcast(WsEvent {
        event_type: "conversation_cleared".to_string(),
        pairing_id: Some(pairing_id.to_string()),
        settings: None,
        message: None,
        transfer: None,
    });
    Ok(true)
}

fn decode_payload_body<T>(
    payload: &Value,
    expected_kind: &str,
    invalid_message: &'static str,
) -> Result<T, AppError>
where
    T: DeserializeOwned,
{
    let Some(mut fields) = payload.as_object().cloned() else {
        return Err(AppError::bad_request(invalid_message));
    };
    if fields.remove("kind").as_ref().and_then(Value::as_str) != Some(expected_kind) {
        return Err(AppError::bad_request(invalid_message));
    }
    serde_json::from_value(Value::Object(fields))
        .map_err(|_| AppError::bad_request(invalid_message))
}

fn decode_payload_field<T>(
    payload: &Value,
    expected_kind: &str,
    field: &str,
    invalid_message: &'static str,
) -> Result<T, AppError>
where
    T: DeserializeOwned,
{
    let Some(mut fields) = payload.as_object().cloned() else {
        return Err(AppError::bad_request(invalid_message));
    };
    if fields.remove("kind").as_ref().and_then(Value::as_str) != Some(expected_kind)
        || fields.len() != 1
    {
        return Err(AppError::bad_request(invalid_message));
    }
    let value = fields
        .remove(field)
        .ok_or_else(|| AppError::bad_request(invalid_message))?;
    serde_json::from_value(value).map_err(|_| AppError::bad_request(invalid_message))
}

fn retained_verified_pairing(inner: &InnerState, pairing_id: &str) -> bool {
    inner.allowed_pairing_ids.contains(pairing_id)
        && inner.pairings.contains_key(pairing_id)
        && inner
            .relationships
            .values()
            .any(|peer| peer.pairing_id == pairing_id && peer.verified)
}

/// Apply an inbound `chat_delete`: remove the targeted message from history,
/// persist, and broadcast a local deletion event. The envelope id is recorded
/// so a replay is deduplicated by the existing freshness check. Idempotent if
/// the target is already gone.
pub(crate) async fn apply_inbound_chat_delete(
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let input: ChatDeleteInput =
        decode_payload_body(payload, CHAT_DELETE_KIND, "invalid inbound chat delete")?;
    if !applets::chat::valid_reference(&input.message_id, 160) {
        return Err(AppError::bad_request("invalid chat delete target"));
    }
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        if !retained_verified_pairing(&inner, pairing_id) {
            return Err(AppError::forbidden(
                "peer relationship changed during delete",
            ));
        }
        if inner.peer_envelope_seen(envelope_id) {
            return Ok(json!({ "accepted": true }));
        }
    }
    let mut candidate = state.read_inner().clone();
    // Record the envelope even when the target is already absent. Otherwise a
    // restart would make an authenticated control valid again.
    if !candidate.replay_capacity_available()
        || !candidate.record_peer_envelope(envelope_id.to_string())
    {
        return Err(AppError::too_many_requests(
            "peer replay window is saturated; retry after older envelopes expire",
        ));
    }
    let mut removed = None;
    if let Some(messages) = candidate.peer_messages.get_mut(pairing_id) {
        messages.retain(|message| {
            if message.message_id == input.message_id
                && message.payload.get("kind").and_then(Value::as_str) == Some("chat")
            {
                removed = Some(message.clone());
                false
            } else {
                true
            }
        });
    }
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    candidate.sessions = state.read_inner().sessions.clone();
    *state.write_inner() = candidate;
    if let Some(entry) = removed {
        state.broadcast(WsEvent {
            event_type: "message_deleted".to_string(),
            pairing_id: Some(pairing_id.to_string()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(json!({ "accepted": true }))
}

/// Dispatch authenticated chat controls that complete outside the general
/// message-ingest path.
pub(crate) async fn apply_inbound_chat_control(
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Option<Result<Value, AppError>> {
    match payload.get("kind").and_then(Value::as_str) {
        Some(CONVERSATION_CLEAR_KIND) => {
            Some(apply_inbound_conversation_clear(state, pairing_id, envelope_id, payload).await)
        }
        Some(CHAT_DELETE_KIND) => {
            Some(apply_inbound_chat_delete(state, pairing_id, envelope_id, payload).await)
        }
        Some(FILE_DELETE_KIND) => {
            Some(apply_inbound_file_delete(state, pairing_id, envelope_id, payload).await)
        }
        Some(FILE_NOTE_KIND) => {
            Some(apply_inbound_file_note(state, pairing_id, envelope_id, payload).await)
        }
        Some(applets::file_transfer::FILE_TRANSFER_STATUS_KIND) => {
            Some(apply_inbound_file_transfer_status(state, pairing_id, envelope_id, payload).await)
        }
        _ => None,
    }
}

/// Mirror confirmed completion into the durable sent file offer so
/// both sides render the same transfer status. Returns the updated entry and
/// whether the recorded state actually changed.
pub(crate) fn mark_file_offer_completed(
    messages: &mut [PeerMessageEntry],
    transfer_id: &str,
    total_chunks: usize,
    size: u64,
) -> Option<(PeerMessageEntry, bool)> {
    let message_id = format!("file-offer-{transfer_id}");
    let message = messages
        .iter_mut()
        .find(|message| message.message_id == message_id)?;
    let changed = message.payload.get("complete").and_then(Value::as_bool) != Some(true);
    message.payload["complete"] = json!(true);
    message.payload["receivedChunks"] = json!(total_chunks);
    message.payload["size"] = json!(size);
    if changed {
        message.payload["completedAt"] = json!(format_time(OffsetDateTime::now_utc()));
    }
    Some((message.clone(), changed))
}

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
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let input = decode_payload_body(
        payload,
        applets::file_transfer::FILE_TRANSFER_STATUS_KIND,
        "invalid inbound file transfer status",
    )
    .and_then(|input: applets::file_transfer::FileTransferStatus| {
        applets::file_transfer::validate_status(&input)
            .map_err(map_file_transfer_error)
            .map(|()| input)
    })?;
    let transfer_id = input.transfer_id.clone();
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
        let already_completed = inner
            .outbound_file_transfers
            .get(&transfer_id)
            .map(|transfer| {
                transfer.acknowledged_indices.len() == transfer.total_chunks
                    && transfer.acknowledged_bytes == transfer.size
            })
            .unwrap_or_else(|| offer_already_complete(&inner, pairing_id, &transfer_id));
        if already_completed {
            return Ok(json!({ "accepted": true }));
        }
    }
    let mut candidate = state.read_inner().clone();
    let (sizes, total_chunks, size, in_flight) = {
        let transfer = candidate
            .outbound_file_transfers
            .get(&transfer_id)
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
    if !candidate.replay_capacity_available()
        || !candidate.record_peer_envelope(envelope_id.to_string())
    {
        return Err(AppError::too_many_requests(
            "peer replay window is saturated; retry after older envelopes expire",
        ));
    }
    // When a delivery is in flight, its own acknowledgement path still owns
    // the final cleanup; this report only makes the completion durable so a
    // lost response cannot regress it. Without a live delivery nobody else
    // will record the completion, so finish the transfer here.
    if let Some(transfer) = candidate.outbound_file_transfers.get_mut(&transfer_id) {
        for (index, chunk_size) in &sizes {
            if transfer.acknowledged_indices.insert(*index) {
                transfer.acknowledged_bytes = transfer
                    .acknowledged_bytes
                    .saturating_add(*chunk_size as u64);
            }
        }
    }
    if !in_flight {
        candidate.outbound_file_transfers.remove(&transfer_id);
    }
    let mut updated = None;
    if let Some(messages) = candidate.peer_messages.get_mut(pairing_id) {
        updated = mark_file_offer_completed(messages, &transfer_id, total_chunks, size);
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
            &transfer_id,
            &sizes,
            true,
            None,
        )
        .await
        {
            warn!(
                error = ?error,
                transfer_id = %transfer_id,
                "receiver-completed file staging could not be fully acknowledged"
            );
        }
        if !in_flight
            && let Err(error) = applets::file_transfer::remove_outbound_spool(
                state.file_dir.as_ref().map(|path| path.as_path()),
                &cache,
                &transfer_id,
            )
            .await
        {
            warn!(
                error = ?error,
                transfer_id = %transfer_id,
                "receiver-completed file staging could not be removed"
            );
        }
    }
    if let Some((entry, _)) = updated {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            pairing_id: Some(pairing_id.to_string()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(json!({ "accepted": true }))
}

fn offer_already_complete(inner: &InnerState, pairing_id: &str, transfer_id: &str) -> bool {
    inner.peer_messages.get(pairing_id).is_some_and(|messages| {
        messages.iter().any(|message| {
            message.message_id == format!("file-offer-{transfer_id}")
                && message.payload.get("complete").and_then(Value::as_bool) == Some(true)
        })
    })
}

/// Apply an authenticated clear request from the active verified peer. The
/// pairing and both local session domains remain intact.
pub(crate) async fn apply_inbound_conversation_clear(
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let _: ConversationClearInput = decode_payload_body(
        payload,
        CONVERSATION_CLEAR_KIND,
        "invalid inbound conversation clear",
    )?;
    clear_active_conversation(state, pairing_id, Some(envelope_id), true).await?;
    Ok(json!({ "accepted": true }))
}

/// Apply an inbound `file_delete`: remove the matching `file_offer` from
/// history, delete the receive-cache copy of the file, persist, and broadcast
/// `message_deleted`. The envelope id is recorded so a captured envelope cannot
/// be replayed; the operation is idempotent if the file is already gone.
pub(crate) async fn apply_inbound_file_delete(
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let input: FileDeleteInput =
        decode_payload_body(payload, FILE_DELETE_KIND, "invalid inbound file delete")?;
    if !applets::chat::valid_reference(
        &input.transfer_id,
        applets::chat::FILE_TRANSFER_ID_MAX_CHARS,
    ) {
        return Err(AppError::bad_request("invalid file delete target"));
    }
    let transfer_id = input.transfer_id.clone();
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        if !inner.allowed_pairing_ids.contains(pairing_id)
            || inner
                .pairing
                .as_ref()
                .is_none_or(|pairing| pairing.pairing_id != pairing_id)
        {
            return Err(AppError::forbidden(
                "active peer changed during file delete",
            ));
        }
        if inner.peer_envelope_seen(envelope_id) {
            return Ok(json!({ "accepted": true }));
        }
    }
    // Delete bytes before recording the envelope or mutating history. If disk
    // removal fails, the peer can retry the same envelope without deduplication
    // incorrectly turning the incomplete deletion into a success.
    let mut receive_guard = state.inbound_file_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    {
        let cache = state.read_inner().receive_cache_context();
        if let Some(file_dir) = state.file_dir.as_ref().map(|path| path.as_path()) {
            applets::file_transfer::remove_receive_cache_transfer(
                Some(file_dir),
                &transfer_id,
                &cache,
            )
            .await
            .map_err(map_file_transfer_error)?;
            applets::file_transfer::remove_outbound_spool(Some(file_dir), &cache, &transfer_id)
                .await
                .map_err(map_file_transfer_error)?;
        }
        receive_guard.remove(&transfer_id);
    }
    let mut candidate = state.read_inner().clone();
    if !candidate.replay_capacity_available()
        || !candidate.record_peer_envelope(envelope_id.to_string())
    {
        return Err(AppError::too_many_requests(
            "peer replay window is saturated; retry after older envelopes expire",
        ));
    }
    candidate.outbound_file_transfers.remove(&transfer_id);
    let mut removed = None;
    if let Some(messages) = candidate.peer_messages.get_mut(pairing_id) {
        messages.retain(|message| {
            let matches = message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
                && message.payload.get("transferId").and_then(Value::as_str)
                    == Some(transfer_id.as_str());
            if matches {
                removed = Some(message.clone());
                false
            } else {
                true
            }
        });
    }
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    candidate.sessions = state.read_inner().sessions.clone();
    *state.write_inner() = candidate;
    drop(receive_guard);
    if let Some(entry) = removed {
        state.broadcast(WsEvent {
            event_type: "message_deleted".to_string(),
            pairing_id: Some(pairing_id.to_string()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(json!({ "accepted": true }))
}

/// Apply an inbound `file_note`: update the `caption` field of the matching
/// `file_offer` payload in history (so the note renders inline under the file
/// bubble for both users), persist, and broadcast the updated message.
/// Idempotent and replay-safe via the recorded envelope id.
pub(crate) async fn apply_inbound_file_note(
    state: &crate::domain::state::AppState,
    pairing_id: &str,
    envelope_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let input: FileNoteInput =
        decode_payload_body(payload, FILE_NOTE_KIND, "invalid inbound file note")?;
    if !applets::chat::valid_reference(
        &input.transfer_id,
        applets::chat::FILE_TRANSFER_ID_MAX_CHARS,
    ) {
        return Err(AppError::bad_request("invalid file note target"));
    }
    let note = input.note.trim().to_string();
    if note.is_empty() || note.chars().count() > applets::chat::FILE_NOTE_MAX_CHARS {
        return Err(AppError::bad_request("file note too long"));
    }
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    {
        let inner = state.read_inner();
        if !retained_verified_pairing(&inner, pairing_id) {
            return Err(AppError::forbidden(
                "peer relationship changed during file note",
            ));
        }
        if inner.peer_envelope_seen(envelope_id) {
            return Ok(json!({ "accepted": true }));
        }
    }
    let mut candidate = state.read_inner().clone();
    if !candidate.replay_capacity_available()
        || !candidate.record_peer_envelope(envelope_id.to_string())
    {
        return Err(AppError::too_many_requests(
            "peer replay window is saturated; retry after older envelopes expire",
        ));
    }
    let mut updated = None;
    if let Some(messages) = candidate.peer_messages.get_mut(pairing_id) {
        for message in messages.iter_mut() {
            let matches = message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
                && message.direction == "received"
                && message.payload.get("transferId").and_then(Value::as_str)
                    == Some(input.transfer_id.as_str());
            if matches {
                message.payload["caption"] = json!(note);
                updated = Some(message.clone());
                break;
            }
        }
    }
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    candidate.sessions = state.read_inner().sessions.clone();
    *state.write_inner() = candidate;
    if let Some(entry) = updated {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            pairing_id: Some(pairing_id.to_string()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(json!({ "accepted": true }))
}
