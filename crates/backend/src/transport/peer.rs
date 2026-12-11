//! Authenticated peer transport over an Iroh QUIC capsule.
//!
//! Seals outbound payloads and authenticates, decrypts, deduplicates, and
//! dispatches inbound chat, file, and media envelopes.

use anyhow::Result;
use serde_json::{Value, json};
use time::OffsetDateTime;
use tracing::{debug, warn};

use crate::applets;
use crate::applets::file_transfer::FileResumeEntry;
use crate::domain::state::*;
use crate::domain::storage::{is_media_packet_payload, is_transient_payload, payload_kind};
use crate::server::boot::*;
use crate::support::util::*;
use crate::transport::capabilities::{self, CAPABILITY_FILE_RESUME_DIRECTION};
use crate::transport::relationship_store::relationship_capabilities;
use crate::transport::settings_protocol::*;

pub(crate) use super::peer_delivery::{
    PeerDeliveryResponse, send_media_payload_to_pairing, send_payload_to_expected_peer,
    send_payload_to_peer,
};

pub(crate) async fn accept_peer_envelope(
    state: &AppState,
    input: PeerEnvelopeInput,
) -> Result<Value, AppError> {
    let received_at = format_time(OffsetDateTime::now_utc());
    let pairing_id = input.pairing_id.clone();
    if pairing_id.is_empty() || pairing_id.chars().count() > 160 {
        return Err(AppError::bad_request("invalid pairing id"));
    }
    let envelope_id = validate_secure_envelope_metadata(&input.envelope, &pairing_id)?;
    let replay_id = replay_tombstone_id(&pairing_id, &envelope_id);
    debug!("peer envelope received");
    let material = {
        let inner = state.read_inner();
        let peer = inner
            .relationships
            .values()
            .find(|peer| peer.pairing_id == pairing_id)
            .ok_or_else(|| {
                warn!("peer envelope rejected: pairing id not allowed");
                AppError::forbidden("pairing id is not allowed by this instance")
            })?;
        if !peer.verified {
            warn!("peer envelope rejected: relationship is not locally verified");
            return Err(AppError::forbidden(
                "verify the peer identity before receiving peer data",
            ));
        }
        if !inner.allowed_pairing_ids.contains(&pairing_id) {
            warn!("peer envelope rejected: pairing id not allowed");
            return Err(AppError::forbidden(
                "pairing id is not allowed by this instance",
            ));
        }
        let Some(pairing) = inner.pairings.get(&pairing_id) else {
            warn!("peer envelope rejected: pairing material missing");
            return Err(AppError::forbidden("pairing material is not configured"));
        };
        if inner.peer_envelope_seen(&replay_id) {
            return Ok(duplicate_envelope_response(
                &inner,
                &pairing_id,
                &envelope_id,
                &replay_id,
            ));
        }
        pairing.clone()
    };

    // Media batches can require substantial JSON and base64 validation. Keeping that
    // work outside the shared state lock prevents them from stalling local API calls.
    let (payload, file_batch) = {
        let decrypted = material.decrypt_payload(&input.envelope).map_err(|error| {
            warn!(error = %error, "peer envelope decrypt failed");
            AppError::bad_request(error)
        })?;
        if applets::crypto::envelope_version(&input.envelope)
            == applets::crypto::ENVELOPE_VERSION_HYBRID
        {
            // A hybrid envelope proves the peer derived the upgraded key, so
            // outbound envelopes may switch to it as well.
            crate::transport::pq_upgrade::note_peer_hybrid(state, &material).await?;
        }
        crate::transport::payload::canonical_inbound_payload(&decrypted)?
    };
    let kind = payload_kind(&payload);
    if kind == crate::web::status::QUERY {
        return crate::web::status::reply(state, &pairing_id, &payload);
    }
    if kind == crate::transport::pq_upgrade::PQ_OFFER_KIND {
        // The confirm rides the envelope response and the exchange never
        // touches conversation history.
        return crate::transport::pq_upgrade::respond_offer(state, &pairing_id, &payload).await;
    }
    // Any verified inbound traffic is a good moment to finish a pending
    // post-quantum upgrade; `run_upgrade` is throttled and idempotent.
    if crate::transport::pq_upgrade::should_initiate(&state.read_inner(), &pairing_id) {
        let retry_state = state.clone();
        let retry_pairing = pairing_id.clone();
        tokio::spawn(async move {
            crate::transport::pq_upgrade::run_upgrade(&retry_state, &retry_pairing).await;
        });
    }
    if kind == "file_offer"
        && !payload["transferId"]
            .as_str()
            .is_some_and(|id| id.starts_with(applets::file_transfer::CONSENT_TRANSFER_PREFIX))
    {
        return Err(AppError::bad_request(
            "file transfers require both apps to support recipient approval",
        ));
    }
    if kind == crate::transport::file_consent::FILE_CONSENT_QUERY {
        return crate::transport::file_consent::query_status(state, &pairing_id, &payload).await;
    }
    let requires_active_runtime = file_batch.is_some()
        || kind == applets::file_transfer::FILE_TRANSFER_CONTROL_KIND
        || kind == applets::file_transfer::FILE_TRANSFER_STATUS_KIND
        || kind == applets::file_transfer::FILE_STATUS_QUERY_KIND;
    if requires_active_runtime && state.read_inner().settings.peer.pairing_id != pairing_id {
        return Err(AppError::peer_unavailable(
            "select this contact before receiving file data",
        ));
    }
    if let Some(result) = crate::transport::payload::apply_inbound_chat_control(
        state,
        &pairing_id,
        &replay_id,
        &payload,
    )
    .await
    {
        return result;
    }
    debug!(
        payload_kind = %payload_kind(&payload),
        "peer envelope decrypted"
    );
    let file_transfer_control = (payload_kind(&payload)
        == applets::file_transfer::FILE_TRANSFER_CONTROL_KIND)
        .then(|| applets::file_transfer::parse_control_payload(&payload))
        .flatten();
    let media_control = (payload_kind(&payload) == "iroh_media_control")
        .then(|| {
            serde_json::from_value::<applets::iroh_media::MediaControl>(
                payload.get("control").cloned().unwrap_or(Value::Null),
            )
            .ok()
        })
        .flatten();
    let remote_media_packet = match payload_kind(&payload) {
        "iroh_media_packet" => payload.get("packet"),
        "iroh_media_packet_batch" => payload
            .get("packets")
            .and_then(Value::as_array)
            .and_then(|packets| packets.first()),
        _ => None,
    }
    .and_then(|packet| {
        Some((
            packet.get("sessionId")?.as_str()?.to_string(),
            packet.get("mediaEpoch")?.as_u64()?,
        ))
    });
    let transient_payload = is_transient_payload(&payload);
    // A status query is an idempotent read: it is not retained as history and
    // records no replay tombstone, so each retry gets a fresh authoritative
    // answer instead of a cached duplicate acknowledgement.
    let file_status_query = (kind == applets::file_transfer::FILE_STATUS_QUERY_KIND)
        .then(|| {
            payload
                .get("transferId")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .flatten();
    let is_file_chunk_payload = file_batch.is_some();
    let message_entry = PeerMessageEntry {
        message_id: envelope_id.clone(),
        direction: "received".to_string(),
        received_at: received_at.clone(),
        pairing_id: pairing_id.clone(),
        from_peer_id: input.envelope["fromPeerId"]
            .as_str()
            .unwrap_or("peer")
            .to_string(),
        from_display_name: input.envelope["fromDisplayName"]
            .as_str()
            .unwrap_or("Peer")
            .to_string(),
        payload: if is_file_chunk_payload {
            Value::Null
        } else {
            payload.clone()
        },
    };

    // Media packets and idempotent file chunks stay off the whole-state write
    // path. Control transitions are low-frequency and persist their replay
    // tombstone even though they are not retained as conversation messages.
    let persist_replay_tombstone = media_control.is_some();
    // Serialize transient replay-tombstone writes with candidate-snapshot
    // commits too. Otherwise a chunk/media envelope accepted between a
    // snapshot and its commit can have its tombstone overwritten by the older
    // candidate even though the transient payload itself completed.
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    // File-envelope deduplication and receive-cache persistence must share one
    // critical section. Without this guard, two capsule streams can both pass
    // the state recheck before either records the envelope and repeat the disk
    // mutation. Other payloads do not touch the receive cache.
    let mut receive_guard = if is_file_chunk_payload {
        Some(state.inbound_file_lock.lock().await)
    } else {
        None
    };
    let _media_guard = if media_control.is_some() || remote_media_packet.is_some() {
        Some(state.media_control_lock.lock().await)
    } else {
        None
    };
    let mut media_session_before = None;
    let mut outbound_peer_pause = None;
    let mut receive_choice = None;
    let mut evicted = Vec::new();
    let mut history_previously_trimmed = false;
    {
        let mut inner = state.write_inner();
        if !inner.allowed_pairing_ids.contains(&pairing_id)
            || !inner.pairings.contains_key(&pairing_id)
        {
            return Err(AppError::forbidden(
                "peer relationship changed during validation",
            ));
        }
        if inner.peer_envelope_seen(&replay_id) {
            return Ok(duplicate_envelope_response(
                &inner,
                &pairing_id,
                &envelope_id,
                &replay_id,
            ));
        }
        if !inner.replay_capacity_available() {
            return Err(AppError::too_many_requests(
                "peer replay window is saturated; retry after older envelopes expire",
            ));
        }
        if kind == "file_offer"
            && crate::transport::file_consent::is_duplicate_offer(
                state,
                &inner,
                &pairing_id,
                &payload,
            )?
        {
            return Ok(json!({ "accepted": true }));
        }
        if let Some(file_batch) = file_batch.as_ref() {
            receive_choice = Some(crate::transport::file_consent::authorize_incoming_batch(
                state,
                &inner,
                &pairing_id,
                file_batch,
                receive_guard.as_deref(),
            )?);
        }
        if let Some(control) = media_control.as_ref() {
            media_session_before = Some((
                inner.active_media_session.clone(),
                inner.incoming_media_invites.clone(),
            ));
            inner
                .apply_media_control(&pairing_id, control, MediaControlDirection::Remote, None)
                .map_err(AppError::bad_request)?;
        }
        if let Some(control) = file_transfer_control.as_ref()
            && let Some(transfer) = inner.outbound_file_transfers.get_mut(&control.transfer_id)
            && transfer.pairing_id == pairing_id
        {
            transfer.paused_by_peer = control.paused;
            outbound_peer_pause = Some((control.transfer_id.clone(), control.paused));
        }
        if let Some((session_id, media_epoch)) = remote_media_packet.as_ref() {
            inner
                .authorize_remote_media_packet(&pairing_id, session_id, *media_epoch)
                .map_err(AppError::forbidden)?;
        }
        // File chunk envelopes are recorded only after durable persistence. All
        // other envelopes are recorded after authorization so an invalid media
        // transition cannot be retried as a successful duplicate. Status
        // queries record nothing (see `file_status_query` above).
        if !is_file_chunk_payload
            && file_status_query.is_none()
            && !inner.record_peer_envelope(replay_id.clone())
        {
            return Err(AppError::too_many_requests(
                "peer replay window is saturated; retry after older envelopes expire",
            ));
        }
        if !transient_payload {
            history_previously_trimmed = inner.history_trimmed.contains(&pairing_id);
            evicted = push_peer_message_locked(&mut inner, message_entry.clone());
        }
    }
    // Receiver-side pause requests must survive a backend restart, otherwise a
    // restarted sender resumes delivery into a transfer the receiver paused.
    // The spool write is best-effort: the in-memory gate above already blocks
    // delivery for this process, and failing the envelope would wrongly roll
    // the peer's pause action back.
    if let Some((transfer_id, paused)) = outbound_peer_pause {
        let cache = state.read_inner().receive_cache_context();
        let _spool_guard = state.outbound_file_lock.lock().await;
        if let Err(error) = applets::file_transfer::mark_outbound_peer_paused(
            state.file_dir.as_ref().map(|path| path.as_path()),
            &cache,
            &transfer_id,
            paused,
        )
        .await
        {
            warn!(
                error = ?error,
                transfer_id = %transfer_id,
                "failed to persist peer file pause state in the outbound spool"
            );
        }
    }
    if (!transient_payload || persist_replay_tombstone)
        && let Err(error) = state.persist().await
    {
        let mut inner = state.write_inner();
        inner.forget_peer_envelope(&replay_id);
        if let Some((previous_session, previous_invites)) = media_session_before {
            inner.active_media_session = previous_session;
            inner.incoming_media_invites = previous_invites;
        }
        if !transient_payload && let Some(messages) = inner.peer_messages.get_mut(&pairing_id) {
            messages.retain(|message| message.message_id != envelope_id);
            messages.splice(..0, evicted);
            if !history_previously_trimmed {
                inner.history_trimmed.remove(&pairing_id);
            }
        }
        return Err(AppError::internal(error.to_string()));
    }

    let transfer = if let Some((batch, choice)) = file_batch.as_ref().zip(receive_choice) {
        let guard = receive_guard
            .as_deref_mut()
            .ok_or_else(|| AppError::internal("file payload missing inbound file guard"))?;
        let progress =
            crate::transport::file_consent::receive_approved_batch(state, batch, guard, choice)
                .await?;
        let inner = state.read_inner();
        Some(with_wire_direction(
            progress,
            relationship_capabilities(&inner, &pairing_id),
        ))
    } else {
        None
    };

    if let Some(transfer) = transfer.as_ref() {
        let updated_offer = {
            let mut inner = state.write_inner();
            // Record after the selected store accepts the batch. The inbound
            // file guard keeps retries from racing the acknowledgement.
            if !inner.record_peer_envelope(replay_id.clone()) {
                return Err(AppError::too_many_requests(
                    "peer replay window is saturated; retry after older envelopes expire",
                ));
            }
            inner.record_file_envelope_transfer(&replay_id, transfer.clone());
            if transfer.storage_mode == applets::file_transfer::SESSION_MEMORY_MODE {
                None
            } else {
                mark_inbound_file_offer_progress(&mut inner, &message_entry.pairing_id, transfer)
            }
        };
        if let Err(error) = state.persist().await {
            state.write_inner().forget_peer_envelope(&replay_id);
            return Err(AppError::internal(error.to_string()));
        }
        state.broadcast(WsEvent {
            event_type: "file_transfer".to_string(),
            direction: Some("incoming"),
            pairing_id: Some(message_entry.pairing_id.clone()),
            settings: None,
            message: None,
            transfer: Some(transfer.clone()),
        });
        if let Some(message) = updated_offer {
            state.broadcast(WsEvent {
                event_type: "peer_message".to_string(),
                direction: None,
                pairing_id: Some(message.pairing_id.clone()),
                settings: None,
                message: Some(message),
                transfer: None,
            });
        }
        // Push completion to the sender off the acknowledgement path. The
        // sender's own delivery loop normally records completion from its
        // capsule response; this report heals the window where that response
        // is lost and no loop is left to retry. Best-effort: a rejected or
        // lost push leaves the pull path (redelivery against the still
        // unacknowledged spool) as the fallback.
        if transfer.complete {
            let push_state = state.clone();
            let push_payload = applets::file_transfer::status_payload(
                &applets::file_transfer::FileTransferStatus {
                    transfer_id: transfer.transfer_id.clone(),
                    content_sha256: transfer.content_sha256.clone(),
                    total_chunks: transfer.total_chunks,
                    received_chunks: transfer.received_chunks,
                    complete: transfer.complete,
                },
            );
            let push_pairing_id = pairing_id.clone();
            tokio::spawn(async move {
                if let Err(error) =
                    send_payload_to_expected_peer(&push_state, push_payload, &push_pairing_id).await
                {
                    debug!(
                        error = ?error,
                        "receiver completion report could not be pushed to the sender"
                    );
                }
            });
        }
    }

    let queried_transfer = file_status_query
        .as_deref()
        .and_then(|id| queried_receive_progress(state, &pairing_id, id));

    let mut response = json!({
        "accepted": true,
        "receivedAt": received_at,
        "transfer": queried_transfer.or(transfer),
    });
    // Media senders consume only the acknowledgement. Echoing the packet
    // retains and serializes an extra copy of the encoded frame.
    if !is_file_chunk_payload && !is_media_packet_payload(&message_entry.payload) {
        response["message"] = json!(&message_entry);
    }
    if file_status_query.is_none() && !is_file_chunk_payload {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            direction: None,
            pairing_id: Some(message_entry.pairing_id.clone()),
            settings: None,
            message: Some(message_entry),
            transfer: None,
        });
        debug!("peer envelope broadcast to local clients");
    }

    Ok(response)
}

fn queried_receive_progress(
    state: &AppState,
    pairing_id: &str,
    transfer_id: &str,
) -> Option<FileResumeEntry> {
    let inner = state.read_inner();
    let cache = inner.receive_cache_context();
    let memory_status = state.memory_receives.lock().ok().and_then(|memory| {
        memory
            .entries(&cache)
            .find(|entry| entry.transfer_id == transfer_id)
            .cloned()
    });
    memory_status
        .or_else(|| {
            crate::transport::file_recovery::receiver_transfer_status(
                &inner,
                state.file_dir.as_ref().map(|path| path.as_path()),
                &cache,
                pairing_id,
                transfer_id,
            )
        })
        .map(|entry| with_wire_direction(entry, relationship_capabilities(&inner, pairing_id)))
}

/// Mirror receiver-side transfer progress into the durable received file
/// offer, mirroring `mark_outbound_file_offer_completed` on the sender.
///
/// Both peers keep their copy of the offer message aligned with actual
/// transfer state so a reload after the live receive-cache entry was removed
/// (quota eviction, local copy removal) still renders the true status instead
/// of regressing to "Waiting for dataâ€¦". Returns the updated entry only when
/// the recorded progress actually changed.
fn mark_inbound_file_offer_progress(
    inner: &mut InnerState,
    pairing_id: &str,
    transfer: &FileResumeEntry,
) -> Option<PeerMessageEntry> {
    let messages = inner.peer_messages.get_mut(pairing_id)?;
    let message = messages.iter_mut().find(|message| {
        message.direction == "received"
            && message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
            && message.payload.get("transferId").and_then(Value::as_str)
                == Some(transfer.transfer_id.as_str())
    })?;
    let received = message
        .payload
        .get("receivedChunks")
        .and_then(Value::as_u64)
        .unwrap_or_default();
    let complete = message
        .payload
        .get("complete")
        .and_then(Value::as_bool)
        .unwrap_or_default();
    if received == transfer.received_chunks as u64 && complete == transfer.complete {
        return None;
    }
    message.payload["receivedChunks"] = json!(transfer.received_chunks);
    message.payload["complete"] = json!(transfer.complete);
    if transfer.complete && !complete {
        message.payload["completedAt"] = json!(format_time(OffsetDateTime::now_utc()));
    }
    Some(message.clone())
}

fn validate_secure_envelope_metadata(
    envelope: &Value,
    pairing_id: &str,
) -> Result<String, AppError> {
    let version = envelope.get("version").and_then(Value::as_u64);
    if !matches!(
        version,
        Some(
            applets::crypto::ENVELOPE_VERSION_CLASSICAL | applets::crypto::ENVELOPE_VERSION_HYBRID
        )
    ) {
        return Err(AppError::bad_request("unsupported secure envelope version"));
    }
    if envelope.get("kind").and_then(Value::as_str) != Some("secure") {
        return Err(AppError::bad_request("only secure envelopes are accepted"));
    }
    if envelope.get("pairingId").and_then(Value::as_str) != Some(pairing_id) {
        return Err(AppError::bad_request(
            "secure envelope pairing id does not match its capsule",
        ));
    }
    let envelope_id = required_envelope_text(envelope, "envelopeId", 160)?;
    if !applets::chat::valid_reference(envelope_id, 160) {
        return Err(AppError::bad_request("invalid envelopeId"));
    }
    required_envelope_text(envelope, "fromPeerId", 160)?;
    required_envelope_text(envelope, "fromDisplayName", 80)?;
    required_envelope_text(envelope, "sentAt", 64)?;
    Ok(envelope_id.to_string())
}

fn required_envelope_text<'a>(
    envelope: &'a Value,
    field: &str,
    max_chars: usize,
) -> Result<&'a str, AppError> {
    let value = envelope
        .get(field)
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::bad_request(format!("missing {field}")))?;
    if value.trim().is_empty() || value.chars().count() > max_chars {
        return Err(AppError::bad_request(format!("invalid {field}")));
    }
    Ok(value)
}

fn duplicate_envelope_response(
    inner: &InnerState,
    pairing_id: &str,
    envelope_id: &str,
    replay_id: &str,
) -> Value {
    let transfer = inner
        .seen_file_envelope_transfers
        .get(replay_id)
        .map(|entry| {
            with_wire_direction(entry.clone(), relationship_capabilities(inner, pairing_id))
        });
    json!({
        "accepted": true,
        "duplicate": true,
        "pairingId": pairing_id,
        "envelopeId": envelope_id,
        "transfer": transfer,
    })
}

/// Stamp a receiver-side resume entry with its direction before it is
/// serialized to the peer, but only for peers that negotiated
/// `fileResumeDirection`; older parsers reject unknown fields.
fn with_wire_direction(
    mut entry: FileResumeEntry,
    negotiated: Option<&[String]>,
) -> FileResumeEntry {
    entry.direction = capabilities::allows(negotiated, CAPABILITY_FILE_RESUME_DIRECTION)
        .then(|| "incoming".to_string());
    entry
}

#[cfg(test)]
#[path = "peer_tests.rs"]
mod tests;
