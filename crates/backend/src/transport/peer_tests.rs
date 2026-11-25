use super::{mark_inbound_file_offer_progress, validate_secure_envelope_metadata};
use crate::applets::{
    file_transfer::{
        FileChunkBatchInput, FileChunkInput, FileResumeEntry, FileTransferControl,
        chunk_batch_payload, chunk_payload, control_payload, offer_payload,
    },
    iroh_media::{
        IrohMediaPacketBatchInput, MediaPacket, MediaStreamKind, PROTOCOL_VERSION,
        packet_batch_payload,
    },
};
use crate::domain::state::{InnerState, PeerMessageEntry};
use crate::transport::payload::canonical_inbound_payload;
use serde_json::json;

#[test]
fn inbound_file_offer_progress_is_mirrored_into_received_history() {
    let mut inner = InnerState::new(crate::domain::config::StorageSettings::default());
    inner
        .peer_messages
        .entry("pair-a".to_string())
        .or_default()
        .push(PeerMessageEntry {
            message_id: "env-offer".to_string(),
            direction: "received".to_string(),
            received_at: "2026-01-01T00:00:00Z".to_string(),
            pairing_id: "pair-a".to_string(),
            from_peer_id: "peer-a".to_string(),
            from_display_name: "Peer A".to_string(),
            payload: offer_payload(
                &FileChunkInput {
                    transfer_id: "file-a".to_string(),
                    file_name: "report.pdf".to_string(),
                    mime_type: "application/pdf".to_string(),
                    caption: String::new(),
                    content_sha256: "a".repeat(64),
                    total_chunks: 4,
                    index: 0,
                    data_base64: String::new(),
                },
                None,
            ),
        });
    let progress = |received: usize, complete: bool| FileResumeEntry {
        transfer_id: "file-a".to_string(),
        file_name: "report.pdf".to_string(),
        mime_type: "application/pdf".to_string(),
        caption: String::new(),
        content_sha256: "a".repeat(64),
        total_chunks: 4,
        received_chunks: received,
        complete,
        paused: false,
        path: None,
        storage_mode: "ephemeralEncrypted".to_string(),
        saved_path: None,
        saved_storage_mode: None,
        direction: None,
    };

    let partial = mark_inbound_file_offer_progress(&mut inner, "pair-a", &progress(2, false))
        .expect("partial progress should update the offer");
    assert_eq!(partial.payload["receivedChunks"], json!(2));
    assert_eq!(partial.payload["complete"], json!(false));
    assert!(
        mark_inbound_file_offer_progress(&mut inner, "pair-a", &progress(2, false)).is_none(),
        "unchanged progress must not rebroadcast"
    );

    let completed = mark_inbound_file_offer_progress(&mut inner, "pair-a", &progress(4, true))
        .expect("completion should update the offer");
    assert_eq!(completed.payload["receivedChunks"], json!(4));
    assert_eq!(completed.payload["complete"], json!(true));
    assert!(completed.payload.get("completedAt").is_some());
    assert!(
        mark_inbound_file_offer_progress(&mut inner, "pair-b", &progress(4, true)).is_none(),
        "other pairings are untouched"
    );
}

#[test]
fn secure_envelope_metadata_must_match_outer_pairing() {
    let envelope = json!({
        "version": 2,
        "kind": "secure",
        "pairingId": "pair-a",
        "envelopeId": "env-1",
        "fromPeerId": "peer-a",
        "fromDisplayName": "Peer A",
        "sentAt": "2026-01-01T00:00:00Z",
    });
    assert!(validate_secure_envelope_metadata(&envelope, "pair-a").is_ok());
    assert!(validate_secure_envelope_metadata(&envelope, "pair-b").is_err());
    for invalid_id in ["env with spaces", "env/with/slashes", "env-💣"] {
        let mut invalid = envelope.clone();
        invalid["envelopeId"] = json!(invalid_id);
        assert!(validate_secure_envelope_metadata(&invalid, "pair-a").is_err());
    }
}

#[test]
fn replay_tombstones_are_scoped_to_the_authenticated_pairing() {
    let first = crate::domain::state::replay_tombstone_id("pair-a", "env-shared");
    let second = crate::domain::state::replay_tombstone_id("pair-b", "env-shared");
    assert_ne!(first, second);
    assert_eq!(
        first,
        crate::domain::state::replay_tombstone_id("pair-a", "env-shared")
    );
}

#[test]
fn valid_outer_pairing_cannot_authorize_ciphertext_from_another_key() {
    let active_secret = [41u8; 32];
    let foreign_secret = [42u8; 32];
    let envelope = crate::applets::crypto::encrypt_payload(
        "pair-active",
        &foreign_secret,
        "peer-a",
        "Peer A",
        json!({ "kind": "chat", "body": "cross relationship" }),
    )
    .expect("foreign envelope should be well formed");

    assert!(validate_secure_envelope_metadata(&envelope, "pair-active").is_ok());
    assert!(
        crate::applets::crypto::decrypt_payload(&active_secret, &envelope).is_err(),
        "matching public pairing metadata must not bypass the active relationship key",
    );
}

#[test]
fn outbound_file_and_media_payloads_are_accepted_by_the_inbound_parser() {
    let chunk = FileChunkInput {
        transfer_id: "transfer-a".to_string(),
        file_name: "example.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        caption: String::new(),
        content_sha256: "0".repeat(64),
        total_chunks: 1,
        index: 0,
        data_base64: "eA".to_string(),
    };
    assert!(canonical_inbound_payload(&offer_payload(&chunk, None)).is_ok());
    assert!(
        canonical_inbound_payload(&control_payload(&FileTransferControl {
            transfer_id: "transfer-a".to_string(),
            paused: true,
        }))
        .is_ok()
    );
    assert!(
        canonical_inbound_payload(&crate::applets::file_transfer::status_payload(
            &crate::applets::file_transfer::FileTransferStatus {
                transfer_id: "transfer-a".to_string(),
                content_sha256: "0".repeat(64),
                total_chunks: 1,
                received_chunks: 1,
                complete: true,
            }
        ))
        .is_ok()
    );
    let (canonical, batch) = canonical_inbound_payload(&chunk_payload(&chunk)).unwrap();
    assert_eq!(canonical, serde_json::json!({ "kind": "file_chunk" }));
    assert!(batch.is_some());
    assert!(
        canonical_inbound_payload(&chunk_batch_payload(&FileChunkBatchInput {
            chunks: vec![chunk],
        }))
        .is_ok()
    );

    let media_payload = packet_batch_payload(IrohMediaPacketBatchInput {
        packets: vec![MediaPacket {
            version: PROTOCOL_VERSION,
            session_id: "media-session".to_string(),
            media_epoch: 1,
            stream: MediaStreamKind::Video,
            packet_id: "packet-a".to_string(),
            sequence: 1,
            chunk_index: 0,
            chunk_count: 1,
            timestamp_ms: 1,
            duration_ms: 1,
            mime_type: "video/webm;codecs=vp8".to_string(),
            standalone: true,
            data_base64: "eA".to_string(),
        }],
    });
    assert!(canonical_inbound_payload(&media_payload).is_ok());

    let mut invalid_media_payload = media_payload;
    invalid_media_payload["packets"][0]["mimeType"] = json!("video/webm-malicious");
    assert!(canonical_inbound_payload(&invalid_media_payload).is_err());
}

#[test]
fn inbound_batch_payloads_still_reject_unknown_outer_fields() {
    let mut payload = chunk_batch_payload(&FileChunkBatchInput {
        chunks: vec![FileChunkInput {
            transfer_id: "transfer-a".to_string(),
            file_name: "example.bin".to_string(),
            mime_type: "application/octet-stream".to_string(),
            caption: String::new(),
            content_sha256: "0".repeat(64),
            total_chunks: 1,
            index: 0,
            data_base64: "eA".to_string(),
        }],
    });
    payload["unexpected"] = json!(true);
    assert!(canonical_inbound_payload(&payload).is_err());
}

#[test]
fn inbound_chat_delete_canonicalizes_and_rejects_malformed_targets() {
    use crate::applets::chat::delete_payload;
    assert!(canonical_inbound_payload(&delete_payload("env-target".to_string())).is_ok());
    // Unknown fields are rejected because ChatDeleteInput denies unknown fields.
    let mut payload = delete_payload("env-target".to_string());
    payload["unexpected"] = json!(true);
    assert!(canonical_inbound_payload(&payload).is_err());
    // A missing messageId cannot satisfy the required field.
    let mut missing = delete_payload("env-target".to_string());
    missing
        .as_object_mut()
        .expect("delete payload is an object")
        .remove("messageId");
    assert!(canonical_inbound_payload(&missing).is_err());
}

#[test]
fn inbound_file_delete_and_file_note_canonicalize() {
    use crate::applets::chat::{file_delete_payload, file_note_payload};
    assert!(canonical_inbound_payload(&file_delete_payload("tx-1".to_string())).is_ok());
    assert!(
        canonical_inbound_payload(&file_note_payload("tx-1".to_string(), "hi".to_string())).is_ok()
    );

    let mut rogue_delete = file_delete_payload("tx-1".to_string());
    rogue_delete["unexpected"] = json!(true);
    assert!(canonical_inbound_payload(&rogue_delete).is_err());

    let mut rogue_note = file_note_payload("tx-1".to_string(), "hi".to_string());
    rogue_note["unexpected"] = json!(true);
    assert!(canonical_inbound_payload(&rogue_note).is_err());

    assert!(canonical_inbound_payload(&file_delete_payload("../tx".to_string())).is_err());
    assert!(
        canonical_inbound_payload(&file_note_payload("tx-1".to_string(), "   ".to_string()))
            .is_err()
    );
}

#[test]
fn inbound_conversation_clear_has_no_client_selected_scope() {
    use crate::applets::chat::conversation_clear_payload;
    assert!(canonical_inbound_payload(&conversation_clear_payload()).is_ok());

    let mut rogue = conversation_clear_payload();
    rogue["pairingId"] = json!("different-peer");
    assert!(canonical_inbound_payload(&rogue).is_err());
}

#[test]
fn inbound_chat_reply_canonicalizes_and_bounds_reply_target() {
    use crate::applets::chat::payload_with_reply;
    assert!(
        canonical_inbound_payload(&payload_with_reply("hi".to_string(), Some("msg-1"))).is_ok()
    );
    // An empty reply_to is accepted (treated as no reply).
    assert!(canonical_inbound_payload(&payload_with_reply("hi".to_string(), Some(""))).is_ok());
    // An over-long reply target is rejected.
    let long_target = "x".repeat(161);
    assert!(
        canonical_inbound_payload(&payload_with_reply(
            "hi".to_string(),
            Some(long_target.as_str())
        ))
        .is_err()
    );
    assert!(
        canonical_inbound_payload(&payload_with_reply("hi".to_string(), Some("../message")))
            .is_err()
    );
}
