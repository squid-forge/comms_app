//! File-allocation / outbound-transfer acknowledgement unit tests.
//!
//! Separated from `handlers.rs` (via `#[path]`) to keep the request handlers
//! focused on production routing and validation.

use super::*;
use std::collections::HashSet;

fn allocation() -> OutboundFileTransfer {
    OutboundFileTransfer {
        owner_session_id: "session-a".to_string(),
        client_transfer_id: "client-file-a".to_string(),
        pairing_id: "pair-a".to_string(),
        file_name: "example.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        content_sha256: "0".repeat(64),
        size: (applets::file_transfer::MAX_FILE_CHUNK_BYTES + 10) as u64,
        total_chunks: 2,
        caption: Some("caption".to_string()),
        last_activity_at_unix: 1,
        offer_sent: false,
        spooled: true,
        consent_confirmed_until: None,
        batch_in_flight: false,
        paused_locally: false,
        paused_by_peer: false,
        acknowledged_indices: HashSet::new(),
        acknowledged_bytes: 0,
    }
}

fn first_chunk() -> applets::file_transfer::FileChunkInput {
    applets::file_transfer::FileChunkInput {
        transfer_id: "file-a".to_string(),
        file_name: "example.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        caption: "caption".to_string(),
        content_sha256: "0".repeat(64),
        total_chunks: 2,
        index: 0,
        data_base64: String::new(),
    }
}

fn acknowledgement(
    received_chunks: usize,
    complete: bool,
) -> applets::file_transfer::FileResumeEntry {
    applets::file_transfer::FileResumeEntry {
        transfer_id: "file-a".to_string(),
        file_name: "example.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        caption: "caption".to_string(),
        content_sha256: "0".repeat(64),
        total_chunks: 2,
        received_chunks,
        complete,
        paused: false,
        path: None,
        storage_mode: "ephemeralEncrypted".to_string(),
        saved_path: None,
        saved_storage_mode: None,
        direction: None,
    }
}

#[test]
fn outbound_batches_must_match_allocation_owner_metadata_and_exact_size() {
    let transfer = allocation();
    let first = first_chunk();
    assert!(
        validate_outbound_file_batch(
            &transfer,
            "session-a",
            "pair-a",
            &first,
            &[(0, applets::file_transfer::MAX_FILE_CHUNK_BYTES), (1, 10)],
        )
        .is_ok()
    );
    assert!(
        validate_outbound_file_batch(
            &transfer,
            "session-b",
            "pair-a",
            &first,
            &[(0, applets::file_transfer::MAX_FILE_CHUNK_BYTES)],
        )
        .is_err()
    );
    assert!(
        validate_outbound_file_batch(&transfer, "session-a", "pair-a", &first, &[(1, 9)],).is_err()
    );
    let mut mismatched_commitment = first;
    mismatched_commitment.content_sha256 = "1".repeat(64);
    assert!(
        validate_outbound_file_batch(
            &transfer,
            "session-a",
            "pair-a",
            &mismatched_commitment,
            &[(0, applets::file_transfer::MAX_FILE_CHUNK_BYTES)],
        )
        .is_err()
    );
}

#[test]
fn incomplete_durable_outbound_transfers_survive_ttl_pruning() {
    let mut inner = InnerState::new(Default::default());
    let mut expired = allocation();
    expired.last_activity_at_unix = 1;
    let mut active = allocation();
    active.last_activity_at_unix = OUTBOUND_FILE_TRANSFER_TTL_SECONDS + 1;
    let mut unapproved = allocation();
    unapproved.spooled = false;
    inner
        .outbound_file_transfers
        .insert("expired".to_string(), expired);
    inner
        .outbound_file_transfers
        .insert("active".to_string(), active);
    inner
        .outbound_file_transfers
        .insert("unapproved".to_string(), unapproved);

    prune_outbound_file_transfers(&mut inner, OUTBOUND_FILE_TRANSFER_TTL_SECONDS + 2);

    assert!(inner.outbound_file_transfers.contains_key("expired"));
    assert!(inner.outbound_file_transfers.contains_key("active"));
    assert!(!inner.outbound_file_transfers.contains_key("unapproved"));

    let completed = inner
        .outbound_file_transfers
        .get_mut("expired")
        .expect("durable allocation should remain");
    completed.acknowledged_indices = [0, 1].into_iter().collect();
    completed.acknowledged_bytes = completed.size;
    prune_outbound_file_transfers(&mut inner, OUTBOUND_FILE_TRANSFER_TTL_SECONDS + 2);
    assert!(!inner.outbound_file_transfers.contains_key("expired"));
}

#[test]
fn malformed_allocations_cannot_underflow_final_chunk_size() {
    let mut transfer = allocation();
    let mut first = first_chunk();
    transfer.total_chunks = 3;
    first.total_chunks = 3;

    assert!(
        validate_outbound_file_batch(&transfer, "session-a", "pair-a", &first, &[(2, 10)],)
            .is_err()
    );
}

#[test]
fn receiver_acknowledgement_is_validated_before_local_progress_mutates() {
    let first = first_chunk();
    assert!(
        validate_peer_file_acknowledgement(
            &first,
            &[(0, applets::file_transfer::MAX_FILE_CHUNK_BYTES)],
            &acknowledgement(1, false),
        )
        .is_ok()
    );
    assert!(
        validate_peer_file_acknowledgement(
            &first,
            &[(0, applets::file_transfer::MAX_FILE_CHUNK_BYTES), (1, 10)],
            &acknowledgement(1, false),
        )
        .is_err()
    );
    assert!(
        validate_peer_file_acknowledgement(
            &first,
            &[(0, applets::file_transfer::MAX_FILE_CHUNK_BYTES)],
            &acknowledgement(2, false),
        )
        .is_err()
    );
}

#[test]
fn final_acknowledgement_updates_the_persisted_offer_idempotently() {
    let mut messages = vec![PeerMessageEntry {
        message_id: "file-offer-file-a".to_string(),
        direction: "sent".to_string(),
        received_at: "2026-07-15T00:00:00Z".to_string(),
        pairing_id: "pair-a".to_string(),
        from_peer_id: "sender-a".to_string(),
        from_display_name: "Sender".to_string(),
        payload: json!({
            "kind": "file_offer",
            "transferId": "file-a",
            "complete": false,
        }),
    }];

    let (completed, changed) =
        crate::transport::payload::mark_file_offer_completed(&mut messages, "file-a", 3, 100)
            .unwrap();
    assert!(changed);
    assert_eq!(completed.payload["complete"], true);
    assert_eq!(completed.payload["receivedChunks"], 3);
    assert_eq!(completed.payload["size"], 100);

    let (_, changed_again) =
        crate::transport::payload::mark_file_offer_completed(&mut messages, "file-a", 3, 100)
            .unwrap();
    assert!(!changed_again);
}
