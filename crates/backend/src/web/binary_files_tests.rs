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
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
};

async fn request(
    address: SocketAddr,
    path: &str,
    auth: &str,
    content_type: &str,
    body: &[u8],
) -> u16 {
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
) -> u16 {
    let socket = TcpStream::connect(address).await.unwrap();
    let mut socket = BufReader::new(socket);
    // Let middleware reject a request before the client sends an unread body.
    let expect_continue = if body.is_empty() {
        ""
    } else {
        "Expect: 100-continue\r\n"
    };
    let headers = format!(
        "{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n{expect_continue}{headers}\r\n",
        body.len()
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        socket.write_all(headers.as_bytes()).await.unwrap();
        let mut status_line = String::new();
        socket.read_line(&mut status_line).await.unwrap();
        if response_status(&status_line) == 100 {
            // The interim response ends with an empty header line.
            loop {
                status_line.clear();
                assert_ne!(socket.read_line(&mut status_line).await.unwrap(), 0);
                if status_line == "\r\n" {
                    break;
                }
            }
            socket.write_all(body).await.unwrap();
            status_line.clear();
            socket.read_line(&mut status_line).await.unwrap();
        }
        response_status(&status_line)
    })
    .await
    .unwrap()
}

fn response_status(status_line: &str) -> u16 {
    status_line
        .split_whitespace()
        .nth(1)
        .expect("expected an HTTP status line")
        .parse()
        .unwrap()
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
        temporary_file_root: None,
        history_export_dir: None,
        restore_checkpoint: false,
        restore_passphrase: None,
        storage: Default::default(),
        diagnostics_dir: None,
        instance_label: "binary-test".to_string(),
        native_bootstrap: false,
        android_app_private_profile: false,
        launch_browser: false,
        browser_executable: None,
    })
    .await
    .unwrap();
    let (auth, other_auth, session) = {
        let mut inner = state.write_inner();
        let pairing = derive_invite_pairing("test-invite-a", "test-invite-b").unwrap();
        inner.settings.peer.pairing_id = pairing.pairing_id.clone();
        inner.settings.peer.verified = true;
        inner.settings.peer.peer_capabilities =
            Some(crate::transport::capabilities::supported_set());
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
            request_with_headers(address, "GET", route, "Host: foreign.example\r\n", &[]).await,
            403
        );
        let foreign_origin = format!("Host: {address}\r\nOrigin: http://foreign.example\r\n");
        assert_eq!(
            request_with_headers(address, "GET", route, &foreign_origin, &[]).await,
            403
        );
    }
    let trusted = format!("Host: {address}\r\n");
    for route in [
        "/api/client/session/checkpoint",
        "/api/client/session/checkpoint/history?revision=demo&contact=0",
    ] {
        assert_eq!(
            request_with_headers(address, "GET", route, &trusted, &[]).await,
            401
        );
    }
    assert_eq!(
        request_with_headers(address, "GET", "/health", &trusted, &[]).await,
        200
    );
    let choice_body = br#"{"offerId":"not-an-active-offer","commitment":{"transferId":"file_consent_missing","contentSha256":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","size":1},"choice":"encryptedCache"}"#;
    let base_headers = format!(
        "Host: {address}\r\nOrigin: http://{address}\r\nContent-Type: application/json\r\n"
    );
    for (headers, expected) in [
        (base_headers.clone(), 403),
        (format!("{base_headers}{auth}"), 400),
    ] {
        assert_eq!(
            request_with_headers(
                address,
                "POST",
                "/api/client/files/receive-decision",
                &headers,
                choice_body,
            )
            .await,
            expected
        );
    }
    assert_eq!(
        request(
            address,
            &path,
            "x-secure-comms-client-instance: test-window\r\n",
            "application/octet-stream",
            &bytes
        )
        .await,
        401
    );
    {
        use crate::domain::work_budget::Work;
        let _first = state.work_budget.try_admit(Work::LocalFile).unwrap();
        let _second = state.work_budget.try_admit(Work::LocalFile).unwrap();
        // The client withholds the body unless the server sends 100 Continue.
        assert_eq!(
            request(address, &path, &auth, "application/octet-stream", &bytes).await,
            429
        );
        assert_eq!(
            request_with_headers(
                address,
                "GET",
                "/api/client/settings",
                &format!("{trusted}{auth}"),
                &[],
            )
            .await,
            200
        );
    }
    assert_eq!(
        request(
            address,
            &path,
            &other_auth,
            "application/octet-stream",
            &bytes
        )
        .await,
        403
    );
    assert_eq!(
        request(address, &path, &auth, "application/json", &bytes).await,
        400
    );
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &[]).await,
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
        .await,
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
        .await,
        413
    );
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &bytes).await,
        403
    );
    {
        let (cache, metadata) = {
            let inner = state.read_inner();
            (
                inner.receive_cache_context(),
                crate::web::outbound_consent::spool_metadata(
                    &allocated.transfer_id,
                    &inner.outbound_file_transfers[&allocated.transfer_id],
                ),
            )
        };
        crate::applets::file_transfer::create_outbound_spool(
            state.file_dir.as_deref().map(|path| path.as_path()),
            &cache,
            &metadata,
            true,
        )
        .await
        .unwrap();
        let mut inner = state.write_inner();
        let transfer = inner
            .outbound_file_transfers
            .get_mut(&allocated.transfer_id)
            .unwrap();
        transfer.offer_sent = true;
        transfer.spooled = true;
        transfer.consent_confirmed_until =
            Some(std::time::Instant::now() + Duration::from_secs(30));
    }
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
        request(address, &path, &auth, "application/octet-stream", &bytes).await,
        400
    );
    drop(guard);
    assert_eq!(pending.await.unwrap(), 200);
    assert!(!state.read_inner().outbound_file_transfers[&allocated.transfer_id].batch_in_flight);
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &bytes).await,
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
    assert_eq!(pending.await.unwrap(), 403);
    assert!(!state.read_inner().outbound_file_transfers[&allocated.transfer_id].batch_in_flight);
    assert_eq!(
        request(address, &path, &auth, "application/octet-stream", &bytes).await,
        403
    );
    let end_path = "/api/client/session/end";
    let end_origin = format!("Host: {address}\r\nOrigin: http://{address}\r\n");
    let end_without_auth = format!("{end_origin}x-secure-comms-client-instance: unknown\r\n");
    assert_eq!(
        request_with_headers(address, "POST", end_path, &end_without_auth, &[]).await,
        401,
    );
    let end_auth = format!("{end_origin}{auth}");
    assert_eq!(
        request_with_headers(address, "POST", end_path, &end_auth, &[]).await,
        204,
    );
    assert!(state.read_inner().sessions.is_empty());
    assert!(
        state
            .issue_bootstrap_url("http://127.0.0.1", "browser")
            .is_err()
    );
    assert_eq!(
        request_with_headers(
            address,
            "GET",
            "/api/client/settings",
            &format!("{trusted}{other_auth}"),
            &[],
        )
        .await,
        410,
    );
    server.abort();
    state.capsule.close().await;
    tokio::fs::remove_dir_all(root).await.unwrap();
}
