use super::*;
use crate::applets::file_transfer::{
    FileChunkBatchInput, FileChunkInput, ReceiveCacheUsage, offer_payload,
};
use crate::domain::config::StorageSettings;
use crate::domain::state::{InnerState, OutboundFileTransfer, PeerMessageEntry};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use zeroize::Zeroizing;

fn cache() -> ReceiveCacheContext {
    ReceiveCacheContext {
        key: Zeroizing::new([11; 32]),
        pairing_id: "pair-recovery".to_string(),
        generation: "generation-recovery".to_string(),
    }
}

fn digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

const CHUNK: u64 = applets::file_transfer::MAX_FILE_CHUNK_BYTES as u64;

fn outbound_transfer(transfer_id: &str, total_chunks: usize, size: u64) -> OutboundFileTransfer {
    OutboundFileTransfer {
        owner_session_id: String::new(),
        client_transfer_id: format!("client-{transfer_id}"),
        pairing_id: "pair-recovery".to_string(),
        file_name: "archive.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        content_sha256: digest(b"recovery"),
        size,
        total_chunks,
        caption: Some(String::new()),
        last_activity_at_unix: 1,
        offer_sent: true,
        spooled: true,
        consent_confirmed_until: None,
        batch_in_flight: false,
        paused_locally: false,
        paused_by_peer: false,
        acknowledged_indices: HashSet::new(),
        acknowledged_bytes: 0,
    }
}

fn sent_offer(transfer_id: &str, total_chunks: usize) -> PeerMessageEntry {
    PeerMessageEntry {
        message_id: format!("file-offer-{transfer_id}"),
        direction: "sent".to_string(),
        received_at: "2026-01-01T00:00:00Z".to_string(),
        pairing_id: "pair-recovery".to_string(),
        from_peer_id: "client-sender".to_string(),
        from_display_name: "Sender".to_string(),
        payload: json!({
            "kind": "file_offer",
            "transferId": transfer_id,
            "contentSha256": digest(b"recovery"),
            "totalChunks": total_chunks,
            "receivedChunks": 0,
            "complete": false,
        }),
    }
}

fn received_offer(transfer_id: &str, total_chunks: usize) -> PeerMessageEntry {
    PeerMessageEntry {
        message_id: format!("env-offer-{transfer_id}"),
        direction: "received".to_string(),
        received_at: "2026-01-01T00:00:00Z".to_string(),
        pairing_id: "pair-recovery".to_string(),
        from_peer_id: "peer-receiver".to_string(),
        from_display_name: "Receiver".to_string(),
        payload: json!({
            "kind": "file_offer",
            "transferId": transfer_id,
            "fileName": "archive.bin",
            "mimeType": "application/octet-stream",
            "caption": "",
            "contentSha256": digest(b"recovery"),
            "totalChunks": total_chunks,
            "receivedChunks": 0,
            "complete": false,
        }),
    }
}

fn completion_status(transfer_id: &str, total_chunks: usize) -> FileTransferStatus {
    FileTransferStatus {
        transfer_id: transfer_id.to_string(),
        content_sha256: digest(b"recovery"),
        total_chunks,
        received_chunks: total_chunks,
        complete: true,
    }
}

fn chunk_input(transfer_id: &str, index: usize, total_chunks: usize) -> FileChunkInput {
    FileChunkInput {
        transfer_id: transfer_id.to_string(),
        file_name: "archive.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        caption: String::new(),
        content_sha256: digest(b"recovery"),
        total_chunks,
        index,
        data_base64: URL_SAFE_NO_PAD.encode(b"recovery"),
    }
}

fn recovery_inner() -> InnerState {
    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-recovery".to_string();
    inner
        .allowed_pairing_ids
        .insert("pair-recovery".to_string());
    inner
        .peer_messages
        .insert("pair-recovery".to_string(), Vec::new());
    inner
}

#[tokio::test]
async fn receiver_status_query_answers_from_the_durable_receive_cache() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("recovery-cache"));
    let cache = cache();
    let mut usage = ReceiveCacheUsage::default();
    applets::file_transfer::persist_chunk_batch(
        Some(root.as_path()),
        &applets::file_transfer::ValidatedChunkBatch::new(FileChunkBatchInput {
            chunks: vec![chunk_input("file-cache", 0, 1)],
        })
        .unwrap(),
        &cache,
        &mut usage,
    )
    .await
    .unwrap();

    let mut inner = recovery_inner();
    inner
        .peer_messages
        .get_mut("pair-recovery")
        .unwrap()
        .push(received_offer("file-cache", 1));

    let entry = receiver_transfer_status(
        &inner,
        Some(root.as_path()),
        &cache,
        "pair-recovery",
        "file-cache",
    )
    .expect("cache entry should answer the query");
    assert_eq!(entry.received_chunks, 1);
    assert!(entry.complete);
    assert_eq!(entry.content_sha256, digest(b"recovery"));

    // A transfer this pairing never offered inbound stays unknown even when a
    // cache directory exists for it.
    assert!(
        receiver_transfer_status(
            &inner,
            Some(root.as_path()),
            &cache,
            "pair-recovery",
            "file-unknown",
        )
        .is_none()
    );
    // Other pairings cannot probe this pairing's transfers.
    assert!(
        receiver_transfer_status(
            &inner,
            Some(root.as_path()),
            &cache,
            "pair-other",
            "file-cache",
        )
        .is_none()
    );
    // Invalid identifiers are rejected before any disk access.
    assert!(
        receiver_transfer_status(
            &inner,
            Some(root.as_path()),
            &cache,
            "pair-recovery",
            "../file-cache",
        )
        .is_none()
    );

    std::fs::remove_dir_all(root).unwrap();
}

#[tokio::test]
async fn receiver_status_query_falls_back_to_the_mirrored_offer_after_cache_eviction() {
    let root = std::env::temp_dir().join(crate::support::util::random_id("recovery-history"));
    let cache = cache();
    let mut inner = recovery_inner();
    let mut completed_offer = received_offer("file-evicted", 3);
    completed_offer.payload["receivedChunks"] = json!(3);
    completed_offer.payload["complete"] = json!(true);
    inner
        .peer_messages
        .get_mut("pair-recovery")
        .unwrap()
        .push(completed_offer);

    let entry = receiver_transfer_status(
        &inner,
        Some(root.as_path()),
        &cache,
        "pair-recovery",
        "file-evicted",
    )
    .expect("history mirror should answer the query");
    assert!(entry.complete);
    assert_eq!(entry.received_chunks, 3);
    assert_eq!(entry.total_chunks, 3);

    // An incomplete mirror still reports its durable partial progress.
    inner
        .peer_messages
        .get_mut("pair-recovery")
        .unwrap()
        .push(received_offer("file-partial", 4));
    let partial = receiver_transfer_status(
        &inner,
        Some(root.as_path()),
        &cache,
        "pair-recovery",
        "file-partial",
    )
    .expect("incomplete mirror should answer");
    assert!(!partial.complete);
    assert_eq!(partial.received_chunks, 0);
}

#[test]
fn completion_report_validates_against_its_allocation_before_mutating() {
    let mut candidate = recovery_inner();
    candidate.outbound_file_transfers.insert(
        "file-a".to_string(),
        outbound_transfer("file-a", 2, CHUNK + 10),
    );
    candidate
        .peer_messages
        .get_mut("pair-recovery")
        .unwrap()
        .push(sent_offer("file-a", 2));

    let mut mismatched = completion_status("file-a", 2);
    mismatched.content_sha256 = "b".repeat(64);
    assert!(
        complete_outbound_candidate(&mut candidate, "pair-recovery", &mismatched).is_err(),
        "a foreign content commitment must not complete a transfer"
    );
    assert!(
        complete_outbound_candidate(
            &mut candidate,
            "pair-recovery",
            &completion_status("file-a", 3)
        )
        .is_err(),
        "a chunk-count mismatch must not complete a transfer"
    );
    assert!(
        complete_outbound_candidate(
            &mut candidate,
            "pair-recovery",
            &completion_status("file-unknown", 2)
        )
        .is_err(),
        "an unknown transfer cannot be completed"
    );
    let transfer = candidate.outbound_file_transfers.get("file-a").unwrap();
    assert!(
        transfer.acknowledged_indices.is_empty(),
        "failed reports must not mutate"
    );
}

#[test]
fn completion_report_finishes_the_allocation_and_mirrors_the_offer() {
    let mut candidate = recovery_inner();
    candidate.outbound_file_transfers.insert(
        "file-a".to_string(),
        outbound_transfer("file-a", 2, CHUNK + 10),
    );
    candidate
        .peer_messages
        .get_mut("pair-recovery")
        .unwrap()
        .push(sent_offer("file-a", 2));

    let plan = complete_outbound_candidate(
        &mut candidate,
        "pair-recovery",
        &completion_status("file-a", 2),
    )
    .expect("valid report should complete");
    assert!(!plan.in_flight);
    assert!(plan.updated_offer.is_some());
    assert!(
        !candidate.outbound_file_transfers.contains_key("file-a"),
        "a completed transfer with no delivery in flight releases its allocation"
    );
    let offer = candidate
        .peer_messages
        .get("pair-recovery")
        .unwrap()
        .iter()
        .find(|message| message.message_id == "file-offer-file-a")
        .unwrap();
    assert_eq!(offer.payload["complete"], json!(true));
    assert_eq!(offer.payload["receivedChunks"], json!(2));
}

#[test]
fn in_flight_completion_keeps_the_allocation_for_the_delivery_loop() {
    let mut candidate = recovery_inner();
    let mut in_flight = outbound_transfer("file-a", 2, CHUNK + 10);
    in_flight.batch_in_flight = true;
    candidate
        .outbound_file_transfers
        .insert("file-a".to_string(), in_flight);
    candidate
        .peer_messages
        .get_mut("pair-recovery")
        .unwrap()
        .push(sent_offer("file-a", 2));

    let plan = complete_outbound_candidate(
        &mut candidate,
        "pair-recovery",
        &completion_status("file-a", 2),
    )
    .expect("valid report should apply");
    assert!(plan.in_flight);
    let transfer = candidate
        .outbound_file_transfers
        .get("file-a")
        .expect("an in-flight delivery keeps its allocation");
    assert_eq!(transfer.acknowledged_indices.len(), 2);
    assert_eq!(transfer.acknowledged_bytes, CHUNK + 10);
}

#[test]
fn no_tab_restart_recovery_heals_the_restored_spool_state() {
    // Simulate a sender restart: the spool restores an incomplete allocation
    // and the receiver's lost-response completion arrives via the status
    // query path rather than a browser-driven delivery.
    let mut inner = recovery_inner();
    inner.settings.peer.verified = true;
    inner.settings.peer.capsule_addr = "capsule-addr".to_string();
    inner.pairing = Some(
        crate::applets::crypto::derive_invite_pairing(
            "osi_invite-local-invite-key-material",
            "osi_invite-remote-invite-key-material",
        )
        .unwrap(),
    );
    inner.pairing.as_mut().unwrap().pairing_id = "pair-recovery".to_string();
    crate::domain::state::restore_outbound_spool(
        &mut inner,
        applets::file_transfer::OutboundSpoolEntry {
            metadata: applets::file_transfer::OutboundSpoolMetadata {
                transfer_id: "file-restart".to_string(),
                client_transfer_id: "client-file-restart".to_string(),
                owner_session_id: String::new(),
                pairing_id: "pair-recovery".to_string(),
                file_name: "archive.bin".to_string(),
                mime_type: "application/octet-stream".to_string(),
                caption: String::new(),
                content_sha256: digest(b"recovery"),
                size: CHUNK + 10,
                total_chunks: 2,
            },
            staged_chunks: 2,
            acknowledged_indices: [0].into_iter().collect(),
            acknowledged_bytes: CHUNK,
            content_verified: true,
            offer_sent: true,
            paused: false,
            paused_by_peer: false,
        },
    );
    let (pairing_id, pending) =
        recoverable_outbound_transfers_locked(&inner).expect("restored transfer is recoverable");
    assert_eq!(pairing_id, "pair-recovery");
    assert_eq!(pending, vec!["file-restart".to_string()]);

    let mut candidate = inner.clone();
    complete_outbound_candidate(
        &mut candidate,
        "pair-recovery",
        &completion_status("file-restart", 2),
    )
    .expect("queried completion should heal the restored state");
    assert!(
        !candidate
            .outbound_file_transfers
            .contains_key("file-restart"),
        "healed completion releases the allocation without a browser tab"
    );
    let offer = candidate
        .peer_messages
        .get("pair-recovery")
        .unwrap()
        .iter()
        .find(|message| message.message_id == "file-offer-file-restart")
        .unwrap();
    assert_eq!(offer.payload["complete"], json!(true));
}

#[test]
fn recovery_selection_requires_offered_incomplete_transfers_of_a_verified_peer() {
    let mut inner = recovery_inner();
    assert!(
        recoverable_outbound_transfers_locked(&inner).is_none(),
        "an unverified peer cannot be queried"
    );
    inner.settings.peer.verified = true;
    inner.settings.peer.capsule_addr = "capsule-addr".to_string();
    assert!(
        recoverable_outbound_transfers_locked(&inner).is_none(),
        "no active pairing means no recovery"
    );

    inner.pairing = Some(
        crate::applets::crypto::derive_invite_pairing(
            "osi_invite-local-invite-key-material",
            "osi_invite-remote-invite-key-material",
        )
        .unwrap(),
    );
    inner.pairing.as_mut().unwrap().pairing_id = "pair-recovery".to_string();
    let mut recoverable = outbound_transfer("file-recoverable", 2, 20);
    recoverable.pairing_id = "pair-recovery".to_string();
    let mut unsent = outbound_transfer("file-unsent", 2, 20);
    unsent.offer_sent = false;
    let mut foreign = outbound_transfer("file-foreign", 2, 20);
    foreign.pairing_id = "pair-other".to_string();
    let mut complete = outbound_transfer("file-complete", 2, CHUNK + 10);
    complete.acknowledged_indices = [0, 1].into_iter().collect();
    complete.acknowledged_bytes = CHUNK + 10;
    for (id, transfer) in [
        ("file-recoverable", recoverable),
        ("file-unsent", unsent),
        ("file-foreign", foreign),
        ("file-complete", complete),
    ] {
        inner
            .outbound_file_transfers
            .insert(id.to_string(), transfer);
    }

    let (pairing_id, pending) =
        recoverable_outbound_transfers_locked(&inner).expect("verified active pairing recovers");
    assert_eq!(pairing_id, "pair-recovery");
    assert_eq!(pending, vec!["file-recoverable".to_string()]);
}

#[test]
fn queried_receiver_entry_converts_to_a_validatable_completion_report() {
    // The wire entry the receiver returns for a query must only heal when it
    // can be converted into a validated `FileTransferStatus`.
    let mut entry = resume_from_offer_history(&received_offer("file-a", 2), "file-a").unwrap();
    assert!(!entry.complete);
    entry.complete = true;
    entry.received_chunks = entry.total_chunks;
    let status = FileTransferStatus {
        transfer_id: entry.transfer_id.clone(),
        content_sha256: entry.content_sha256.clone(),
        total_chunks: entry.total_chunks,
        received_chunks: entry.received_chunks,
        complete: true,
    };
    assert!(applets::file_transfer::validate_status(&status).is_ok());
}

#[test]
fn offer_history_without_a_valid_commitment_cannot_heal() {
    let mut offer = received_offer("file-a", 2);
    offer.payload["contentSha256"] = json!("not-a-digest");
    offer.payload["complete"] = json!(true);
    let entry = resume_from_offer_history(&offer, "file-a").unwrap();
    assert!(entry.complete);
    assert_eq!(entry.content_sha256, "");
    let status = FileTransferStatus {
        transfer_id: entry.transfer_id,
        content_sha256: entry.content_sha256,
        total_chunks: entry.total_chunks,
        received_chunks: entry.received_chunks,
        complete: true,
    };
    assert!(
        applets::file_transfer::validate_status(&status).is_err(),
        "a mirrored offer without a valid commitment must not authorize completion"
    );
}

#[test]
fn status_query_payload_is_accepted_by_the_inbound_parser() {
    let payload = applets::file_transfer::status_query_payload(&FileStatusQuery {
        transfer_id: "file-a".to_string(),
    });
    let (canonical, file_batch) =
        crate::transport::payload::canonical_inbound_payload(&payload).unwrap();
    assert!(file_batch.is_none());
    assert_eq!(canonical, payload);

    let mut rogue = payload;
    rogue["unexpected"] = json!(true);
    assert!(crate::transport::payload::canonical_inbound_payload(&rogue).is_err());
    let mut missing = applets::file_transfer::status_query_payload(&FileStatusQuery {
        transfer_id: "../file-a".to_string(),
    });
    missing.as_object_mut().unwrap().remove("transferId");
    assert!(crate::transport::payload::canonical_inbound_payload(&missing).is_err());
    assert!(
        crate::transport::payload::canonical_inbound_payload(
            &applets::file_transfer::status_query_payload(&FileStatusQuery {
                transfer_id: "../file-a".to_string(),
            })
        )
        .is_err()
    );
    // The sender's own offer payload keeps canonicalizing for query tests.
    assert!(
        crate::transport::payload::canonical_inbound_payload(&offer_payload(
            &chunk_input("file-a", 0, 2),
            None
        ))
        .is_ok()
    );
}
