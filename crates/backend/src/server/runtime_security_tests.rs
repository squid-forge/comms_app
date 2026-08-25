use super::{
    host_is_loopback, origin_matches_host, request_has_unsafe_method, request_needs_browser_guard,
    request_requires_strict_origin, trusted_origin_header, trusted_origin_header_required,
    trusted_request_marker, with_security_headers, with_security_headers_for_authority,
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
    let response =
        with_security_headers_for_authority(Response::new(Body::empty()), Some("127.0.0.1:9311"));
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
    assert_eq!(
        response.headers().get("origin-agent-cluster"),
        Some(&HeaderValue::from_static("?1"))
    );
    assert_eq!(
        response.headers().get("x-permitted-cross-domain-policies"),
        Some(&HeaderValue::from_static("none"))
    );
}
