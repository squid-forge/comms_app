pub(crate) async fn client_media_control(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    headers: HeaderMap,
    Json(input): Json<IrohMediaControlInput>,
) -> Result<Json<MediaControlResponse>, AppError> {
    applets::iroh_media::validate_control(&input.control).map_err(AppError::bad_request)?;
    let client_instance_id = client_instance_id(&headers);
    debug!(
        event = ?input.control.event,
        stream = ?input.control.stream,
        "client Iroh media control send requested"
    );
    let local_first = matches!(
        input.control.event,
        applets::iroh_media::MediaControlEvent::Decline
            | applets::iroh_media::MediaControlEvent::Stop
            | applets::iroh_media::MediaControlEvent::Hangup
    );
    let (previous_session, applied_marker) = {
        let _media_guard = state.media_control_lock.lock().await;
        let mut inner = state.write_inner();
        let previous_session = inner.active_media_session.clone();
        inner
            .authorize_local_media_control(&input.control, &client_instance_id)
            .map_err(AppError::forbidden)?;
        let pairing_id = inner.settings.peer.pairing_id.clone();
        inner
            .apply_media_control(
                &pairing_id,
                &input.control,
                MediaControlDirection::Local,
                Some(&client_instance_id),
            )
            .map_err(AppError::bad_request)?;
        let applied_marker = inner
            .active_media_session
            .as_ref()
            .map(|session| (session.session_id.clone(), session.revision));
        (previous_session, applied_marker)
    };

    match send_payload_to_peer(&state, applets::iroh_media::payload(input.control.clone())).await {
        Ok(response) => Ok(Json(MediaControlResponse::Peer(Box::new(response)))),
        Err(error) if local_first => {
            warn!(
                session_id = %input.control.session_id,
                event = ?input.control.event,
                error = %error.message,
                "local media privacy transition committed but peer notification failed"
            );
            Ok(Json(MediaControlResponse::Local(
                LocalMediaControlResponse {
                    accepted: true,
                    peer_notified: false,
                    warning: "local media state changed; peer notification failed".to_string(),
                },
            )))
        }
        Err(error) => {
            if let Some((session_id, revision)) = applied_marker {
                let _media_guard = state.media_control_lock.lock().await;
                let mut inner = state.write_inner();
                let may_rollback = inner.active_media_session.as_ref().is_some_and(|session| {
                    session.session_id == session_id && session.revision == revision
                });
                if may_rollback {
                    inner.active_media_session = previous_session;
                }
            }
            Err(error)
        }
    }
}

pub(crate) async fn client_media_session(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    headers: HeaderMap,
) -> Result<Json<MediaSessionResponse>, AppError> {
    let _media_guard = state.media_control_lock.lock().await;
    let session_id = token("media", 18);
    state
        .write_inner()
        .register_media_session(session_id.clone(), client_instance_id(&headers))
        .map_err(AppError::bad_request)?;
    Ok(Json(MediaSessionResponse { session_id }))
}

pub(crate) async fn client_media_state(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    headers: HeaderMap,
) -> Result<Json<MediaSessionStateResponse>, AppError> {
    let snapshot = state
        .read_inner()
        .media_session_snapshot(&client_instance_id(&headers));
    Ok(Json(snapshot))
}

pub(crate) async fn client_media_packet_batch(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    headers: HeaderMap,
    Json(input): Json<IrohMediaPacketBatchInput>,
) -> Result<Json<PeerDeliveryResponse>, AppError> {
    applets::iroh_media::validate_packet_batch(&input).map_err(AppError::bad_request)?;
    let first = &input.packets[0];
    state
        .read_inner()
        .authorize_local_media_packet(
            &first.session_id,
            first.media_epoch,
            &client_instance_id(&headers),
        )
        .map_err(AppError::forbidden)?;
    debug!(
        count = input.packets.len(),
        "client Iroh media packet batch send requested"
    );
    send_payload_to_peer(&state, applets::iroh_media::packet_batch_payload(input))
        .await
        .map(Json)
}

use axum::{Extension, Json, extract::State, http::HeaderMap};
use tracing::{debug, warn};

use crate::applets;
use crate::applets::iroh_media::{IrohMediaControlInput, IrohMediaPacketBatchInput};
use crate::domain::state::*;
use crate::server::boot::*;
use crate::support::util::token;
use crate::transport::peer::{PeerDeliveryResponse, send_payload_to_peer};
use crate::web::responses::*;

const CLIENT_INSTANCE_HEADER: &str = "x-secure-comms-client-instance";

fn client_instance_id(headers: &HeaderMap) -> String {
    headers
        .get(CLIENT_INSTANCE_HEADER)
        .and_then(|value| value.to_str().ok())
        .filter(|value| {
            !value.is_empty()
                && value.len() <= 96
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
        .unwrap_or("legacy-client")
        .to_string()
}
