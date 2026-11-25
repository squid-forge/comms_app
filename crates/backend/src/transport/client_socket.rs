//! Authenticated local-client WebSocket and session-token plumbing.
//!
//! Split from the peer-envelope transport so capsule sealing and the local
//! browser socket lifecycle stay independently owned.

use axum::{
    Extension,
    extract::{
        State,
        ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use std::{sync::Arc, time::Duration as StdDuration};
use tokio::sync::broadcast::{Receiver, error::RecvError};
use tracing::{debug, warn};

use crate::domain::state::{
    AppState, Role, SessionLifecycle, SessionRecord, WsConnectionLease, WsEvent,
};
use crate::server::boot::AppError;
use crate::support::util::random_id;

pub(crate) async fn client_ws(
    ws: WebSocketUpgrade,
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let Some(ticket) = request_ws_ticket(&headers) else {
        warn!("client WebSocket rejected: missing one-use ticket");
        return StatusCode::UNAUTHORIZED.into_response();
    };
    if !state.consume_ws_ticket(ticket, &session) {
        warn!("client WebSocket rejected: invalid or consumed ticket");
        return StatusCode::UNAUTHORIZED.into_response();
    }
    let Some(connection_lease) = state.acquire_ws_connection(&session) else {
        warn!(session_id = %session.session_id, "client WebSocket rejected: session socket limit reached");
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    };

    debug!("client WebSocket accepted");
    let session_id = session.session_id;
    let auth_epoch = session.auth_epoch;
    ws.max_message_size(64 * 1024)
        .max_frame_size(64 * 1024)
        .protocols(["secure-comms-v1"])
        .on_upgrade(move |socket| {
            websocket_loop(socket, state, session_id, auth_epoch, connection_lease)
        })
        .into_response()
}

pub(crate) fn request_ws_ticket(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::SEC_WEBSOCKET_PROTOCOL)
        .and_then(|value| value.to_str().ok())
        .into_iter()
        .flat_map(|value| value.split(','))
        .map(str::trim)
        .find(|value| value.starts_with("scws_") && value.len() <= 256)
}

pub(crate) async fn websocket_loop(
    socket: WebSocket,
    state: AppState,
    session_id: String,
    auth_epoch: u64,
    _connection_lease: WsConnectionLease,
) {
    websocket_loop_with_interval(
        socket,
        state,
        session_id,
        auth_epoch,
        _connection_lease,
        StdDuration::from_secs(30),
    )
    .await;
}

const SESSION_ENDED_CLOSE_CODE: u16 = 4001;

async fn websocket_loop_with_interval(
    socket: WebSocket,
    state: AppState,
    session_id: String,
    auth_epoch: u64,
    _connection_lease: WsConnectionLease,
    heartbeat_interval: StdDuration,
) {
    let socket_id = random_id("ws");
    debug!(socket_id = %socket_id, "client WebSocket opened");
    let (mut sender, mut receiver) = socket.split();
    let mut events = state.events.subscribe();
    let mut media = state.media_events.subscribe();
    let mut session_ending = state.session_ending.subscribe();

    let mut heartbeat = tokio::time::interval(heartbeat_interval);
    heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut pending_ping: Option<Vec<u8>> = None;

    loop {
        let outgoing = tokio::select! {
            _ = async {
                let _ = session_ending.wait_for(|phase| *phase != SessionLifecycle::Running).await;
            } => break,
            _ = heartbeat.tick() => {
                // An unanswered challenge must close the socket before its
                // idle session can be extended again by a server-side timer.
                if pending_ping.is_some() {
                    debug!(socket_id = %socket_id, "client WebSocket heartbeat expired");
                    break;
                }
                if !state.refresh_ws_session(&session_id, auth_epoch).await {
                    debug!(socket_id = %socket_id, "client WebSocket session expired or revoked");
                    break;
                }
                let challenge = random_id("ping").into_bytes();
                pending_ping = Some(challenge.clone());
                Message::Ping(challenge.into())
            }
            received = next_client_event(&mut events, &mut media) => {
                if !state.write_inner().refresh_session_by_id(&session_id, auth_epoch) {
                    break;
                }
                let Some(event) = received else { break };
                let Ok(text) = serialize_client_event(&state, &event) else {
                    warn!(socket_id = %socket_id, "failed to serialize WebSocket event");
                    continue;
                };
                Message::Text(text.into())
            }
            received = receiver.next() => {
                match received {
                    Some(Ok(Message::Pong(payload))) => {
                        if pending_ping.as_deref() == Some(payload.as_ref()) {
                            pending_ping = None;
                        }
                        continue;
                    }
                    Some(Ok(Message::Ping(_))) => {
                        // Axum queues the protocol Pong on receipt. Flush it
                        // now even when there are no application events.
                        if !matches!(
                            tokio::time::timeout(StdDuration::from_secs(5), sender.flush()).await,
                            Ok(Ok(()))
                        ) {
                            break;
                        }
                        continue;
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => {
                        debug!(socket_id = %socket_id, "client WebSocket receive failed");
                        break;
                    }
                    _ => continue,
                }
            }
        };
        if !matches!(
            tokio::time::timeout(StdDuration::from_secs(5), sender.send(outgoing)).await,
            Ok(Ok(()))
        ) {
            debug!(socket_id = %socket_id, "client WebSocket send failed or timed out");
            break;
        }
    }

    let lifecycle = *session_ending.borrow();
    if lifecycle != SessionLifecycle::Running {
        let frame = (lifecycle == SessionLifecycle::EndedByUser).then(|| CloseFrame {
            code: SESSION_ENDED_CLOSE_CODE,
            reason: "Session ended".into(),
        });
        let _ = tokio::time::timeout(
            StdDuration::from_secs(1),
            sender.send(Message::Close(frame)),
        )
        .await;
    }

    debug!(socket_id = %socket_id, "client WebSocket closed");
}

async fn next_client_event(
    events: &mut Receiver<Arc<WsEvent>>,
    media: &mut Receiver<Arc<WsEvent>>,
) -> Option<Arc<WsEvent>> {
    loop {
        let (received, is_media) = tokio::select! {
            biased;
            event = events.recv() => (event, false),
            event = media.recv() => (event, true),
        };
        match received {
            Ok(event) => return Some(event),
            Err(RecvError::Lagged(_)) if is_media => continue,
            Err(RecvError::Lagged(_)) => {
                return Some(Arc::new(WsEvent {
                    event_type: "resync_required".to_string(),
                    direction: None,
                    pairing_id: None,
                    settings: None,
                    message: None,
                    transfer: None,
                }));
            }
            Err(RecvError::Closed) => return None,
        }
    }
}

fn serialize_client_event(state: &AppState, event: &WsEvent) -> serde_json::Result<String> {
    #[derive(Serialize)]
    struct Event<'a> {
        #[serde(flatten)]
        event: &'a WsEvent,
        #[serde(skip_serializing_if = "Option::is_none")]
        history: Option<crate::domain::history_window::HistoryWindow>,
    }

    let history = event
        .message
        .as_ref()
        .filter(|entry| {
            event.event_type == "message_deleted"
                || (event.event_type == "peer_message"
                    && crate::domain::storage::is_conversation_message(entry))
        })
        .map(|entry| {
            crate::domain::history_window::window(
                &state.read_inner(),
                &entry.pairing_id,
                state.checkpoint_directory().is_some(),
            )
        });
    serde_json::to_string(&Event { event, history })
}

pub(crate) fn request_session_tokens(headers: &HeaderMap) -> Vec<String> {
    headers
        .get(header::COOKIE)
        .and_then(|value| value.to_str().ok())
        .into_iter()
        .flat_map(|cookies| cookies.split(';'))
        .filter_map(|pair| {
            let (name, value) = pair.trim().split_once('=')?;
            (name == "sc_session" || name.starts_with("sc_session_")).then(|| value.to_string())
        })
        .collect()
}

pub(crate) fn require_session_token(
    state: &AppState,
    token: &str,
    request_proof: &str,
    roles: &[Role],
) -> Result<SessionRecord, AppError> {
    let session = state
        .authenticate_session(token, Some(request_proof))
        .ok_or_else(|| AppError::unauthorized("unauthorized"))?;
    if !roles.contains(&session.role) {
        return Err(AppError::unauthorized("unauthorized"));
    }
    Ok(session)
}

#[cfg(test)]
#[path = "client_socket_tests.rs"]
mod tests;
