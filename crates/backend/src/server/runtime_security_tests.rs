use super::{
    host_is_loopback, origin_matches_host, request_has_unsafe_method,
    request_requires_strict_origin, trusted_origin_header, trusted_origin_header_required,
    trusted_request_marker, with_security_headers, with_security_headers_for_authority,
};
use axum::{
    body::Body,
    http::{HeaderMap, HeaderValue, Method, Request, header},
    response::Response,
};

#[tokio::test]
async fn ending_a_temporary_session_stops_the_listener_and_removes_its_cache() {
    use crate::domain::config::CliOptions;
    use std::{net::SocketAddr, time::Duration};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpStream,
        sync::oneshot,
    };

    async fn post(address: SocketAddr, path: &str, headers: &str, body: &str) -> String {
        let mut stream = TcpStream::connect(address).await.unwrap();
        let request = format!(
            "POST {path} HTTP/1.1\r\nHost: {address}\r\nOrigin: http://{address}\r\n\
             X-Secure-Comms-Client-Instance: end-fixture\r\nConnection: close\r\n\
             Content-Length: {}\r\n{headers}\r\n{body}",
            body.len()
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut response = String::new();
        tokio::time::timeout(Duration::from_secs(5), stream.read_to_string(&mut response))
            .await
            .unwrap()
            .unwrap();
        response
    }

    let root = tempfile::tempdir().unwrap();
    let exports = root.path().join("exports");
    let caches = root.path().join("cache");
    std::fs::create_dir(&exports).unwrap();
    std::fs::create_dir(&caches).unwrap();
    let checkpoint_path = exports.join("session-checkpoint.json");
    std::fs::write(&checkpoint_path, b"existing checkpoint").unwrap();
    let (ready, info) = oneshot::channel();
    let runtime = tokio::spawn(super::serve_with_shutdown(
        CliOptions {
            host: "127.0.0.1".into(),
            port: 0,
            public_dir: root.path().to_path_buf(),
            public_asset_hashes: None,
            state_dir: None,
            file_dir: None,
            temporary_file_root: Some(caches.clone()),
            history_export_dir: Some(exports),
            restore_checkpoint: false,
            storage: Default::default(),
            diagnostics_dir: None,
            instance_label: "end-fixture".into(),
            native_bootstrap: true,
            android_app_private_profile: false,
            launch_browser: false,
            browser_executable: None,
        },
        std::future::pending(),
        move |info| ready.send(info).expect("runtime waiter is available"),
    ));
    let info = tokio::time::timeout(Duration::from_secs(10), info)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(std::fs::read_dir(&caches).unwrap().count(), 1);
    let issuer = info.bootstrap_issuer.unwrap();
    let url = issuer.issue_url("browser").unwrap();
    let (grant, _) = url
        .split_once("#grant=")
        .unwrap()
        .1
        .split_once('&')
        .unwrap();
    let exchange = post(
        info.bind_addr,
        "/auth/exchange",
        "Content-Type: application/json\r\nX-Secure-Comms-Bootstrap: 1\r\n",
        &serde_json::json!({ "grant": grant, "runtime": "browser" }).to_string(),
    )
    .await;
    assert!(exchange.starts_with("HTTP/1.1 200"));
    let (headers, json) = exchange.split_once("\r\n\r\n").unwrap();
    let cookie = headers
        .lines()
        .find_map(|line| line.strip_prefix("set-cookie: "))
        .unwrap()
        .split(';')
        .next()
        .unwrap();
    let credentials: serde_json::Value = serde_json::from_str(json).unwrap();
    let proof = credentials["requestProof"].as_str().unwrap();
    let ended = post(
        info.bind_addr,
        "/api/client/session/end",
        &format!("Cookie: {cookie}\r\nX-Secure-Comms-Session-Proof: {proof}\r\n"),
        "",
    )
    .await;
    assert!(ended.starts_with("HTTP/1.1 204"));
    assert!(ended.contains("Max-Age=0"));
    assert!(issuer.issue_url("browser").is_err());
    tokio::time::timeout(Duration::from_secs(10), runtime)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(TcpStream::connect(info.bind_addr).await.is_err());
    assert_eq!(std::fs::read_dir(&caches).unwrap().count(), 0);
    assert_eq!(
        std::fs::read(checkpoint_path).unwrap(),
        b"existing checkpoint"
    );
}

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
