use anyhow::{Context, Result};
use axum::{
    Router,
    extract::{ConnectInfo, DefaultBodyLimit, Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{delete, get, patch, post, put},
};
use std::time::Duration as StdDuration;
use std::{future::Future, net::SocketAddr};
use tokio::net::TcpListener;
use tracing::{info, warn};

use crate::domain::config::*;
use crate::domain::state::*;
use crate::server::boot::*;
use crate::server::diagnostics;
use crate::server::diagnostics::DiagnosticsConfig;
use crate::support::util::*;
use crate::transport::connection_policy::ConnectionPolicy;
use crate::transport::peer::*;
use crate::transport::peer_ingress::start_capsule_accept_loop;
use crate::web::contacts::*;
use crate::web::files::*;
use crate::web::handlers::*;
use crate::web::media::*;
use crate::web::messages::*;
use crate::web::outbound_files::*;
use crate::web::settings::*;
use crate::web::static_files;
// Persisted host-scoped sessions use generous lifetimes to avoid re-bootstrap on every relaunch.
pub(crate) const SESSION_TTL_SECONDS: i64 = 30 * 24 * 60 * 60;
pub(crate) const SESSION_IDLE_TTL_SECONDS: i64 = 7 * 24 * 60 * 60;
pub(crate) const SESSION_ROTATION_INTERVAL_SECONDS: i64 = 6 * 60 * 60;
pub(crate) const HISTORY_LIMIT: usize = 100;
pub(crate) const MAX_HTTP_JSON_BODY_BYTES: usize = 2 * 1024 * 1024;
const MAX_TINY_JSON_BODY_BYTES: usize = 4 * 1024;
const MAX_PEER_LINK_JSON_BODY_BYTES: usize = 20 * 1024;
const MAX_MESSAGE_JSON_BODY_BYTES: usize = 32 * 1024;
const MAX_CONTACTS_JSON_BODY_BYTES: usize = 256 * 1024;
pub async fn run_from_env() -> Result<()> {
    let options = CliOptions::from_env()?;
    serve_with_shutdown(options, shutdown_signal(), |_| {}).await
}

pub(crate) async fn serve_with_shutdown<F, N>(
    options: CliOptions,
    shutdown: F,
    notify_ready: N,
) -> Result<()>
where
    F: Future<Output = ()> + Send + 'static,
    N: FnOnce(crate::server::embedded::EmbeddedBackendInfo),
{
    let diagnostics = DiagnosticsConfig::from_options(&options);
    diagnostics::init_tracing(diagnostics.clone());

    let bind_addr = ConnectionPolicy::default()
        .local_api_bind_addr(&options.host, options.port)
        .map_err(anyhow::Error::msg)?;
    let listener = TcpListener::bind(bind_addr)
        .await
        .with_context(|| port_bind_error(bind_addr))?;
    let bind_addr = listener
        .local_addr()
        .context("failed to read HTTP listener address")?;

    if let Some(state_dir) = options.state_dir.as_ref() {
        secure_create_dir_all(state_dir)
            .with_context(|| format!("failed to create state directory {}", state_dir.display()))?;
    }

    let app_state = AppState::new(options.clone()).await?;
    let mut summary = app_state.boot_summary(bind_addr);
    if !options.native_bootstrap {
        summary.bootstrap_url = Some(
            app_state
                .issue_bootstrap_url(&summary.base_url, "browser")
                .map_err(anyhow::Error::msg)?,
        );
    }

    let credentials_path = options
        .state_dir
        .as_ref()
        .map(|state_dir| state_dir.join("boot-credentials.json"));

    if let Some(credentials_path) = credentials_path.as_ref() {
        let credentials = BootCredentials::from(&summary);
        let credentials_body = match serde_json::to_string_pretty(&credentials)
            .context("failed to serialize boot credentials")
        {
            Ok(body) => format!("{body}\n"),
            Err(error) => {
                app_state.capsule.close().await;
                return Err(error);
            }
        };
        if let Err(error) = secure_write_file_atomic(credentials_path, credentials_body.as_bytes())
            .with_context(|| {
                format!(
                    "failed to write boot credentials to {}",
                    credentials_path.display()
                )
            })
        {
            app_state.capsule.close().await;
            return Err(error);
        }
    }

    print_boot_sheet(&summary, credentials_path.as_deref());
    start_capsule_accept_loop(app_state.clone());

    if let Some(diagnostics) = diagnostics.as_ref() {
        diagnostics::print_sheet(diagnostics);
        if let Err(error) = diagnostics::write_manifest(diagnostics, &app_state, bind_addr).await {
            warn!(error = %error, "failed to write diagnostics manifest");
        }
        if let Err(error) = diagnostics::write_health(diagnostics, &app_state, bind_addr).await {
            warn!(error = %error, "failed to write diagnostics health file");
        }
        diagnostics::start_health_writer(diagnostics.clone(), app_state.clone(), bind_addr);
    }

    let bootstrap_issuer = app_state.bootstrap_issuer(summary.base_url.clone());
    notify_ready(crate::server::embedded::EmbeddedBackendInfo {
        bind_addr,
        base_url: summary.base_url.clone(),
        client_url: summary.client_url.clone(),
        bootstrap_issuer: Some(bootstrap_issuer),
    });

    if options.launch_browser {
        let bootstrap_url = summary
            .bootstrap_url
            .clone()
            .context("browser launch requires a one-use bootstrap URL")?;
        tokio::spawn(async move {
            // Let the Axum serve future begin polling before the browser makes
            // its first loopback request.
            tokio::time::sleep(StdDuration::from_millis(75)).await;
            match tokio::task::spawn_blocking(move || {
                crate::server::browser::open_default_browser(&bootstrap_url)
            })
            .await
            {
                Ok(Ok(())) => {}
                Ok(Err(error)) => warn!(error = %error, "failed to open the default browser"),
                Err(error) => warn!(error = %error, "default-browser launcher task failed"),
            }
        });
    }

    let capsule = app_state.capsule.clone();
    let app = build_router(app_state);
    info!("Comms App Alpha listening on http://{}", bind_addr);

    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .with_graceful_shutdown(shutdown)
    .await;
    capsule.close().await;
    result?;

    Ok(())
}

pub(crate) fn port_bind_error(bind_addr: SocketAddr) -> String {
    format!(
        "failed to bind HTTP listener on {bind_addr}: port {} is already in use. \
Stop the other Comms App process or choose a free port before starting another instance.",
        bind_addr.port()
    )
}

pub(crate) async fn shutdown_signal() {
    #[cfg(unix)]
    {
        let mut terminate =
            match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
                Ok(signal) => signal,
                Err(error) => {
                    warn!(error = %error, "failed to install SIGTERM handler");
                    let _ = tokio::signal::ctrl_c().await;
                    return;
                }
            };

        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = terminate.recv() => {}
        }
    }

    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

pub(crate) fn build_router(state: AppState) -> Router {
    let router = Router::new()
        .route("/health", get(health))
        .route("/bootstrap", get(crate::web::app::bootstrap))
        .route(
            "/auth/exchange",
            post(crate::web::app::exchange).layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route("/app", get(crate::web::app::spa))
        .route(
            "/api/client/ws-ticket",
            post(crate::web::app::ws_ticket).layer(DefaultBodyLimit::max(0)),
        )
        .route(
            "/api/client/session/rotate",
            post(crate::web::app::rotate_session).layer(DefaultBodyLimit::max(0)),
        )
        .route("/api/client/forget", post(client_forget))
        .route("/api/client/handshake-link", get(client_handshake_link))
        .route(
            "/api/client/peer-link",
            post(client_peer_link).layer(DefaultBodyLimit::max(MAX_PEER_LINK_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/active-peer",
            post(client_active_peer).layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/relationships/{id}",
            delete(client_remove_relationship),
        )
        .route(
            "/api/client/peer-verification",
            patch(client_peer_verification).layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/identity",
            patch(client_identity).layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route("/api/client/settings", get(client_settings))
        .route("/api/client/rotate-invite-key", post(rotate_invite_key))
        .route(
            "/api/client/messages",
            get(client_messages)
                .post(client_message)
                .layer(DefaultBodyLimit::max(MAX_MESSAGE_JSON_BODY_BYTES)),
        )
        .route("/api/client/messages/{id}", delete(client_delete_message))
        .route(
            "/api/client/conversation/cache",
            delete(client_clear_local_conversation),
        )
        .route(
            "/api/client/conversation/both",
            delete(client_clear_conversation_both),
        )
        .route(
            "/api/client/contacts",
            put(client_contacts).layer(DefaultBodyLimit::max(MAX_CONTACTS_JSON_BODY_BYTES)),
        )
        .route("/api/client/files/{id}/both", delete(client_delete_file))
        .route("/api/client/files/{id}/note", post(client_attach_file_note))
        .route("/api/client/conversations/save", post(save_conversation))
        .route(
            "/api/client/files/transfers",
            post(client_file_transfer_start).layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/files/chunks/batch",
            post(client_file_chunk_batch),
        )
        .route(
            "/api/client/files/transfers/deliver",
            post(client_file_transfer_deliver)
                .layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/files/transfer-control",
            post(file_transfer_control).layer(DefaultBodyLimit::max(MAX_TINY_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/media-control",
            post(client_media_control).layer(DefaultBodyLimit::max(MAX_MESSAGE_JSON_BODY_BYTES)),
        )
        .route(
            "/api/client/media-session",
            post(client_media_session).layer(DefaultBodyLimit::max(0)),
        )
        .route("/api/client/media-state", get(client_media_state))
        .route(
            "/api/client/media-packets/batch",
            post(client_media_packet_batch),
        )
        .route("/api/files/save", post(save_file_transfer))
        .route("/api/files/resume", get(file_resume))
        .route("/api/files/preview/{transfer_id}", get(file_preview))
        .route("/api/files/download/{transfer_id}", get(file_download))
        .route(
            "/api/files/encrypted/{transfer_id}",
            get(encrypted_file_download),
        )
        .route("/api/files/{transfer_id}", delete(file_remove))
        .route("/ws/client", get(client_ws))
        .fallback(static_files::static_file);

    let state_for_middleware = state.clone();
    router
        .layer(DefaultBodyLimit::max(MAX_HTTP_JSON_BODY_BYTES))
        .layer(middleware::from_fn_with_state(
            state_for_middleware,
            local_host_only,
        ))
        .with_state(state)
}

pub(crate) async fn local_host_only(
    State(state): State<AppState>,
    mut request: Request,
    next: Next,
) -> Response {
    let trusted_authority = request
        .headers()
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(canonical_loopback_authority);
    if !request_remote_is_loopback(&request) {
        return with_security_headers(
            (
                StatusCode::FORBIDDEN,
                "local UI/API only: connect from 127.0.0.1 or localhost",
            )
                .into_response(),
        );
    }

    if request_needs_browser_guard(&request) {
        if !trusted_host_header(request.headers()) {
            return with_security_headers(
                (StatusCode::FORBIDDEN, "untrusted local Host header").into_response(),
            );
        }
        if !trusted_origin_header(request.headers()) {
            return with_security_headers(
                (StatusCode::FORBIDDEN, "untrusted browser Origin").into_response(),
            );
        }
    }

    if request.method() == Method::OPTIONS
        && (request_is_api_or_ws(&request) || request.uri().path() == "/auth/exchange")
    {
        return with_security_headers(StatusCode::NO_CONTENT.into_response());
    }

    if request_requires_strict_origin(&request)
        && !trusted_origin_header_required(request.headers())
    {
        return with_security_headers(
            (
                StatusCode::FORBIDDEN,
                "same-origin browser request required",
            )
                .into_response(),
        );
    }

    if request_has_unsafe_method(&request) && !trusted_request_marker(&request) {
        return with_security_headers(
            (
                StatusCode::FORBIDDEN,
                "missing trusted client request marker",
            )
                .into_response(),
        );
    }

    if request_is_api_or_ws(&request) {
        let request_proof = request
            .headers()
            .get("x-secure-comms-session-proof")
            .and_then(|value| value.to_str().ok())
            .filter(|value| value.len() <= 256);
        let session = request_session_tokens(request.headers())
            .into_iter()
            .find_map(|token| {
                if request.uri().path() == "/ws/client" {
                    state
                        .authenticate_session(&token, None)
                        .filter(|session| session.role == Role::Client)
                } else {
                    request_proof.and_then(|proof| {
                        require_session_token(&state, &token, proof, &[Role::Client]).ok()
                    })
                }
            });
        let Some(session) = session else {
            return with_security_headers(
                (StatusCode::UNAUTHORIZED, "authenticated session required").into_response(),
            );
        };
        request.extensions_mut().insert(session);
    }

    with_security_headers_for_authority(next.run(request).await, trusted_authority.as_deref())
}

pub(crate) fn request_remote_is_loopback(request: &Request) -> bool {
    request
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(remote_addr)| remote_addr_is_loopback(remote_addr))
        .unwrap_or(false)
}

pub(crate) fn remote_addr_is_loopback(remote_addr: &SocketAddr) -> bool {
    ConnectionPolicy::default().allows_local_api_remote(remote_addr)
}

pub(crate) fn request_is_api_or_ws(request: &Request) -> bool {
    let path = request.uri().path();
    path.starts_with("/api/") || path == "/ws/client"
}

pub(crate) fn request_needs_browser_guard(request: &Request) -> bool {
    request_is_api_or_ws(request)
        || matches!(
            request.uri().path(),
            "/app" | "/bootstrap" | "/auth/exchange"
        )
}

pub(crate) fn request_has_unsafe_method(request: &Request) -> bool {
    request.method() != Method::GET
        && request.method() != Method::HEAD
        && request.method() != Method::OPTIONS
}

pub(crate) fn request_requires_strict_origin(request: &Request) -> bool {
    request.uri().path() == "/ws/client"
        || ((request_is_api_or_ws(request) || request.uri().path() == "/auth/exchange")
            && request_has_unsafe_method(request))
}

pub(crate) fn trusted_request_marker(request: &Request) -> bool {
    if request.uri().path() == "/auth/exchange" {
        return request
            .headers()
            .get("x-secure-comms-bootstrap")
            .is_some_and(|value| value.as_bytes() == b"1");
    }
    if request.uri().path().starts_with("/api/") {
        return request
            .headers()
            .get("x-secure-comms-client-instance")
            .and_then(|value| value.to_str().ok())
            .is_some_and(|value| {
                !value.is_empty()
                    && value.len() <= 96
                    && value
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            });
    }
    true
}

pub(crate) fn trusted_host_header(headers: &HeaderMap) -> bool {
    headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
        .map(host_is_loopback)
        .unwrap_or(false)
}

pub(crate) fn trusted_origin_header(headers: &HeaderMap) -> bool {
    let Some(origin) = headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
    else {
        return true;
    };
    let Some(host) = headers
        .get(header::HOST)
        .and_then(|value| value.to_str().ok())
    else {
        return false;
    };
    origin_matches_host(origin, host)
}

pub(crate) fn trusted_origin_header_required(headers: &HeaderMap) -> bool {
    headers.contains_key(header::ORIGIN) && trusted_origin_header(headers)
}

pub(crate) fn origin_matches_host(origin: &str, host: &str) -> bool {
    let Some(authority) = origin.strip_prefix("http://") else {
        return false;
    };
    let default_port = 80;
    if authority.is_empty()
        || authority.contains(['/', '?', '#', '@'])
        || host.contains(['/', '?', '#', '@'])
    {
        return false;
    }
    canonical_authority(authority, default_port)
        .zip(canonical_authority(host, default_port))
        .is_some_and(|(origin, request)| origin == request && host_is_loopback(host))
}

pub(crate) fn host_is_loopback(host: &str) -> bool {
    canonical_authority(host, 80)
        .is_some_and(|(host, _)| matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1"))
}

fn canonical_authority(authority: &str, default_port: u16) -> Option<(String, u16)> {
    let authority = authority.trim().to_ascii_lowercase();
    if let Some(rest) = authority.strip_prefix('[') {
        let (host, suffix) = rest.split_once(']')?;
        if host.is_empty() || host.contains(['[', ']']) {
            return None;
        }
        let port = if suffix.is_empty() {
            default_port
        } else {
            let port = suffix.strip_prefix(':')?;
            if port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            port.parse().ok()?
        };
        return Some((host.to_string(), port));
    }
    if authority.contains(['[', ']']) || authority.matches(':').count() > 1 {
        return None;
    }
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => {
            if port.is_empty() || !port.bytes().all(|byte| byte.is_ascii_digit()) {
                return None;
            }
            (host, port.parse().ok()?)
        }
        None => (authority.as_str(), default_port),
    };
    if host.is_empty()
        || !host
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
    {
        return None;
    }
    Some((host.to_string(), port))
}

fn canonical_loopback_authority(authority: &str) -> Option<String> {
    let (host, port) = canonical_authority(authority, 80)?;
    if !matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1") {
        return None;
    }
    let host = if host == "::1" {
        "[::1]".to_string()
    } else {
        host
    };
    Some(format!("{host}:{port}"))
}

pub(crate) fn with_security_headers(response: Response) -> Response {
    with_security_headers_for_authority(response, None)
}

fn with_security_headers_for_authority(
    mut response: Response,
    authority: Option<&str>,
) -> Response {
    let headers = response.headers_mut();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::PRAGMA, HeaderValue::from_static("no-cache"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    headers.insert(
        HeaderName::from_static("x-frame-options"),
        HeaderValue::from_static("DENY"),
    );
    headers.insert(
        HeaderName::from_static("referrer-policy"),
        HeaderValue::from_static("no-referrer"),
    );
    if !headers.contains_key(header::CONTENT_SECURITY_POLICY) {
        let policy = authority
            .map(|authority| {
                format!(
                    "default-src 'self'; base-uri 'none'; connect-src 'self' ws://{authority}; \
                     form-action 'self'; frame-ancestors 'none'; img-src 'self' blob: data:; \
                     media-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self'"
                )
            })
            .unwrap_or_else(|| {
                "default-src 'self'; base-uri 'none'; connect-src 'none'; \
                 form-action 'self'; frame-ancestors 'none'; img-src 'self' blob: data:; \
                 media-src 'self' blob:; object-src 'none'; script-src 'self'; style-src 'self'"
                    .to_string()
            });
        let policy = HeaderValue::from_str(&policy).unwrap_or_else(|_| {
            HeaderValue::from_static(
                "default-src 'self'; base-uri 'none'; connect-src 'none'; \
                 form-action 'self'; frame-ancestors 'none'; object-src 'none'",
            )
        });
        headers.insert(header::CONTENT_SECURITY_POLICY, policy);
    }
    headers.insert(
        HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static(
            "camera=(self), microphone=(self), display-capture=(self), fullscreen=(self)",
        ),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-opener-policy"),
        HeaderValue::from_static("same-origin"),
    );
    headers.insert(
        HeaderName::from_static("cross-origin-resource-policy"),
        HeaderValue::from_static("same-origin"),
    );
    response
}

#[cfg(test)]
mod security_tests {
    use super::{
        host_is_loopback, origin_matches_host, request_has_unsafe_method,
        request_needs_browser_guard, request_requires_strict_origin, trusted_origin_header,
        trusted_origin_header_required, trusted_request_marker, with_security_headers,
        with_security_headers_for_authority,
    };
    use axum::{
        body::Body,
        http::{HeaderMap, HeaderValue, Method, Request, header},
        response::Response,
    };

    #[test]
    fn browser_origin_must_match_loopback_host_and_port() {
        assert!(origin_matches_host(
            "http://127.0.0.1:9311",
            "127.0.0.1:9311"
        ));
        assert!(origin_matches_host("http://[::1]:9311", "[::1]:9311"));
        assert!(!origin_matches_host(
            "http://127.0.0.1:9444",
            "127.0.0.1:9311"
        ));
        assert!(!origin_matches_host(
            "http://localhost:9311",
            "127.0.0.1:9311"
        ));
        assert!(!origin_matches_host(
            "https://127.0.0.1:9311",
            "127.0.0.1:9311"
        ));
        assert!(!origin_matches_host(
            "http://tauri.localhost",
            "127.0.0.1:9311"
        ));
    }

    #[test]
    fn origin_header_rejects_another_loopback_application() {
        let mut headers = HeaderMap::new();
        headers.insert(header::HOST, HeaderValue::from_static("localhost:9311"));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:9444"),
        );
        assert!(!trusted_origin_header(&headers));
        headers.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:9311"),
        );
        assert!(trusted_origin_header(&headers));
    }

    #[test]
    fn malformed_or_ambiguous_host_authorities_are_rejected() {
        assert!(host_is_loopback("127.0.0.1:9311"));
        assert!(host_is_loopback("[::1]:9311"));
        assert!(!host_is_loopback("127.0.0.1:9311:80"));
        assert!(!host_is_loopback("127.0.0.1:invalid"));
        assert!(!host_is_loopback("[::1]suffix"));
        assert!(!host_is_loopback("127.0.0.1.attacker.test"));
    }

    #[test]
    fn app_csp_allows_only_the_validated_same_host_websocket() {
        let response = with_security_headers_for_authority(
            Response::new(Body::empty()),
            Some("127.0.0.1:9311"),
        );
        let policy = response
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .and_then(|value| value.to_str().ok())
            .expect("CSP should be present");
        assert!(policy.contains("connect-src 'self' ws://127.0.0.1:9311"));
        assert!(!policy.contains(" ws: "));
        assert!(!policy.contains(" wss: "));
    }

    #[test]
    fn app_bootstrap_uses_the_browser_guard() {
        let app = Request::builder()
            .uri("/app")
            .body(Body::empty())
            .expect("request should build");
        let asset = Request::builder()
            .uri("/assets/app.js")
            .body(Body::empty())
            .expect("request should build");
        assert!(request_needs_browser_guard(&app));
        assert!(!request_needs_browser_guard(&asset));
    }

    #[test]
    fn unsafe_auth_and_api_requests_require_origin_and_route_marker() {
        let mut exchange = Request::builder()
            .method(Method::POST)
            .uri("/auth/exchange")
            .body(Body::empty())
            .expect("request should build");
        assert!(request_has_unsafe_method(&exchange));
        assert!(request_requires_strict_origin(&exchange));
        assert!(!trusted_origin_header_required(exchange.headers()));
        assert!(!trusted_request_marker(&exchange));
        exchange.headers_mut().insert(
            header::ORIGIN,
            HeaderValue::from_static("http://127.0.0.1:9311"),
        );
        exchange
            .headers_mut()
            .insert(header::HOST, HeaderValue::from_static("127.0.0.1:9311"));
        exchange
            .headers_mut()
            .insert("x-secure-comms-bootstrap", HeaderValue::from_static("1"));
        assert!(trusted_origin_header_required(exchange.headers()));
        assert!(trusted_request_marker(&exchange));

        let mut api = Request::builder()
            .method(Method::POST)
            .uri("/api/client/messages")
            .body(Body::empty())
            .expect("request should build");
        assert!(!trusted_request_marker(&api));
        api.headers_mut().insert(
            "x-secure-comms-client-instance",
            HeaderValue::from_static("browser-window-1"),
        );
        assert!(trusted_request_marker(&api));
    }

    #[test]
    fn websocket_upgrade_always_requires_an_origin() {
        let websocket = Request::builder()
            .uri("/ws/client")
            .body(Body::empty())
            .expect("request should build");
        assert!(!request_has_unsafe_method(&websocket));
        assert!(request_requires_strict_origin(&websocket));
        assert!(!trusted_origin_header_required(websocket.headers()));
    }

    #[test]
    fn security_middleware_preserves_a_stricter_response_csp() {
        let response = Response::builder()
            .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'")
            .body(Body::empty())
            .expect("response should build");
        let response = with_security_headers(response);
        assert_eq!(
            response.headers().get(header::CONTENT_SECURITY_POLICY),
            Some(&HeaderValue::from_static("default-src 'none'"))
        );
    }
}
