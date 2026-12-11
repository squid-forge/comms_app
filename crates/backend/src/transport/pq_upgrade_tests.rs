//! Post-quantum upgrade exchange tests: full offer/confirm round trip over
//! the local capsule transport, envelope version binding, and stale-confirm
//! handling.

use serde_json::{Value, json};
use tempfile::TempDir;

use super::*;
use crate::applets::crypto::{
    ENVELOPE_VERSION_CLASSICAL, ENVELOPE_VERSION_HYBRID, derive_invite_pairing, encrypt_payload,
};
use crate::domain::config::{CliOptions, PeerSettings};
use crate::domain::state::AppState;
use crate::transport::capsule::{CapsuleTransport, encode_endpoint_addr};
use crate::transport::peer_ingress::start_capsule_accept_loop;
use zeroize::Zeroizing;

async fn fixture(root: &std::path::Path, label: &str) -> AppState {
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

/// Wire both fixtures as verified peers advertising `pq_offer`, returning
/// `(initiator, responder)` in the deterministic role order
/// `should_initiate` computes from the identity public keys.
fn link<'a>(left: &'a AppState, right: &'a AppState) -> (&'a AppState, &'a AppState) {
    let pair = derive_invite_pairing("pq-upgrade-a", "pq-upgrade-b").unwrap();
    let pairing_id = pair.pairing_id.clone();
    let left_identity = left.read_inner().identity_keypair.public_identity();
    let right_identity = right.read_inner().identity_keypair.public_identity();
    let (initiator, responder) = if left_identity.public_key < right_identity.public_key {
        (left, right)
    } else {
        (right, left)
    };
    let responder_identity = responder.read_inner().identity_keypair.public_identity();
    let initiator_identity = initiator.read_inner().identity_keypair.public_identity();

    let capabilities = Some(vec![PQ_OFFER_KIND.to_string()]);
    for (state, peer_identity, peer_invite, label, remote) in [
        (
            initiator,
            &responder_identity,
            "pq-upgrade-b",
            "Peer",
            responder,
        ),
        (
            responder,
            &initiator_identity,
            "pq-upgrade-a",
            "Peer",
            initiator,
        ),
    ] {
        let peer = PeerSettings {
            label: label.into(),
            capsule_addr: encode_endpoint_addr(&remote.capsule.endpoint().addr()).unwrap(),
            peer_invite_key: peer_invite.into(),
            peer_identity_public_key: peer_identity.public_key.clone(),
            peer_identity_fingerprint: peer_identity.fingerprint.clone(),
            pairing_id: pairing_id.clone(),
            verified: true,
            peer_capabilities: capabilities.clone(),
            ..Default::default()
        };
        let mut inner = state.write_inner();
        inner.settings.peer.pairing_id.clone_from(&pairing_id);
        inner
            .settings
            .peer
            .capsule_addr
            .clone_from(&peer.capsule_addr);
        inner.settings.peer.verified = true;
        inner
            .settings
            .peer
            .peer_capabilities
            .clone_from(&capabilities);
        inner.settings.peer.peer_identity_public_key = peer_identity.public_key.clone();
        inner.relationships.insert("contact".into(), peer);
        inner.allowed_pairing_ids.insert(pairing_id.clone());
        inner.pairings.insert(pairing_id.clone(), pair.clone());
        inner.pairing = Some(pair.clone());
    }
    (initiator, responder)
}

fn pairing_id(state: &AppState) -> String {
    state.read_inner().settings.peer.pairing_id.clone()
}

#[tokio::test]
async fn offer_and_confirm_upgrade_both_sides_to_one_hybrid_key() {
    let root = TempDir::new().unwrap();
    let left = fixture(root.path(), "left").await;
    let right = fixture(root.path(), "right").await;
    let (initiator, responder) = link(&left, &right);
    let ingress = start_capsule_accept_loop(responder.clone());
    let id = pairing_id(initiator);

    run_upgrade(initiator, &id).await;

    let initiator_pairing = initiator
        .read_inner()
        .pairings
        .get(&id)
        .cloned()
        .expect("the initiator keeps its pairing material");
    let responder_pairing = responder
        .read_inner()
        .pairings
        .get(&id)
        .cloned()
        .expect("the responder keeps its pairing material");
    let initiator_hybrid = initiator_pairing
        .hybrid_secret()
        .expect("the initiator installs the hybrid key after the confirm")
        .clone();
    let responder_hybrid = responder_pairing
        .hybrid_secret()
        .expect("the responder installs the hybrid key at confirm time")
        .clone();
    assert_eq!(
        initiator_hybrid.as_ref(),
        responder_hybrid.as_ref(),
        "both sides must derive the same hybrid envelope key"
    );
    assert_ne!(
        initiator_hybrid.as_ref(),
        initiator_pairing.secret(),
        "the hybrid key must differ from the classical pairing secret"
    );

    // The initiator saw the confirm, so its outbound envelopes upgrade
    // immediately; the responder waits for proof of possession.
    assert_eq!(
        initiator_pairing.active_secret().1,
        ENVELOPE_VERSION_HYBRID,
        "the initiator may send hybrid envelopes right after the confirm"
    );
    assert_eq!(
        responder_pairing.active_secret().1,
        ENVELOPE_VERSION_CLASSICAL,
        "the responder keeps classical sends until the peer proves the key"
    );

    left.capsule.close().await;
    right.capsule.close().await;
    ingress.await.unwrap();
    tokio::fs::remove_dir_all(root.path()).await.unwrap();
}

#[tokio::test]
async fn hybrid_envelope_round_trip_and_version_downgrade_rejection() {
    let root = TempDir::new().unwrap();
    let state = fixture(root.path(), "solo").await;
    let mut material = derive_invite_pairing("hybrid-round-a", "hybrid-round-b").unwrap();
    material.install_hybrid(Zeroizing::new([3u8; 32]));
    material.enable_hybrid_sends();

    let envelope = material
        .encrypt_payload("peer-a", "Alice", json!({ "kind": "chat", "body": "hi" }))
        .expect("hybrid envelope encrypts");
    assert_eq!(
        envelope.get("version"),
        Some(&Value::from(ENVELOPE_VERSION_HYBRID)),
        "upgraded sends must carry the hybrid envelope version"
    );
    assert_eq!(
        material.decrypt_payload(&envelope).expect("round trip")["body"],
        json!("hi")
    );

    // Forging a classical version over hybrid ciphertext must fail: the
    // version is bound into the AAD.
    let mut downgraded = envelope.clone();
    downgraded["version"] = Value::from(ENVELOPE_VERSION_CLASSICAL);
    assert!(
        material.decrypt_payload(&downgraded).is_err(),
        "a stripped version field must never reinterpret an envelope"
    );

    // Classical envelopes still decrypt under the base secret after upgrade.
    let classical = encrypt_payload(
        &material.pairing_id,
        material.secret(),
        "peer-a",
        "Alice",
        json!({ "kind": "chat", "body": "old" }),
    )
    .unwrap();
    assert_eq!(
        material.decrypt_payload(&classical).unwrap()["body"],
        json!("old")
    );
    state.capsule.close().await;
    tokio::fs::remove_dir_all(root.path()).await.unwrap();
}

#[tokio::test]
async fn stale_confirms_are_rejected_and_cached_confirms_are_stable() {
    let root = TempDir::new().unwrap();
    let left = fixture(root.path(), "left").await;
    let right = fixture(root.path(), "right").await;
    let (initiator, responder) = link(&left, &right);
    let id = pairing_id(initiator);

    let key = PqOfferKey::generate();
    let offer_id = "offer-1".to_string();
    let offer = offer_payload(&offer_id, key.public_key());
    // Register the pending offer exactly as `run_upgrade` would.
    initiator
        .pq_exchanges
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .pending
        .insert(
            id.clone(),
            PendingOffer {
                offer_id: offer_id.clone(),
                key,
                attempted_at: now(),
            },
        );
    let first = respond_offer(responder, &id, &offer)
        .await
        .expect("the first offer is answered");
    let second = respond_offer(responder, &id, &offer)
        .await
        .expect("a duplicate offer is answered idempotently");
    assert_eq!(
        first["pqConfirm"]["kemCiphertext"], second["pqConfirm"]["kemCiphertext"],
        "a retried offer must receive the identical confirm"
    );

    let confirm = &first["pqConfirm"];
    assert!(
        accept_confirm(initiator, &id, "some-other-offer", confirm)
            .await
            .is_err(),
        "a confirm for a superseded offer must not install key material"
    );
    assert!(
        accept_confirm(initiator, &id, &offer_id, confirm)
            .await
            .is_ok(),
        "the matching confirm installs the hybrid key"
    );
    assert!(
        accept_confirm(initiator, &id, &offer_id, confirm)
            .await
            .is_err(),
        "a confirm without a pending offer is rejected"
    );
    assert!(
        respond_offer(responder, &id, &json!({ "kind": PQ_OFFER_KIND }))
            .await
            .is_err(),
        "malformed offers are rejected before any encapsulation"
    );

    left.capsule.close().await;
    right.capsule.close().await;
    tokio::fs::remove_dir_all(root.path()).await.unwrap();
}

#[tokio::test]
async fn peers_without_the_capability_never_start_an_exchange() {
    let root = TempDir::new().unwrap();
    let left = fixture(root.path(), "left").await;
    let right = fixture(root.path(), "right").await;
    let (initiator, _responder) = link(&left, &right);
    {
        let mut inner = initiator.write_inner();
        inner.settings.peer.peer_capabilities = Some(vec!["chat".to_string()]);
        for peer in inner.relationships.values_mut() {
            peer.peer_capabilities = Some(vec!["chat".to_string()]);
        }
    }
    let id = pairing_id(initiator);
    assert!(
        !should_initiate(&initiator.read_inner(), &id),
        "a peer that never advertised pq_offer must be left on classical keys"
    );
    run_upgrade(initiator, &id).await;
    assert!(
        initiator
            .read_inner()
            .pairings
            .get(&id)
            .and_then(|pairing| pairing.hybrid_secret())
            .is_none(),
        "no hybrid key may exist without a capability advertisement"
    );
    tokio::fs::remove_dir_all(root.path()).await.unwrap();
}
