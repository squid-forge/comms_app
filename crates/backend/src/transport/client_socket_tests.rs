use super::{request_session_tokens, request_ws_ticket};
use axum::http::{HeaderMap, HeaderValue, header};

#[test]
fn collects_instance_specific_session_cookies() {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::COOKIE,
        HeaderValue::from_static(
            "theme=dark; sc_session_peer_a=token-a; sc_session_peer_b=token-b",
        ),
    );
    assert_eq!(request_session_tokens(&headers), ["token-a", "token-b"]);
}

#[test]
fn websocket_ticket_is_read_from_the_subprotocol_offer() {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::SEC_WEBSOCKET_PROTOCOL,
        HeaderValue::from_static("secure-comms-v1, scws_abcdefghijklmnopqrstuvwxyz123456"),
    );
    assert_eq!(
        request_ws_ticket(&headers),
        Some("scws_abcdefghijklmnopqrstuvwxyz123456")
    );
}

#[tokio::test]
async fn websocket_heartbeat_requires_matching_pong_and_closes_a_silent_client() {
    use crate::domain::{
        config::CliOptions,
        state::{AppState, Role},
    };
    use axum::{Router, extract::ws::WebSocketUpgrade, routing::get};
    use std::time::Duration;
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::{TcpListener, TcpStream},
    };

    let root = std::env::temp_dir().join(crate::support::util::random_id("ws-heartbeat-test"));
    std::fs::create_dir_all(&root).unwrap();
    let state = AppState::new(CliOptions {
        host: "127.0.0.1".into(),
        port: 0,
        public_dir: root.clone(),
        public_asset_hashes: None,
        state_dir: None,
        file_dir: None,
        storage: Default::default(),
        diagnostics_dir: None,
        instance_label: "heartbeat-test".into(),
        native_bootstrap: false,
        android_app_private_profile: false,
        launch_browser: false,
    })
    .await
    .unwrap();
    let session = {
        let mut inner = state.write_inner();
        let (_, _, session_id) = inner.create_session(Role::Client);
        inner
            .sessions
            .values()
            .find(|session| session.session_id == session_id)
            .unwrap()
            .clone()
    };
    let router = Router::new().route(
        "/ws",
        get(move |upgrade: WebSocketUpgrade| {
            let state = state.clone();
            let session = session.clone();
            async move {
                let lease = state.acquire_ws_connection(&session).unwrap();
                upgrade.on_upgrade(move |socket| {
                    super::websocket_loop_with_interval(
                        socket,
                        state,
                        session.session_id,
                        session.auth_epoch,
                        lease,
                        Duration::from_millis(200),
                    )
                })
            }
        }),
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    let mut socket = TcpStream::connect(address).await.unwrap();
    socket.write_all(format!(
        "GET /ws HTTP/1.1\r\nHost: {address}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n"
    ).as_bytes()).await.unwrap();
    let mut headers = Vec::new();
    while !headers.ends_with(b"\r\n\r\n") {
        headers.push(
            tokio::time::timeout(Duration::from_secs(2), socket.read_u8())
                .await
                .unwrap()
                .unwrap(),
        );
        assert!(headers.len() < 4096);
    }
    assert!(headers.starts_with(b"HTTP/1.1 101"));

    async fn receive_ping(socket: &mut TcpStream) -> Vec<u8> {
        let mut frame = [0u8; 2];
        tokio::time::timeout(Duration::from_secs(2), socket.read_exact(&mut frame))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(frame[0], 0x89);
        assert!(frame[1] < 126);
        let mut payload = vec![0; frame[1] as usize];
        socket.read_exact(&mut payload).await.unwrap();
        payload
    }
    async fn send_pong(socket: &mut TcpStream, payload: &[u8]) {
        let mask = [1u8, 2, 3, 4];
        let mut frame = vec![0x8a, 0x80 | payload.len() as u8];
        frame.extend_from_slice(&mask);
        frame.extend(
            payload
                .iter()
                .enumerate()
                .map(|(index, byte)| byte ^ mask[index % 4]),
        );
        socket.write_all(&frame).await.unwrap();
    }
    let first = receive_ping(&mut socket).await;
    send_pong(&mut socket, &first).await;
    let second = receive_ping(&mut socket).await;
    assert_ne!(first, second);
    // An old or unsolicited Pong cannot extend the current challenge.
    send_pong(&mut socket, &first).await;
    let mut byte = [0];
    let closed = tokio::time::timeout(Duration::from_secs(2), socket.read(&mut byte))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(closed, 0);
    server.abort();
    std::fs::remove_dir_all(root).unwrap();
}
