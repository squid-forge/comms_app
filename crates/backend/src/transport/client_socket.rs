//! Authenticated local-client WebSocket and session-token plumbing.
//!
//! Split from the peer-envelope transport so capsule sealing and the local
//! browser socket lifecycle stay independently owned.

use axum::{
    Extension,
    extract::{
        State,
        ws::{Message, WebSocket, WebSocketUpgrade},
    },
    http::{HeaderMap, StatusCode, header},
    response::IntoResponse,
};
use futures_util::{SinkExt, StreamExt};
use std::time::Duration as StdDuration;
use tracing::{debug, warn};

use crate::domain::state::{AppState, Role, SessionRecord, WsConnectionLease, WsEvent};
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
    let socket_id = random_id("ws");
    debug!(socket_id = %socket_id, "client WebSocket opened");
    let (mut sender, mut receiver) = socket.split();
    let mut events = state.events.subscribe();

    let write_socket_id = socket_id.clone();
    let write_state = state.clone();
    let mut write_task = tokio::spawn(async move {
        let mut auth_check = tokio::time::interval(StdDuration::from_secs(30));
        auth_check.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            let received = tokio::select! {
                _ = auth_check.tick() => {
                    if !write_state.refresh_ws_session(&session_id, auth_epoch).await {
                        warn!(socket_id = %write_socket_id, "closing WebSocket after session expiry or revocation");
                        break;
                    }
                    continue;
                }
                received = events.recv() => received,
            };
            if !write_state
                .write_inner()
                .refresh_session_by_id(&session_id, auth_epoch)
            {
                warn!(socket_id = %write_socket_id, "dropping WebSocket event after session expiry or revocation");
                break;
            }
            let event = match received {
                Ok(event) => event,
                Err(tokio::sync::broadcast::error::RecvError::Lagged(skipped)) => {
                    warn!(socket_id = %write_socket_id, skipped, "client WebSocket lagged; continuing with current events");
                    WsEvent {
                        event_type: "resync_required".to_string(),
                        direction: None,
                        pairing_id: None,
                        settings: None,
                        message: None,
                        transfer: None,
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            };
            let Ok(text) = serde_json::to_string(&event) else {
                warn!(socket_id = %write_socket_id, "failed to serialize WebSocket event");
                continue;
            };
            match tokio::time::timeout(
                StdDuration::from_secs(5),
                sender.send(Message::Text(text.into())),
            )
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    warn!(socket_id = %write_socket_id, error = %error, "failed to send WebSocket event");
                    break;
                }
                Err(_) => {
                    warn!(socket_id = %write_socket_id, "timed out sending WebSocket event");
                    break;
                }
            }
        }
    });

    // The read half must end with the write half: when the writer exits
    // (session expiry or revocation, send failure, or send timeout) the
    // socket, task, and connection lease are torn down immediately instead of
    // lingering until a silent client eventually closes.
    loop {
        tokio::select! {
            _ = &mut write_task => {
                debug!(
                    socket_id = %socket_id,
                    "client WebSocket write half ended; closing socket"
                );
                break;
            }
            result = receiver.next() => {
                let Some(result) = result else { break };
                match result {
                    Ok(Message::Close(frame)) => {
                        debug!(
                            socket_id = %socket_id,
                            code = ?frame.as_ref().map(|frame| frame.code),
                            reason = ?frame.as_ref().map(|frame| frame.reason.to_string()),
                            "client WebSocket close frame received"
                        );
                        break;
                    }
                    Err(error) => {
                        warn!(socket_id = %socket_id, error = %error, "client WebSocket receive failed");
                        break;
                    }
                    _ => {}
                }
            }
        }
    }

    write_task.abort();
    debug!(socket_id = %socket_id, "client WebSocket closed");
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
