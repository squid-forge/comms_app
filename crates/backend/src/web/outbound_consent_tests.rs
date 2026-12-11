use super::*;
use axum::{
    body::Bytes,
    extract::Path,
    http::{HeaderMap, HeaderValue, StatusCode, header},
};
use futures_util::StreamExt;
use sha2::{Digest, Sha256};

use crate::{
    applets::crypto::derive_invite_pairing,
    domain::config::CliOptions,
    transport::{
        capsule::{CapsuleTransport, encode_endpoint_addr},
        file_consent::{ReceiveChoice, decide_incoming},
        peer_ingress::start_capsule_accept_loop,
    },
    web::{
        binary_files::upload, handlers::client_file_transfer_deliver,
        outbound_files::client_file_transfer_start, responses::FileDeliveryResponse,
    },
};

pub(in crate::web) async fn fixture(root: &std::path::Path, label: &str) -> AppState {
    let dir = root.join(label);
    tokio::fs::create_dir_all(&dir).await.unwrap();
    let mut state = AppState::new(CliOptions {
        host: "127.0.0.1".into(),
        port: 0,
        public_dir: dir.clone(),
        public_asset_hashes: None,
        state_dir: None,
        file_dir: None,
        temporary_file_root: Some(dir.clone()),
        history_export_dir: Some(dir.join("exports")),
        restore_checkpoint: false,
        restore_passphrase: None,
        storage: Default::default(),
        diagnostics_dir: None,
        instance_label: label.into(),
        native_bootstrap: false,
        android_app_private_profile: false,
        launch_browser: false,
        browser_executable: None,
    })
    .await
    .unwrap();
    state.capsule.close().await;
    state.capsule = CapsuleTransport::bind_local_test().await.unwrap();
    state
}

pub(in crate::web) fn link(state: &AppState, remote: &AppState) -> SessionRecord {
    let pairing = derive_invite_pairing("sender-consent-a", "sender-consent-b").unwrap();
    let pairing_id = pairing.pairing_id.clone();
    let mut inner = state.write_inner();
    inner.settings.peer.pairing_id.clone_from(&pairing_id);
    inner.settings.peer.verified = true;
    inner.settings.peer.peer_capabilities = Some(capabilities::supported_set());
    inner.settings.peer.capsule_addr =
        encode_endpoint_addr(&remote.capsule.endpoint().addr()).unwrap();
    let peer = inner.settings.peer.clone();
    inner.relationships.insert("contact".into(), peer);
    inner.allowed_pairing_ids.insert(pairing_id.clone());
    inner.pairings.insert(pairing_id, pairing.clone());
    inner.pairing = Some(pairing);
    let (_, _, session_id) = inner.create_session(Role::Client);
    inner
        .sessions
        .values()
        .find(|session| session.session_id == session_id)
        .unwrap()
        .clone()
}

#[tokio::test]
async fn verified_peers_exchange_only_metadata_until_the_recipient_accepts() {
    verify_peer_receive(ReceiveChoice::EncryptedCache, 1, false).await;
}

#[tokio::test]
async fn verified_peers_receive_in_memory_without_creating_receiver_cache() {
    verify_peer_receive(ReceiveChoice::SessionMemory, 1, false).await;
}

#[tokio::test]
async fn selected_destination_stages_only_after_consent_and_serves_verified_bytes() {
    verify_peer_receive(ReceiveChoice::SelectedDestination, 1, false).await;
}

#[tokio::test]
async fn interrupted_selected_destination_resumes_after_the_first_acknowledgement() {
    verify_peer_receive(ReceiveChoice::SelectedDestination, 2, true).await;
}

#[tokio::test]
#[ignore = "release workload exercises 64 MiB at the production peer ingress rate"]
async fn sustained_selected_destination_transfer_64_mib() {
    verify_peer_receive(ReceiveChoice::SelectedDestination, 64, false).await;
}

fn fixture_body(batch: usize, sustained: bool) -> Bytes {
    if !sustained {
        return Bytes::from_static(b"consent fixture");
    }
    Bytes::from(vec![
        batch as u8;
        file_transfer::MAX_FILE_BATCH_CHUNKS
            * file_transfer::MAX_FILE_CHUNK_BYTES
    ])
}

async fn verify_peer_receive(choice: ReceiveChoice, batches: usize, interrupt: bool) {
    let root = tempfile::tempdir().unwrap();
    let (sender, receiver) = tokio::join!(
        fixture(root.path(), "sender"),
        fixture(root.path(), "receiver")
    );
    for state in [&sender, &receiver] {
        assert!(state.is_temporary_profile());
        assert_eq!(
            std::fs::read_dir(state.file_dir.as_deref().unwrap())
                .unwrap()
                .count(),
            0
        );
        assert!(!state.history_export_dir.as_deref().unwrap().exists());
    }
    let session = link(&sender, &receiver);
    let recipient_session = link(&receiver, &sender);
    let mut ingress = start_capsule_accept_loop(receiver.clone());
    let sustained = batches > 1;
    let size = (fixture_body(0, sustained).len() * batches) as u64;
    let mut hash = Sha256::new();
    for batch in 0..batches {
        hash.update(fixture_body(batch, sustained));
    }
    let source_hash = hash.finalize();
    let digest: String = source_hash
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    let input = || FileTransferStartInput {
        client_transfer_id: "client-fixture".into(),
        file_name: "test.bin".into(),
        mime_type: "application/octet-stream".into(),
        content_sha256: digest.clone(),
        size,
        caption: String::new(),
    };
    {
        let mut inner = sender.write_inner();
        inner
            .relationships
            .get_mut("contact")
            .unwrap()
            .peer_capabilities = None;
        inner.settings.peer.peer_capabilities = None;
    }
    assert!(
        client_file_transfer_start(
            State(sender.clone()),
            Extension(session.clone()),
            Json(input())
        )
        .await
        .is_err()
    );
    link(&sender, &receiver);
    let Json(allocation) = client_file_transfer_start(
        State(sender.clone()),
        Extension(session.clone()),
        Json(input()),
    )
    .await
    .unwrap();
    let transfer_id = allocation.transfer_id;
    let consent = || check_outbound_consent(&sender, &session, &transfer_id);
    let deliver = || {
        client_file_transfer_deliver(
            State(sender.clone()),
            Extension(session.clone()),
            Json(FileTransferDeliverInput {
                transfer_id: transfer_id.clone(),
            }),
        )
    };
    let stage = |batch: usize| {
        upload(
            State(sender.clone()),
            Extension(session.clone()),
            Path((
                transfer_id.clone(),
                batch * file_transfer::MAX_FILE_BATCH_CHUNKS,
            )),
            HeaderMap::from_iter([(
                header::CONTENT_TYPE,
                HeaderValue::from_static("application/octet-stream"),
            )]),
            fixture_body(batch, sustained),
        )
    };
    assert_eq!(consent().await.unwrap(), FileConsentStatus::Pending);
    assert_eq!(stage(0).await.err().unwrap().status, StatusCode::FORBIDDEN);
    assert!(deliver().await.is_err());
    let cache = receiver.read_inner().receive_cache_context();
    let receiver_root = receiver.file_dir.as_deref().unwrap();
    let transfer_dir =
        file_transfer::scoped_receive_cache_dir(receiver_root, &cache).join(&transfer_id);
    assert!(!transfer_dir.exists());
    let sender_cache = sender.read_inner().receive_cache_context();
    let sender_root = sender.file_dir.as_deref().unwrap();
    assert!(file_transfer::list_outbound_spools(Some(sender_root), &sender_cache).is_empty());
    let offer_id = receiver.read_inner().peer_messages[&cache.pairing_id][0]
        .message_id
        .clone();
    let commitment = FileCommitment {
        transfer_id: transfer_id.clone(),
        content_sha256: digest,
        size,
    };
    decide_incoming(
        &receiver,
        &offer_id,
        commitment.clone(),
        ReceiveChoice::Decline,
    )
    .await
    .unwrap();
    assert_eq!(consent().await.unwrap(), FileConsentStatus::Declined);
    assert!(stage(0).await.is_err());
    assert!(!transfer_dir.exists());
    assert!(file_transfer::list_outbound_spools(Some(sender_root), &sender_cache).is_empty());
    decide_incoming(&receiver, &offer_id, commitment, choice)
        .await
        .unwrap();
    assert_eq!(consent().await.unwrap(), FileConsentStatus::Accepted);
    let expiring = Instant::now() + Duration::from_millis(500);
    sender
        .write_inner()
        .outbound_file_transfers
        .get_mut(&transfer_id)
        .unwrap()
        .consent_confirmed_until = Some(expiring);
    assert_eq!(consent().await.unwrap(), FileConsentStatus::Accepted);
    assert!(
        sender.read_inner().outbound_file_transfers[&transfer_id]
            .consent_confirmed_until
            .is_some_and(|end| end > expiring)
    );
    let workload_start = tokio::time::Instant::now();
    let chunks_per_batch = if sustained {
        file_transfer::MAX_FILE_BATCH_CHUNKS
    } else {
        1
    };
    for batch in 0..batches {
        assert_eq!(consent().await.unwrap(), FileConsentStatus::Accepted);
        let staged = stage(batch).await.unwrap().0.transfer;
        assert_eq!(staged.staged_chunks, Some((batch + 1) * chunks_per_batch));
    }
    for batch in 0..batches {
        if interrupt && batch == 1 {
            ingress.abort();
            assert!(ingress.await.unwrap_err().is_cancelled());
            let endpoint = receiver.capsule.endpoint();
            let disconnected = tokio::spawn(async move {
                while let Some(connecting) = endpoint.accept().await {
                    if let Ok(connection) = connecting.await {
                        let _streams = connection.accept_bi().await;
                        connection.close(0u32.into(), b"fixture connection lost");
                    }
                }
            });
            let failure = tokio::time::timeout(Duration::from_secs(10), deliver())
                .await
                .expect("the loopback endpoint should close each retry promptly")
                .expect_err("delivery must fail while the connection is interrupted");
            assert_eq!(failure.status, StatusCode::SERVICE_UNAVAILABLE);
            disconnected.abort();
            assert!(disconnected.await.unwrap_err().is_cancelled());

            let (spool, remaining) =
                file_transfer::outbound_spool_batch(Some(sender_root), &sender_cache, &transfer_id)
                    .await
                    .unwrap();
            assert_eq!(spool.acknowledged_indices.len(), chunks_per_batch);
            assert_eq!(remaining.chunks.first().unwrap().index, chunks_per_batch);
            let resume =
                file_transfer::find_resume_entry(Some(receiver_root), &cache, &transfer_id)
                    .unwrap();
            assert_eq!(resume.received_chunks, chunks_per_batch);
            assert!(!resume.complete);
            ingress = start_capsule_accept_loop(receiver.clone());
        }
        let expected_chunks = (batch + 1) * chunks_per_batch;
        let Json(FileDeliveryResponse::Delivered(result)) = deliver().await.unwrap() else {
            panic!("the peer did not receive the staged body");
        };
        let delivered = result.delivery.transfer.unwrap();
        assert_eq!(delivered.received_chunks, expected_chunks);
        assert_eq!(delivered.complete, batch + 1 == batches);
        if choice == ReceiveChoice::SessionMemory {
            assert_eq!(delivered.storage_mode, file_transfer::SESSION_MEMORY_MODE);
        }
    }
    assert_eq!(
        transfer_dir.exists(),
        choice != ReceiveChoice::SessionMemory
    );
    if choice == ReceiveChoice::SessionMemory {
        assert!(
            !receiver.read_inner().peer_messages[&cache.pairing_id][0].payload["complete"]
                .as_bool()
                .unwrap_or(false)
        );
    }
    if choice != ReceiveChoice::EncryptedCache {
        let response = crate::web::files::file_download(
            State(receiver.clone()),
            Extension(recipient_session.clone()),
            Path(transfer_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(response.headers()[header::CACHE_CONTROL], "no-store");
        if choice == ReceiveChoice::SessionMemory {
            assert_eq!(response.headers()[header::CONTENT_LENGTH], size.to_string());
        }
        let mut stream = response.into_body().into_data_stream();
        let mut received = 0;
        let mut hash = Sha256::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk.unwrap();
            received += chunk.len() as u64;
            assert!(received <= size);
            hash.update(chunk);
        }
        assert_eq!(received, size);
        assert_eq!(hash.finalize(), source_hash);
        if sustained {
            println!(
                "verified transfer: {received} bytes across {batches} batches in {} ms",
                workload_start.elapsed().as_millis()
            );
        }
        let _ = crate::web::files::file_remove(
            State(receiver.clone()),
            Extension(recipient_session.clone()),
            Path(transfer_id.clone()),
        )
        .await
        .unwrap();
        assert!(
            crate::web::files::file_download(
                State(receiver.clone()),
                Extension(recipient_session),
                Path(transfer_id.clone()),
            )
            .await
            .is_err()
        );
        assert!(!transfer_dir.exists());
    }
    assert!(sender.read_inner().outbound_file_transfers.is_empty());
    let temporary_dirs = [
        sender.file_dir.as_deref().unwrap().clone(),
        receiver.file_dir.as_deref().unwrap().clone(),
    ];
    sender.capsule.close().await;
    receiver.capsule.close().await;
    ingress.await.unwrap();
    drop(sender);
    drop(receiver);
    tokio::time::timeout(Duration::from_secs(3), async {
        while temporary_dirs.iter().any(|path| path.exists()) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    for label in ["sender", "receiver"] {
        assert_eq!(
            std::fs::read_dir(root.path().join(label)).unwrap().count(),
            0
        );
    }
    root.close().unwrap();
}
