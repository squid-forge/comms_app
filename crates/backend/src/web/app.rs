use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use tracing::warn;

use crate::{
    domain::state::{AppState, Role, SessionLifecycle, SessionRecord},
    server::boot::AppError,
    server::runtime::{SESSION_ROTATION_INTERVAL_SECONDS, SESSION_TTL_SECONDS},
    support::util::scoped_cookie_name,
    transport::client_socket::request_session_tokens,
};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct BootstrapExchangeInput {
    grant: String,
    runtime: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionCredentialsResponse {
    authenticated: bool,
    session_id: String,
    request_proof: String,
    absolute_lifetime_seconds: i64,
    rotate_after_seconds: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WsTicketResponse {
    ticket: String,
    expires_in_seconds: i64,
}

pub(crate) async fn bootstrap(State(state): State<AppState>) -> Response {
    serve_app_html(&state).await
}

pub(crate) async fn spa(State(state): State<AppState>, headers: HeaderMap) -> Response {
    let authorized = request_session_tokens(&headers)
        .into_iter()
        .any(|token| state.authenticate_session(&token, None).is_some());
    if !authorized {
        return (StatusCode::UNAUTHORIZED, "authenticated session required").into_response();
    }
    serve_app_html(&state).await
}

pub(crate) async fn exchange(
    State(state): State<AppState>,
    Json(input): Json<BootstrapExchangeInput>,
) -> Response {
    if !state.consume_bootstrap_grant(&input.grant, &input.runtime) {
        return (StatusCode::UNAUTHORIZED, "bootstrap exchange failed").into_response();
    }
    if let Err(error) = state.retire_bootstrap_credentials().await {
        warn!(error = %error, "failed to retire consumed bootstrap material from the credentials file");
    }

    // Session creation is a durable state mutation. Serialize it with settings,
    // history, and key changes so this snapshot cannot be written after a newer
    // mutation and roll that mutation back on disk.
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (cookie_name, access_token, request_proof, session_id, previous_sessions) = {
        let mut inner = state.write_inner();
        if state.session_is_ending() {
            return (StatusCode::GONE, "the local session has ended").into_response();
        }
        let cookie_name = scoped_cookie_name("sc_session", &inner.instance_id);
        let previous_sessions = inner.sessions.clone();
        let (access_token, request_proof, session_id) = inner.create_session(Role::Client);
        (
            cookie_name,
            access_token,
            request_proof,
            session_id,
            previous_sessions,
        )
    };
    if let Err(error) = state.persist().await {
        state.write_inner().sessions = previous_sessions;
        return AppError::internal(format!(
            "failed to persist newly exchanged session: {error}"
        ))
        .into_response();
    }
    let mut response = Json(SessionCredentialsResponse {
        authenticated: true,
        session_id,
        request_proof,
        absolute_lifetime_seconds: SESSION_TTL_SECONDS,
        rotate_after_seconds: SESSION_ROTATION_INTERVAL_SECONDS,
    })
    .into_response();
    if let Ok(cookie) = session_cookie_header(
        &cookie_name,
        &access_token,
        (!state.is_temporary_profile()).then_some(SESSION_TTL_SECONDS),
    )
    .parse()
    {
        response.headers_mut().append(header::SET_COOKIE, cookie);
    }
    response
}

pub(crate) async fn rotate_session(
    State(state): State<AppState>,
    Extension(current): Extension<SessionRecord>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let presented_proof = headers
        .get("x-secure-comms-session-proof")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| AppError::unauthorized("session proof is missing"))?;
    let presented_tokens = request_session_tokens(&headers);
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (cookie_name, access_token, request_proof, session, previous_sessions) = {
        let mut inner = state.write_inner();
        let cookie_name = scoped_cookie_name("sc_session", &inner.instance_id);
        let previous_sessions = inner.sessions.clone();
        let (access_token, request_proof, session) = presented_tokens
            .iter()
            .find_map(|token| {
                inner.rotate_session_credentials(
                    token,
                    presented_proof,
                    &current.session_id,
                    current.auth_epoch,
                )
            })
            .ok_or_else(|| AppError::unauthorized("session is no longer active"))?;
        (
            cookie_name,
            access_token,
            request_proof,
            session,
            previous_sessions,
        )
    };
    if let Err(error) = state.persist().await {
        state.write_inner().sessions = previous_sessions;
        return Err(AppError::internal(format!(
            "failed to persist rotated session: {error}"
        )));
    }
    let now_unix = time::OffsetDateTime::now_utc().unix_timestamp();
    let remaining = session
        .absolute_expires_at_unix
        .saturating_sub(now_unix)
        .max(1);
    let mut response = Json(SessionCredentialsResponse {
        authenticated: true,
        session_id: session.session_id,
        request_proof,
        absolute_lifetime_seconds: remaining,
        rotate_after_seconds: SESSION_ROTATION_INTERVAL_SECONDS.min(remaining),
    })
    .into_response();
    if let Ok(cookie) = session_cookie_header(
        &cookie_name,
        &access_token,
        (!state.is_temporary_profile()).then_some(remaining),
    )
    .parse()
    {
        response.headers_mut().append(header::SET_COOKIE, cookie);
    }
    Ok(response)
}

pub(crate) async fn ws_ticket(
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
) -> Result<Json<WsTicketResponse>, AppError> {
    let ticket = state.issue_ws_ticket(&session).map_err(|error| {
        if error.contains("rate limit") {
            AppError::too_many_requests(error)
        } else {
            AppError::internal(error)
        }
    })?;
    Ok(Json(WsTicketResponse {
        ticket,
        expires_in_seconds: crate::domain::state::WS_TICKET_TTL_SECONDS,
    }))
}

pub(crate) async fn end_session(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
) -> Result<Response, AppError> {
    if !state.is_temporary_profile() {
        return Err(AppError::bad_request(
            "use the application or service controls to close a legacy profile",
        ));
    }
    let cookie_name = {
        let mut inner = state.write_inner();
        state.stop_session(SessionLifecycle::EndedByUser);
        inner.sessions.clear();
        scoped_cookie_name("sc_session", &inner.instance_id)
    };
    let mut response = StatusCode::NO_CONTENT.into_response();
    if let Ok(cookie) = session_cookie_header(&cookie_name, "", Some(0)).parse() {
        response.headers_mut().append(header::SET_COOKIE, cookie);
    }
    Ok(response)
}

async fn serve_app_html(state: &AppState) -> Response {
    match state
        .read_public_asset(&state.public_dir.join("app.html"))
        .await
    {
        Ok(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            bytes,
        )
            .into_response(),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            "client build is missing app.html",
        )
            .into_response(),
    }
}

fn session_cookie_header(name: &str, value: &str, max_age_seconds: Option<i64>) -> String {
    // `Secure` is intentionally absent while this listener is loopback HTTP.
    // The cookie is one session bearer, scoped by instance name; bootstrap
    // grants are consumed and are never copied into a second cookie.
    let mut cookie = format!("{name}={value}; Path=/; HttpOnly; SameSite=Strict");
    if let Some(max_age_seconds) = max_age_seconds {
        use std::fmt::Write as _;
        let _ = write!(cookie, "; Max-Age={max_age_seconds}");
    }
    cookie
}

#[cfg(test)]
mod tests {
    use super::{SESSION_TTL_SECONDS, session_cookie_header};
    use crate::support::util::scoped_cookie_name;

    #[test]
    fn session_cookie_is_http_only_and_instance_scoped() {
        let name = scoped_cookie_name("sc_session", "osi_peer_a");
        assert_eq!(
            session_cookie_header(&name, "expected", Some(SESSION_TTL_SECONDS)),
            "sc_session_osipeera=expected; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000"
        );
    }

    #[test]
    fn temporary_cookie_has_no_persistence_directive() {
        assert_eq!(
            session_cookie_header("sc_session_temp", "expected", None),
            "sc_session_temp=expected; Path=/; HttpOnly; SameSite=Strict"
        );
    }

    #[test]
    fn session_cookie_names_are_isolated_between_instances() {
        assert_ne!(
            scoped_cookie_name("sc_session", "osi_peer_a"),
            scoped_cookie_name("sc_session", "osi_peer_b")
        );
    }
}
