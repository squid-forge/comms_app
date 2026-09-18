//! Authenticated peer transport over an Iroh QUIC capsule.
//!
//! Seals outbound payloads and authenticates, decrypts, deduplicates, and
//! dispatches inbound chat, file, and media envelopes.

use anyhow::Result;
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration as StdDuration;
use time::OffsetDateTime;
use tracing::{debug, warn};

use crate::applets;
use crate::applets::file_transfer::{
    FileChunkResponse, FileResumeEntry, ReceiveCacheUsage, ValidatedChunkBatch,
};
use crate::domain::state::*;
use crate::domain::storage::{
    is_media_packet_payload, is_transient_payload, map_file_transfer_error, payload_kind,
};
use crate::server::boot::*;
use crate::support::util::*;
use crate::transport::capabilities::{self, CAPABILITY_FILE_RESUME_DIRECTION};
use crate::transport::payload::UNSUPPORTED_KIND_MESSAGE;
use crate::transport::relationship_store::relationship_capabilities;
use crate::transport::settings_protocol::*;

const CAPSULE_SEND_ATTEMPTS: usize = 2;
const MEDIA_SEND_ATTEMPTS: usize = 2;
const FILE_SEND_TIMEOUT: StdDuration = StdDuration::from_secs(120);
const CAPSULE_SEND_TIMEOUT: StdDuration = StdDuration::from_secs(20);
const MEDIA_SEND_TIMEOUT: StdDuration = StdDuration::from_secs(8);

/// Successful result of delivering one authenticated payload to the active
/// peer. Keeping this boundary typed prevents local HTTP handlers from
/// assembling or forwarding ad-hoc JSON objects.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerDeliveryResponse {
    pub(crate) accepted: bool,
    pub(crate) pairing_id: String,
    pub(crate) envelope_id: Option<String>,
    pub(crate) transfer: Option<FileResumeEntry>,
}

pub(crate) async fn send_payload_to_peer(
    state: &AppState,
    payload: Value,
) -> Result<PeerDeliveryResponse, AppError> {
    send_payload_to_peer_for_pairing(state, payload, None).await
}

pub(crate) async fn send_payload_to_expected_peer(
    state: &AppState,
    payload: Value,
    pairing_id: &str,
) -> Result<PeerDeliveryResponse, AppError> {
    send_payload_to_peer_for_pairing(state, payload, Some(pairing_id)).await
}

async fn send_payload_to_peer_for_pairing(
    state: &AppState,
    payload: Value,
    expected_pairing_id: Option<&str>,
) -> Result<PeerDeliveryResponse, AppError> {
    let payload_kind = payload_kind(&payload).to_string();
    let (send_attempts, send_timeout) = if is_media_packet_payload(&payload) {
        (MEDIA_SEND_ATTEMPTS, MEDIA_SEND_TIMEOUT)
    } else if matches!(payload_kind.as_str(), "file_chunk" | "file_chunk_batch") {
        (CAPSULE_SEND_ATTEMPTS, FILE_SEND_TIMEOUT)
    } else {
        (CAPSULE_SEND_ATTEMPTS, CAPSULE_SEND_TIMEOUT)
    };
    let (capsule_addr, pairing_id, secret, from_peer_id, from_display_name) = {
        let inner = state.read_inner();
        let Some(pairing) = inner.pairing.as_ref() else {
            return Err(AppError::bad_request(
                "configure a peer handshake link in Settings first",
            ));
        };
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before sending peer data",
            ));
        }
        if expected_pairing_id.is_some_and(|expected| pairing.pairing_id != expected) {
            return Err(AppError::bad_request(
                "active peer changed during the file transfer",
            ));
        }
        if inner.settings.peer.capsule_addr.is_empty() {
            return Err(AppError::bad_request(
                "configure the peer capsule link in Settings first",
            ));
        }
        (
            inner.settings.peer.capsule_addr.clone(),
            pairing.pairing_id.clone(),
            pairing.secret_owned(),
            inner.client_identity.client_id.clone(),
            inner.client_identity.display_name.clone(),
        )
    };
    let envelope = applets::crypto::encrypt_payload(
        &pairing_id,
        &secret,
        &from_peer_id,
        &from_display_name,
        payload,
    )
    .map_err(AppError::internal)?;

    debug!(
        payload_kind = %payload_kind,
        "sending encrypted peer envelope over capsule"
    );
    let response = send_capsule_with_retry(
        state,
        &capsule_addr,
        &json!({
            "pairingId": pairing_id,
            "envelope": envelope,
        }),
        send_attempts,
        send_timeout,
    )
    .await?;
    if response.get("accepted").and_then(Value::as_bool) != Some(true) {
        let message = response
            .get("error")
            .and_then(Value::as_str)
            .unwrap_or("peer rejected capsule envelope");
        let status = response
            .get("status")
            .and_then(Value::as_u64)
            .unwrap_or(StatusCode::BAD_REQUEST.as_u16().into());
        // A rejection that reveals the peer's protocol support is durable
        // knowledge: align this relationship once instead of failing on the
        // same mismatch again. An advertised set (newer receiver) is
        // authoritative; a plain unsupported-kind rejection from an older
        // receiver only rules out the kind we just tried.
        let learned = capabilities::parse_advertised(response.get("capabilities"));
        let effective = match &learned {
            Some(advertised) => Some(capabilities::negotiate(advertised)),
            None => (message == UNSUPPORTED_KIND_MESSAGE).then(|| {
                let inner = state.read_inner();
                let negotiated = relationship_capabilities(&inner, &pairing_id);
                capabilities::without(negotiated, &payload_kind)
            }),
        };
        if let Some(advertised) = effective {
            crate::transport::relationship_store::record_peer_capabilities(
                state,
                &pairing_id,
                advertised,
            )
            .await;
        }
        if matches!(status, 401 | 403 | 408 | 429) || status >= 500 {
            return Err(AppError::peer_unavailable(format!(
                "peer rejected capsule envelope with status {status}: {message}"
            )));
        }
        return Err(AppError::bad_request(message));
    }
    let transfer = response
        .get("transfer")
        .filter(|value| !value.is_null())
        .cloned()
        .map(serde_json::from_value::<FileResumeEntry>)
        .transpose()
        .map_err(|_| AppError::bad_request("peer returned malformed file progress"))?;
    Ok(PeerDeliveryResponse {
        accepted: true,
        pairing_id,
        envelope_id: envelope
            .get("envelopeId")
            .and_then(Value::as_str)
            .map(str::to_string),
        transfer,
    })
}

pub(crate) async fn send_capsule_with_retry(
    state: &AppState,
    capsule_addr: &str,
    body: &Value,
    max_attempts: usize,
    attempt_timeout: StdDuration,
) -> Result<Value, AppError> {
    let mut last_error = "unknown capsule send failure".to_string();
    for attempt in 1..=max_attempts {
        let started_at = std::time::Instant::now();
        let result =
            tokio::time::timeout(attempt_timeout, state.capsule.send_json(capsule_addr, body))
                .await;
        match result {
            Ok(Ok(response)) => return Ok(response),
            Ok(Err(error)) => last_error = format!("{error:#}"),
            Err(_) => {
                last_error = format!(
                    "capsule send attempt timed out after {} seconds",
                    attempt_timeout.as_secs()
                );
            }
        }
        let will_retry = attempt < max_attempts;
        warn!(
            attempt,
            max_attempts,
            will_retry,
            elapsed_ms = started_at.elapsed().as_millis(),
            timeout_ms = attempt_timeout.as_millis(),
            error = %last_error,
            "capsule send attempt failed"
        );
        if will_retry {
            tokio::time::sleep(StdDuration::from_millis(300 * attempt as u64)).await;
        }
    }
    Err(AppError::peer_unavailable(format!(
        "failed to contact peer capsule after bounded retries: {last_error}"
    )))
}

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
    let secret = {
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
        pairing.secret_owned()
    };

    // Media batches can require substantial JSON and base64 validation. Keeping that
    // work outside the shared state lock prevents them from stalling local API calls.
    let payload = applets::crypto::decrypt_payload(&secret, &input.envelope).map_err(|error| {
        warn!(
            error = %error,
            "peer envelope decrypt failed"
        );
        AppError::bad_request(error)
    })?;
    let (payload, file_batch) = crate::transport::payload::canonical_inbound_payload(&payload)?;
    let kind = payload_kind(&payload);
    let requires_active_runtime = file_batch.is_some()
        || kind == applets::file_transfer::FILE_TRANSFER_CONTROL_KIND
        || kind == applets::file_transfer::FILE_TRANSFER_STATUS_KIND
        || kind == applets::file_transfer::FILE_STATUS_QUERY_KIND
        || kind.starts_with("iroh_media_");
    if requires_active_runtime && state.read_inner().settings.peer.pairing_id != pairing_id {
        return Err(AppError::peer_unavailable(
            "select this contact before receiving live media or file data",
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
        payload: payload.clone(),
    };
    let is_file_chunk_payload = file_batch.is_some();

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
        if let Some(file_batch) = file_batch.as_ref() {
            let transfer_id = &file_batch.chunks()[0].transfer_id;
            if receive_guard
                .as_deref()
                .is_some_and(|usage| usage.is_paused(transfer_id))
            {
                return Err(AppError::bad_request(
                    "file transfer is paused by the receiver",
                ));
            }
            let has_offer = inner
                .peer_messages
                .get(&pairing_id)
                .is_some_and(|messages| {
                    messages.iter().any(|message| {
                        message.direction == "received"
                            && message.payload.get("kind").and_then(Value::as_str)
                                == Some("file_offer")
                            && message.payload.get("transferId").and_then(Value::as_str)
                                == Some(transfer_id.as_str())
                    })
                });
            let has_cache_reservation = receive_guard
                .as_deref()
                .is_some_and(|usage| usage.contains(transfer_id));
            if !has_offer && !has_cache_reservation {
                return Err(AppError::bad_request("file offer is no longer active"));
            }
        }
        if let Some(control) = media_control.as_ref() {
            media_session_before = Some(inner.active_media_session.clone());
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
            push_peer_message_locked(&mut inner, message_entry.clone());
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
        if let Some(previous) = media_session_before {
            inner.active_media_session = previous;
        }
        if !transient_payload && let Some(messages) = inner.peer_messages.get_mut(&pairing_id) {
            messages.retain(|message| message.message_id != envelope_id);
        }
        return Err(AppError::internal(error.to_string()));
    }

    let transfer = if let Some(file_batch) = file_batch.as_ref() {
        let first = file_batch.chunks()[0].clone();
        debug!(
            chunks = file_batch.chunks().len(),
            first_index = first.index,
            total_chunks = first.total_chunks,
            "persisting received file chunk batch"
        );
        let guard = receive_guard
            .as_deref_mut()
            .ok_or_else(|| AppError::internal("file payload missing inbound file guard"))?;
        let persisted = persist_file_chunk_batch_locked(state, file_batch, guard).await?;
        let negotiated = {
            let inner = state.read_inner();
            relationship_capabilities(&inner, &pairing_id).map(<[String]>::to_vec)
        };
        Some(with_wire_direction(
            FileResumeEntry {
                transfer_id: persisted.transfer_id,
                file_name: first.file_name,
                mime_type: first.mime_type,
                caption: first.caption,
                content_sha256: first.content_sha256,
                total_chunks: persisted.total_chunks,
                received_chunks: persisted.received_chunks,
                complete: persisted.complete,
                paused: false,
                path: persisted.path,
                storage_mode: "ephemeralEncrypted".to_string(),
                saved_path: None,
                saved_storage_mode: None,
                direction: None,
            },
            negotiated.as_deref(),
        ))
    } else {
        None
    };

    if let Some(transfer) = transfer.as_ref() {
        let updated_offer = {
            let mut inner = state.write_inner();
            // Record only after the receive-cache write is durable. The inbound
            // file guard remains held, so a concurrent retry cannot pass the
            // dedup recheck until this entry and its acknowledgement are visible.
            if !inner.record_peer_envelope(replay_id.clone()) {
                return Err(AppError::too_many_requests(
                    "peer replay window is saturated; retry after older envelopes expire",
                ));
            }
            inner.record_file_envelope_transfer(&replay_id, transfer.clone());
            mark_inbound_file_offer_progress(&mut inner, &message_entry.pairing_id, transfer)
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

    if message_entry.payload.get("kind").and_then(Value::as_str) == Some("chat")
        && let Some(body) = message_entry.payload.get("body").and_then(Value::as_str)
    {
        debug!(body_bytes = body.len(), "received chat retained in memory");
    }

    // Answer a pairing-scoped status query with the receiver's durable status
    // for that transfer. `None` reports that this pairing has no such inbound
    // transfer; redelivery on the sender remains the fallback.
    let queried_transfer = if let Some(transfer_id) = file_status_query.as_deref() {
        let inner = state.read_inner();
        crate::transport::file_recovery::receiver_transfer_status(
            &inner,
            state.file_dir.as_ref().map(|path| path.as_path()),
            &inner.receive_cache_context(),
            &pairing_id,
            transfer_id,
        )
        .map(|entry| with_wire_direction(entry, relationship_capabilities(&inner, &pairing_id)))
    } else {
        None
    };

    if file_status_query.is_none() {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            direction: None,
            pairing_id: Some(message_entry.pairing_id.clone()),
            settings: None,
            message: Some(message_entry.clone()),
            transfer: None,
        });
        debug!("peer envelope broadcast to local clients");
    }

    Ok(json!({
        "accepted": true,
        "receivedAt": received_at,
        "message": message_entry,
        "transfer": queried_transfer.or(transfer),
    }))
}

/// Mirror receiver-side transfer progress into the durable received file
/// offer, mirroring `mark_outbound_file_offer_completed` on the sender.
///
/// Both peers keep their copy of the offer message aligned with actual
/// transfer state so a reload after the live receive-cache entry was removed
/// (quota eviction, local copy removal) still renders the true status instead
/// of regressing to "Waiting for data…". Returns the updated entry only when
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
    if envelope.get("version").and_then(Value::as_u64) != Some(2) {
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

async fn persist_file_chunk_batch_locked(
    state: &AppState,
    input: &ValidatedChunkBatch,
    usage: &mut ReceiveCacheUsage,
) -> Result<FileChunkResponse, AppError> {
    // The caller holds `inbound_file_lock`, serializing manifest checks, quota
    // reservations, chunk writes, progress accounting, and envelope dedup.
    let file_dir = state.file_dir.as_ref().map(|path| path.as_path());
    let cache = {
        let inner = state.read_inner();
        inner.receive_cache_context()
    };
    applets::file_transfer::persist_chunk_batch(file_dir, input, &cache, usage)
        .await
        .map_err(map_file_transfer_error)
}

#[cfg(test)]
#[path = "peer_tests.rs"]
mod tests;
