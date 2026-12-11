use super::*;
use crate::{
    applets::{
        crypto::{derive_invite_pairing, encrypt_payload},
        file_transfer::{FileChunkInput, chunk_payload, offer_payload},
    },
    domain::{config::CliOptions, state::PeerEnvelopeInput},
    support::util::random_id,
    transport::peer::accept_peer_envelope,
};
use axum::http::StatusCode;
use sha2::{Digest, Sha256};

#[tokio::test]
async fn peer_receipt_writes_only_after_the_exact_offer_is_approved() {
    let root = std::env::temp_dir().join(random_id("file-consent"));
    tokio::fs::create_dir_all(&root).await.unwrap();
    let files = root.join("files");
    let state = AppState::new(CliOptions {
        host: "127.0.0.1".into(),
        port: 0,
        public_dir: root.clone(),
        public_asset_hashes: None,
        state_dir: None,
        file_dir: Some(files.clone()),
        temporary_file_root: None,
        history_export_dir: None,
        restore_checkpoint: false,
        restore_passphrase: None,
        storage: Default::default(),
        diagnostics_dir: None,
        instance_label: "consent-test".into(),
        native_bootstrap: false,
        android_app_private_profile: false,
        launch_browser: false,
        browser_executable: None,
    })
    .await
    .unwrap();
    let pairing = derive_invite_pairing("consent-test-a", "consent-test-b").unwrap();
    let pairing_id = pairing.pairing_id.clone();
    let secret = pairing.secret_owned();
    {
        let mut inner = state.write_inner();
        inner.settings.peer.pairing_id.clone_from(&pairing_id);
        inner.settings.peer.verified = true;
        let peer = inner.settings.peer.clone();
        inner.relationships.insert("contact-a".into(), peer);
        inner.allowed_pairing_ids.insert(pairing_id.clone());
        inner.pairings.insert(pairing_id.clone(), pairing);
    }
    let seal = |payload| PeerEnvelopeInput {
        pairing_id: pairing_id.clone(),
        envelope: encrypt_payload(&pairing_id, &secret, "peer-a", "Peer A", payload).unwrap(),
    };
    let state = &state;
    let submit = |payload| accept_peer_envelope(state, seal(payload));
    let chunk = FileChunkInput {
        transfer_id: "file_consent_fixture".into(),
        file_name: "test.bin".into(),
        mime_type: "application/octet-stream".into(),
        caption: String::new(),
        content_sha256: Sha256::digest(b"aa")
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect(),
        total_chunks: 1,
        index: 0,
        data_base64: "YWE".into(),
    };
    let transfer_dir = crate::applets::file_transfer::scoped_receive_cache_dir(
        &files,
        &state.read_inner().receive_cache_context(),
    )
    .join(&chunk.transfer_id);
    let commitment = FileCommitment {
        transfer_id: chunk.transfer_id.clone(),
        content_sha256: chunk.content_sha256.clone(),
        size: 2,
    };
    let mut offer = offer_payload(&chunk, None);
    let mut legacy_chunk = chunk.clone();
    legacy_chunk.transfer_id = "file_legacy_fixture".into();
    assert!(submit(offer_payload(&legacy_chunk, None)).await.is_err());
    assert!(submit(chunk_payload(&legacy_chunk)).await.is_err());
    assert!(submit(offer.clone()).await.is_err());
    offer["size"] = json!(2);
    let mut query = serde_json::to_value(&commitment).unwrap();
    query["kind"] = json!(FILE_CONSENT_QUERY);
    assert_eq!(submit(offer.clone()).await.unwrap()["accepted"], true);
    assert_eq!(submit(offer.clone()).await.unwrap()["accepted"], true);
    assert_eq!(state.read_inner().peer_messages[&pairing_id].len(), 1);
    let offer_id = state.read_inner().peer_messages[&pairing_id][0]
        .message_id
        .clone();
    let mut changed_offer = offer;
    changed_offer["size"] = json!(3);
    assert!(submit(changed_offer).await.is_err());
    assert_eq!(
        submit(query.clone()).await.unwrap()["fileConsent"],
        "pending"
    );
    assert_eq!(
        submit(chunk_payload(&chunk)).await.unwrap_err().status,
        StatusCode::FORBIDDEN
    );
    assert!(!transfer_dir.exists());

    let mut wrong_commitment = commitment.clone();
    wrong_commitment.size = 3;
    assert!(
        decide_incoming(
            state,
            &offer_id,
            wrong_commitment,
            ReceiveChoice::EncryptedCache
        )
        .await
        .is_err()
    );
    assert!(
        decide_incoming(
            state,
            "old-offer",
            commitment.clone(),
            ReceiveChoice::EncryptedCache
        )
        .await
        .is_err()
    );
    assert_eq!(
        decide_incoming(state, &offer_id, commitment.clone(), ReceiveChoice::Decline)
            .await
            .unwrap(),
        FileConsentStatus::Declined
    );
    assert_eq!(
        submit(query.clone()).await.unwrap()["fileConsent"],
        "declined"
    );
    assert!(submit(chunk_payload(&chunk)).await.is_err());
    assert!(!transfer_dir.exists());

    assert_eq!(
        decide_incoming(state, &offer_id, commitment, ReceiveChoice::EncryptedCache)
            .await
            .unwrap(),
        FileConsentStatus::Accepted
    );
    assert_eq!(submit(query).await.unwrap()["fileConsent"], "accepted");
    {
        let inner = state.read_inner();
        let offer = &inner.peer_messages[&pairing_id][0];
        let mut projected_offer = offer.clone();
        annotate_incoming_offer(state, &inner.receive_cache_generation, &mut projected_offer)
            .unwrap();
        assert_eq!(projected_offer.payload["receiveConsent"], "accepted");
        assert!(offer.payload.get("receiveConsent").is_none());
    }
    let mut wrong_size = chunk.clone();
    wrong_size.data_base64 = "YWFh".into();
    assert_eq!(
        submit(chunk_payload(&wrong_size)).await.unwrap_err().status,
        StatusCode::BAD_REQUEST
    );
    assert!(!transfer_dir.exists());
    let response = submit(chunk_payload(&chunk)).await.unwrap();
    assert_eq!(response["transfer"]["complete"], true);
    assert!(response.get("message").is_none());
    assert!(transfer_dir.exists());
    revoke_incoming(state, &state.read_inner(), &chunk.transfer_id).unwrap();
    assert_eq!(
        submit(chunk_payload(&chunk)).await.unwrap_err().status,
        StatusCode::FORBIDDEN
    );
    state.capsule.close().await;
    tokio::fs::remove_dir_all(root).await.unwrap();
}

#[test]
fn decisions_expire_and_cannot_cross_peer_or_cache_generation() {
    let decisions = FileReceiveConsents::default();
    let now = Instant::now();
    let commitment = FileCommitment {
        transfer_id: "file_consent_fixture".into(),
        content_sha256: "a".repeat(64),
        size: 1,
    };
    decisions
        .decide(
            "peer-a",
            "generation-a",
            "offer-a",
            commitment.clone(),
            ReceiveChoice::EncryptedCache,
            now,
        )
        .unwrap();
    for (peer, generation, offer, at) in [
        ("peer-b", "generation-a", "offer-a", now),
        ("peer-a", "generation-b", "offer-a", now),
        ("peer-a", "generation-a", "offer-b", now),
        ("peer-a", "generation-a", "offer-a", now + DECISION_LIFETIME),
    ] {
        assert_eq!(
            decisions
                .status(peer, generation, offer, &commitment, at)
                .unwrap(),
            FileConsentStatus::Pending
        );
    }
}
