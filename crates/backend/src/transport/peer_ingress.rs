use axum::http::StatusCode;
use iroh::EndpointId;
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};
use tokio::sync::Semaphore;
use tokio::task::{JoinHandle, JoinSet};
use tracing::{debug, warn};

use crate::domain::state::{AppState, PeerEnvelopeInput};
use crate::domain::work_budget::Work;
use crate::transport::capsule;
use crate::transport::connection_policy::ConnectionPolicy;
use crate::transport::media_channel;
use crate::transport::peer::accept_peer_envelope;

const MAX_CONCURRENT_CAPSULE_CONNECTIONS: usize = 16;
const CAPSULE_ACCEPT_TIMEOUT: Duration = Duration::from_secs(20);
const CAPSULE_STREAM_TIMEOUT: Duration = Duration::from_secs(20);
pub(super) const PEER_BYTE_QUOTA_ERROR: &str = "authenticated peer exceeded its ingress byte quota";

#[derive(Clone)]
pub(super) struct CapsuleAdmission {
    pub(super) ingress_id: String,
    pub(super) verified: bool,
}

/// Admit one authenticated QUIC endpoint before any of its streams are read.
pub(super) fn peer_admission(state: &AppState, remote_id: &EndpointId) -> Option<CapsuleAdmission> {
    let (configured, verified) = {
        let inner = state.read_inner();
        let mut configured = false;
        let mut verified = false;
        for peer in inner.relationships.values().filter(|peer| {
            ConnectionPolicy::default().allows_capsule_remote(&peer.capsule_addr, remote_id)
        }) {
            configured = true;
            verified |= peer.verified;
        }
        (configured, verified)
    };
    if !configured {
        warn!("rejected capsule connection from an unconfigured endpoint identity");
        return None;
    }
    // Rate-limit the authenticated QUIC endpoint rather than whichever
    // relationship happens to appear first in a HashMap. This remains stable
    // for migrated profiles that accidentally contain duplicate endpoint
    // entries and preserves independent budgets for concurrent contacts.
    let admission = CapsuleAdmission {
        ingress_id: remote_id.to_string(),
        verified,
    };
    if !state.allow_peer_ingress_request(&admission.ingress_id) {
        warn!("dropping capsule connection after the authenticated peer exceeded its ingress rate");
        return None;
    }
    if !admission.verified {
        warn!("rejecting peer data because this device has not verified the pairing");
    }
    Some(admission)
}

pub(crate) fn start_capsule_accept_loop(state: AppState) -> JoinHandle<()> {
    tokio::spawn(capsule_accept_loop(state))
}

async fn capsule_accept_loop(state: AppState) {
    let endpoint = state.capsule.endpoint();
    let connection_limit = Arc::new(Semaphore::new(MAX_CONCURRENT_CAPSULE_CONNECTIONS));
    let mut connections = JoinSet::new();
    while let Some(connecting) = endpoint.accept().await {
        if state.session_is_ending() {
            break;
        }
        while connections.try_join_next().is_some() {}
        let Ok(permit) = connection_limit.clone().try_acquire_owned() else {
            warn!(
                limit = MAX_CONCURRENT_CAPSULE_CONNECTIONS,
                "dropping capsule connection while the inbound limit is full"
            );
            continue;
        };
        let state = state.clone();
        connections.spawn(async move {
            let _permit = permit;
            match tokio::time::timeout(CAPSULE_ACCEPT_TIMEOUT, connecting).await {
                Ok(Ok(connection)) => {
                    let alpn = connection.alpn();
                    if alpn == media_channel::MEDIA_ALPN {
                        media_channel::handle_media_connection(state, connection).await;
                    } else if alpn == capsule::ALPN {
                        handle_capsule_connection(state, connection).await;
                    } else {
                        debug!(
                            alpn = ?String::from_utf8_lossy(alpn),
                            "ignored connection with an unknown ALPN"
                        );
                    }
                }
                Ok(Err(error)) => {
                    let message = error.to_string();
                    if is_expected_capsule_accept_error(&message) {
                        debug!(error = %error, "ignored failed incoming capsule handshake");
                    } else {
                        warn!(error = %error, "failed to accept capsule connection");
                    }
                }
                Err(_) => warn!("timed out accepting capsule connection"),
            }
        });
    }
    connections.shutdown().await;
}

fn is_expected_capsule_accept_error(message: &str) -> bool {
    message == "closed" || message == "timed out" || message.contains("authentication failed")
}

async fn handle_capsule_connection(state: AppState, connection: iroh::endpoint::Connection) {
    let Some(admission) = peer_admission(&state, &connection.remote_id()) else {
        return;
    };
    let (send, recv) =
        match tokio::time::timeout(CAPSULE_STREAM_TIMEOUT, connection.accept_bi()).await {
            Ok(Ok(streams)) => streams,
            Ok(Err(error)) => {
                warn!(error = %error, "capsule connection closed before request stream");
                return;
            }
            Err(_) => {
                warn!("timed out waiting for capsule request stream");
                return;
            }
        };
    handle_envelope_exchange(&state, &admission, send, recv).await;
}

/// Run one request/acknowledgement exchange on a peer stream. Both the
/// capsule path and the dedicated media channel share this handler so
/// admission, quotas, dispatch, and responses stay identical.
pub(super) async fn handle_envelope_exchange(
    state: &AppState,
    admission: &CapsuleAdmission,
    mut send: iroh::endpoint::SendStream,
    mut recv: iroh::endpoint::RecvStream,
) {
    if !admission.verified {
        write_response(
            &mut send,
            &json!({
                "accepted": false,
                "status": StatusCode::FORBIDDEN.as_u16(),
                "error": "peer identity is not verified on the receiving device",
            }),
        )
        .await;
        return;
    }
    let Some(_budget) = state.work_budget.try_admit(Work::PeerEnvelope) else {
        write_response(
            &mut send,
            &json!({
                "accepted": false,
                "status": StatusCode::TOO_MANY_REQUESTS.as_u16(),
                "error": "peer is busy processing other requests",
            }),
        )
        .await;
        return;
    };
    let response = match tokio::time::timeout(
        CAPSULE_STREAM_TIMEOUT,
        recv.read_to_end(capsule::MAX_CAPSULE_JSON_BYTES),
    )
    .await
    {
        Ok(Ok(bytes)) if !state.allow_peer_ingress_bytes(&admission.ingress_id, bytes.len()) => {
            json!({
                "accepted": false,
                "status": StatusCode::TOO_MANY_REQUESTS.as_u16(),
                "error": PEER_BYTE_QUOTA_ERROR,
            })
        }
        Ok(Ok(bytes)) => parse_and_accept_request(state, &bytes).await,
        Ok(Err(error)) => {
            debug!(error = %error, "failed to read malformed capsule request");
            json!({
                "accepted": false,
                "status": StatusCode::BAD_REQUEST.as_u16(),
                "error": "invalid capsule request",
            })
        }
        Err(_) => json!({
            "accepted": false,
            "status": StatusCode::REQUEST_TIMEOUT.as_u16(),
            "error": "timed out reading capsule request",
        }),
    };
    write_response(&mut send, &response).await;
}

async fn parse_and_accept_request(state: &AppState, bytes: &[u8]) -> Value {
    match serde_json::from_slice::<PeerEnvelopeInput>(bytes) {
        Ok(input) => match accept_peer_envelope(state, input).await {
            Ok(value) => value,
            Err(error) => {
                let mut response = json!({
                    "accepted": false,
                    "status": error.status.as_u16(),
                    "error": error.response_message(),
                });
                // A kind this build does not know means the sender is newer.
                // Answer with this build's capabilities so the sender can
                // align once instead of failing per payload kind.
                if error.message == crate::transport::payload::UNSUPPORTED_KIND_MESSAGE {
                    response["capabilities"] =
                        json!(crate::transport::capabilities::supported_set());
                }
                response
            }
        },
        Err(error) => {
            debug!(error = %error, "failed to decode malformed capsule request");
            json!({
                "accepted": false,
                "status": StatusCode::BAD_REQUEST.as_u16(),
                "error": "invalid capsule request",
            })
        }
    }
}

pub(super) async fn write_response(send: &mut iroh::endpoint::SendStream, response: &Value) {
    let bytes = match serde_json::to_vec(response) {
        Ok(bytes) => bytes,
        Err(error) => {
            warn!(error = %error, "failed to serialize capsule response");
            return;
        }
    };
    match tokio::time::timeout(CAPSULE_STREAM_TIMEOUT, send.write_all(&bytes)).await {
        Ok(Ok(())) => {}
        Ok(Err(error)) => warn!(error = %error, "failed to write capsule response"),
        Err(_) => warn!("timed out writing capsule response"),
    }
    if let Err(error) = send.finish() {
        warn!(error = %error, "failed to finish capsule response");
    }
    match tokio::time::timeout(Duration::from_secs(5), send.stopped()).await {
        Ok(Ok(None)) => {}
        Ok(Ok(Some(code))) => warn!(code = %code, "peer stopped capsule response stream"),
        // The requester is allowed to close as soon as it has decoded the
        // response. That races this optional delivery acknowledgement and is
        // not a failed capsule when write_all + finish already succeeded.
        Ok(Err(error)) => debug!(error = %error, "capsule response receipt unavailable after send"),
        Err(_) => warn!("timed out waiting for peer to receive capsule response"),
    }
}
