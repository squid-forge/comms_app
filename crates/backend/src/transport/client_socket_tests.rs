use super::{request_session_tokens, request_ws_ticket};
use axum::http::{HeaderMap, HeaderValue, header};

#[tokio::test]
async fn lagged_media_does_not_displace_control_or_trigger_a_resync() {
    use crate::domain::state::WsEvent;
    use std::sync::Arc;
    use tokio::sync::broadcast;

    let event = |kind: &str| {
        Arc::new(WsEvent {
            event_type: kind.to_string(),
            direction: None,
            pairing_id: None,
            settings: None,
            message: None,
            transfer: None,
        })
    };
    let (control, mut control_receiver) = broadcast::channel(2);
    let (media, mut media_receiver) = broadcast::channel(2);
    media.send(event("old media")).unwrap();
    media.send(event("recent media")).unwrap();
    media.send(event("latest media")).unwrap();
    control.send(event("control")).unwrap();

    for expected in ["control", "recent media", "latest media"] {
        let received = super::next_client_event(&mut control_receiver, &mut media_receiver)
            .await
            .unwrap();
        assert_eq!(received.event_type, expected);
    }
    for _ in 0..3 {
        control.send(event("state update")).unwrap();
    }
    let received = super::next_client_event(&mut control_receiver, &mut media_receiver)
        .await
        .unwrap();
    assert_eq!(received.event_type, "resync_required");
}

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
async fn websocket_closes_after_a_missed_heartbeat_or_session_end() {
    use crate::domain::{
        config::CliOptions,
        state::{AppState, Role, SessionLifecycle},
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
        temporary_file_root: None,
        history_export_dir: None,
        restore_checkpoint: false,
        restore_passphrase: None,
        storage: Default::default(),
        diagnostics_dir: None,
        instance_label: "heartbeat-test".into(),
        native_bootstrap: false,
        android_app_private_profile: false,
        launch_browser: false,
        browser_executable: None,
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
    let session_ending = state.session_ending.clone();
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
    async fn connect(address: std::net::SocketAddr) -> TcpStream {
        use base64::{Engine as _, engine::general_purpose::STANDARD};

        let websocket_key = STANDARD.encode(b"the sample nonce");
        let mut socket = TcpStream::connect(address).await.unwrap();
        socket.write_all(format!(
        "GET /ws HTTP/1.1\r\nHost: {address}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: {websocket_key}\r\n\r\n"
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
        socket
    }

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
    let mut socket = connect(address).await;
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

    let mut socket = connect(address).await;
    receive_ping(&mut socket).await;
    session_ending.send_replace(SessionLifecycle::EndedByUser);
    let mut close_frame = [0; 4];
    tokio::time::timeout(Duration::from_secs(1), socket.read_exact(&mut close_frame))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(close_frame[0], 0x88);
    assert_eq!(u16::from_be_bytes([close_frame[2], close_frame[3]]), 4001);
    server.abort();
    std::fs::remove_dir_all(root).unwrap();
}
