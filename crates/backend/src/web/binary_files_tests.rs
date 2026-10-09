use crate::{
    applets::{crypto::derive_invite_pairing, file_transfer::MAX_FILE_CHUNK_BYTES},
    domain::{
        config::CliOptions,
        state::{AppState, Role},
    },
    server::runtime::build_router,
};
use sha2::{Digest, Sha256};
use std::{net::SocketAddr, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
};

async fn request(
    address: SocketAddr,
    path: &str,
    auth: &str,
    content_type: &str,
    body: &[u8],
) -> (u16, Vec<u8>) {
    let headers = format!(
        "Host: {address}\r\nOrigin: http://{address}\r\nContent-Type: {content_type}\r\n{auth}",
    );
    request_with_headers(address, "PUT", path, &headers, body).await
}

async fn request_with_headers(
    address: SocketAddr,
    method: &str,
    path: &str,
    headers: &str,
    body: &[u8],
) -> (u16, Vec<u8>) {
    let mut socket = TcpStream::connect(address).await.unwrap();
    let headers = format!(
        "{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n{headers}\r\n",
        body.len()
    );
    socket.write_all(headers.as_bytes()).await.unwrap();
    socket.write_all(body).await.unwrap();
    let mut response = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), socket.read_to_end(&mut response))
        .await
        .unwrap()
        .unwrap();
    let status = std::str::from_utf8(&response[..12])
        .unwrap()
        .split_whitespace()
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    (status, response)
}

#[tokio::test]
async fn binary_http_upload_enforces_auth_bounds_ownership_and_commitments() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("binary-http"));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let state = AppState::new(CliOptions {
        host: "127.0.0.1".to_string(),
        port: 0,
        public_dir: root.clone(),
        public_asset_hashes: None,
        state_dir: None,
        file_dir: Some(root.join("files")),
        storage: Default::default(),
        diagnostics_dir: None,
        instance_label: "binary-test".to_string(),
        native_bootstrap: false,
        android_app_private_profile: false,
        launch_browser: false,
    })
    .await
    .unwrap();
    let (auth, other_auth, session) = {
        let mut inner = state.write_inner();
        let pairing = derive_invite_pairing("test-invite-a", "test-invite-b").unwrap();
        inner.settings.peer.pairing_id = pairing.pairing_id.clone();
        inner.settings.peer.verified = true;
        inner.pairing = Some(pairing);
        let (token, proof, session) = inner.create_session(Role::Client);
        let (other_token, other_proof, _) = inner.create_session(Role::Client);
        let auth = format!(
            "Cookie: sc_session={token}\r\nx-secure-comms-session-proof: {proof}\r\nx-secure-comms-client-instance: test-window\r\n"
        );
        let other = format!(
            "Cookie: sc_session={other_token}\r\nx-secure-comms-session-proof: {other_proof}\r\nx-secure-comms-client-instance: other-window\r\n"
        );
        (
            auth,
            other,
            inner
                .sessions
                .values()
                .find(|entry| entry.session_id == session)
                .unwrap()
                .clone(),
        )
    };
    let bytes = vec![42; MAX_FILE_CHUNK_BYTES + 10];
    let digest: String = Sha256::digest(&bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let allocated = crate::web::outbound_files::client_file_transfer_start(
        axum::extract::State(state.clone()),
        axum::Extension(session),
        axum::Json(crate::domain::state::FileTransferStartInput {
            client_transfer_id: "client-binary".to_string(),
            file_name: "test.bin".to_string(),
            mime_type: "application/octet-stream".to_string(),
            content_sha256: digest,
            size: bytes.len() as u64,
            caption: String::new(),
        }),
    )
    .await
    .unwrap()
    .0;
    let path = format!(
        "/api/client/files/transfers/{}/chunks/0",
        allocated.transfer_id
    );
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(
        axum::serve(
            listener,
            build_router(state.clone()).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .into_future(),
    );
    for route in ["/health", "/assets/app.js", "/bootstrap", &path] {
        assert_eq!(
            request_with_headers(address, "GET", route, "Host: foreign.example\r\n", &[])
                .await
                .0,
            403
        );
        let foreign_origin = format!("Host: {address}\r\nOrigin: http://foreign.example\r\n");
        assert_eq!(
            request_with_headers(address, "GET", route, &foreign_origin, &[])
                .await
                .0,
            403
        );
    }
    let trusted = format!("Host: {address}\r\n");
    assert_eq!(
        request_with_headers(address, "GET", "/health", &trusted, &[])
            .await
            .0,
        200
    );
    assert_eq!(
        request(
            address,
            &path,
            "x-secure-comms-client-instance: test-window\r\n",
            "application/octet-stream",
            &bytes
        )
        .await
        .0,
        401
    );
    assert_eq!(
        request(
            address,
            &path,
            &other_auth,
            "application/octet-stream",
            &bytes
        )
        .await
        .0,
        403
    );
    assert_eq!(
        request(address, &path, &auth, "application/json", &bytes)
            .await
            .0,
        400
    );
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &[])
            .await
            .0,
        400
    );
    assert_eq!(
        request(
            address,
            &path,
            &auth,
            "application/octet-stream",
            &bytes[..10]
        )
        .await
        .0,
        400
    );
    assert_eq!(
        request(
            address,
            &path,
            &auth,
            "application/octet-stream",
            &vec![42; 2 * MAX_FILE_CHUNK_BYTES + 1]
        )
        .await
        .0,
        413
    );
    let guard = state.outbound_file_lock.lock().await;
    let pending_path = path.clone();
    let pending_auth = auth.clone();
    let pending_bytes = bytes.clone();
    let pending = tokio::spawn(async move {
        request(
            address,
            &pending_path,
            &pending_auth,
            "application/octet-stream",
            &pending_bytes,
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !state.read_inner().outbound_file_transfers[&allocated.transfer_id].batch_in_flight {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &bytes)
            .await
            .0,
        400
    );
    drop(guard);
    assert_eq!(pending.await.unwrap().0, 200);
    assert!(!state.read_inner().outbound_file_transfers[&allocated.transfer_id].batch_in_flight);
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &bytes)
            .await
            .0,
        200
    );
    // Revocation while the request waits for another transfer's disk work must
    // also fail closed, and the request's lease must still be released.
    let guard = state.outbound_file_lock.lock().await;
    let pending_path = path.clone();
    let pending_auth = auth.clone();
    let pending_bytes = bytes.clone();
    let pending = tokio::spawn(async move {
        request(
            address,
            &pending_path,
            &pending_auth,
            "application/octet-stream",
            &pending_bytes,
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(5), async {
        while !state.read_inner().outbound_file_transfers[&allocated.transfer_id].batch_in_flight {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    state.write_inner().settings.peer.verified = false;
    drop(guard);
    assert_eq!(pending.await.unwrap().0, 403);
    assert!(!state.read_inner().outbound_file_transfers[&allocated.transfer_id].batch_in_flight);
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &bytes)
            .await
            .0,
        403
    );
    server.abort();
    state.capsule.close().await;
    tokio::fs::remove_dir_all(root).await.unwrap();
}
