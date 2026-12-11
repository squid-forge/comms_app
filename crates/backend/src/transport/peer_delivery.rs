use super::capabilities;
use super::payload::UNSUPPORTED_KIND_MESSAGE;
use super::peer_ingress::PEER_BYTE_QUOTA_ERROR;
use super::relationship_store::relationship_capabilities;
use crate::applets::file_transfer::FileResumeEntry;
use crate::domain::state::AppState;
use crate::domain::storage::{is_media_packet_payload, payload_kind};
use crate::server::boot::AppError;
use crate::transport::media_channel::FramePriority;
use anyhow::Result;
use axum::http::StatusCode;
use serde::Serialize;
use serde_json::{Value, json};
use std::time::Duration as StdDuration;
use tracing::{debug, warn};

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
    #[serde(skip)]
    pub(crate) file_consent: Option<crate::transport::file_consent::FileConsentStatus>,
    /// Post-quantum confirm returned with a `pq_offer` envelope, if any.
    #[serde(skip)]
    pub(crate) pq_confirm: Option<Value>,
}

pub(crate) async fn send_payload_to_peer(
    state: &AppState,
    payload: Value,
) -> Result<PeerDeliveryResponse, AppError> {
    send_payload_to_peer_for_pairing(state, payload, None, false).await
}

pub(crate) async fn send_payload_to_expected_peer(
    state: &AppState,
    payload: Value,
    pairing_id: &str,
) -> Result<PeerDeliveryResponse, AppError> {
    send_payload_to_peer_for_pairing(state, payload, Some(pairing_id), false).await
}

pub(crate) async fn send_media_payload_to_pairing(
    state: &AppState,
    payload: Value,
    pairing_id: &str,
) -> Result<PeerDeliveryResponse, AppError> {
    send_payload_to_peer_for_pairing(state, payload, Some(pairing_id), true).await
}

async fn send_payload_to_peer_for_pairing(
    state: &AppState,
    payload: Value,
    expected_pairing_id: Option<&str>,
    allow_retained_pairing: bool,
) -> Result<PeerDeliveryResponse, AppError> {
    let payload_kind = payload_kind(&payload).to_string();
    let is_file_batch = matches!(payload_kind.as_str(), "file_chunk" | "file_chunk_batch");
    // Live media rides the dedicated Iroh media channel first and falls back
    // to the normal capsule path; its batches carry a viewing-oriented rank.
    let media_priority =
        is_media_packet_payload(&payload).then(|| FramePriority::of_media_payload(&payload));
    let (send_attempts, send_timeout) = if media_priority.is_some() {
        (MEDIA_SEND_ATTEMPTS, MEDIA_SEND_TIMEOUT)
    } else if is_file_batch {
        (CAPSULE_SEND_ATTEMPTS, FILE_SEND_TIMEOUT)
    } else {
        (CAPSULE_SEND_ATTEMPTS, CAPSULE_SEND_TIMEOUT)
    };
    let (capsule_addr, pairing_id, material, from_peer_id, from_display_name) = {
        let inner = state.read_inner();
        let (peer, pairing) = if let Some(id) = expected_pairing_id
            .filter(|id| allow_retained_pairing && *id != inner.settings.peer.pairing_id)
        {
            (
                inner
                    .relationships
                    .values()
                    .find(|peer| peer.pairing_id == id),
                inner.pairings.get(id),
            )
        } else {
            (Some(&inner.settings.peer), inner.pairing.as_ref())
        };
        let (Some(peer), Some(pairing)) = (peer, pairing) else {
            return Err(AppError::bad_request(
                "configure a peer handshake link in Settings first",
            ));
        };
        if !peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before sending peer data",
            ));
        }
        if expected_pairing_id.is_some_and(|expected| pairing.pairing_id != expected) {
            return Err(AppError::bad_request(
                "active peer changed during the operation",
            ));
        }
        if peer.capsule_addr.is_empty() {
            return Err(AppError::bad_request(
                "configure the peer capsule link in Settings first",
            ));
        }
        (
            peer.capsule_addr.clone(),
            pairing.pairing_id.clone(),
            pairing.clone(),
            inner.client_identity.client_id.clone(),
            inner.client_identity.display_name.clone(),
        )
    };
    let envelope = material
        .encrypt_payload(&from_peer_id, &from_display_name, payload)
        .map_err(AppError::internal)?;

    debug!(
        payload_kind = %payload_kind,
        "sending encrypted peer envelope over capsule"
    );
    let request = json!({
        "pairingId": pairing_id,
        "envelope": envelope,
    });
    let mut response = send_capsule_with_retry(
        state,
        &capsule_addr,
        &request,
        send_attempts,
        send_timeout,
        media_priority,
    )
    .await?;
    if is_file_batch
        && response["status"].as_u64() == Some(u64::from(StatusCode::TOO_MANY_REQUESTS.as_u16()))
        && response["error"].as_str() == Some(PEER_BYTE_QUOTA_ERROR)
    {
        // Retry this same envelope once after the verified receiver's
        // byte budget has time to recover.
        tokio::time::sleep(StdDuration::from_secs(1)).await;
        response = send_capsule_with_retry(
            state,
            &capsule_addr,
            &request,
            1,
            CAPSULE_SEND_TIMEOUT,
            media_priority,
        )
        .await?;
    }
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
        file_consent: response
            .get("fileConsent")
            .and_then(|status| serde_json::from_value(status.clone()).ok()),
        pq_confirm: response.get("pqConfirm").filter(|v| !v.is_null()).cloned(),
    })
}

async fn send_capsule_with_retry(
    state: &AppState,
    capsule_addr: &str,
    body: &Value,
    max_attempts: usize,
    attempt_timeout: StdDuration,
    media_priority: Option<FramePriority>,
) -> Result<Value, AppError> {
    let mut last_error = "unknown capsule send failure".to_string();
    for attempt in 1..=max_attempts {
        let started_at = std::time::Instant::now();
        let result = tokio::time::timeout(
            attempt_timeout,
            send_peer_request(state, capsule_addr, body, media_priority),
        )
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

/// Send one envelope over the dedicated Iroh media channel when the payload is
/// live media, falling back to the normal capsule request/response path for
/// everything else and whenever the media channel fails or is cooling down.
async fn send_peer_request(
    state: &AppState,
    capsule_addr: &str,
    body: &Value,
    media_priority: Option<FramePriority>,
) -> Result<Value> {
    if let Some(priority) = media_priority {
        match state
            .capsule
            .send_media_json(capsule_addr, body, priority)
            .await
        {
            Ok(response) => return Ok(response),
            Err(error) => {
                debug!(
                    error = %error,
                    "media channel unavailable; falling back to the normal capsule path"
                );
            }
        }
    }
    state.capsule.send_json(capsule_addr, body).await
}
