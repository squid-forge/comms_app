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
