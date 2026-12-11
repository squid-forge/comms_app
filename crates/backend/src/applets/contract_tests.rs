//! Executable drift gate between Rust serializers and the peer JSON Schema.

use super::{chat, file_transfer, iroh_media};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use std::{fs, path::Path};

fn protocol_validator() -> jsonschema::Validator {
    let path = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../schemas/protocol.schema.json");
    let schema: Value = serde_json::from_slice(&fs::read(path).expect("read protocol schema"))
        .expect("parse protocol schema");
    jsonschema::validator_for(&schema).expect("compile protocol schema")
}

fn file_chunk() -> file_transfer::FileChunkInput {
    file_transfer::FileChunkInput {
        transfer_id: "file-contract".to_string(),
        file_name: "contract.bin".to_string(),
        mime_type: "application/octet-stream".to_string(),
        caption: "schema fixture".to_string(),
        content_sha256: "0".repeat(64),
        total_chunks: 1,
        index: 0,
        data_base64: URL_SAFE_NO_PAD.encode([1_u8]),
    }
}

fn media_control() -> iroh_media::MediaControl {
    iroh_media::MediaControl {
        version: iroh_media::PROTOCOL_VERSION,
        session_id: "media-contract".to_string(),
        stream: iroh_media::MediaStreamKind::Control,
        event: iroh_media::MediaControlEvent::Caption,
        state: None,
        error: None,
        caption: Some(iroh_media::MediaCaption {
            sequence: 1,
            text: "Contract caption".to_string(),
            language: "en".to_string(),
        }),
        signal: None,
    }
}

fn media_packet() -> iroh_media::MediaPacket {
    iroh_media::MediaPacket {
        version: iroh_media::PROTOCOL_VERSION,
        session_id: "media-contract".to_string(),
        media_epoch: 1,
        stream: iroh_media::MediaStreamKind::Muxed,
        packet_id: "packet-contract".to_string(),
        sequence: 0,
        chunk_index: 0,
        chunk_count: 1,
        timestamp_ms: 1,
        duration_ms: 1_000,
        mime_type: "video/webm".to_string(),
        standalone: true,
        data_base64: URL_SAFE_NO_PAD.encode([1_u8]),
    }
}

fn native_frame_packet() -> iroh_media::MediaPacket {
    iroh_media::MediaPacket {
        mime_type: "image/jpeg".to_string(),
        packet_id: "native-frame-contract".to_string(),
        duration_ms: 125,
        ..media_packet()
    }
}

#[test]
fn rust_peer_serializers_match_the_authoritative_schema() {
    let chunk = file_chunk();
    let packet = media_packet();
    let fixtures = vec![
        chat::payload_with_reply_and_client_id(
            "hello".to_string(),
            Some("msg-contract"),
            Some("client-contract"),
        ),
        chat::delete_payload("msg-contract".to_string()),
        chat::conversation_clear_payload(),
        chat::file_delete_payload("file-contract".to_string()),
        chat::file_note_payload("file-contract".to_string(), "note".to_string()),
        file_transfer::offer_payload(&chunk, Some("client-file-contract")),
        file_transfer::chunk_payload(&chunk),
        file_transfer::chunk_batch_payload(&file_transfer::FileChunkBatchInput {
            chunks: vec![chunk],
        }),
        file_transfer::control_payload(&file_transfer::FileTransferControl {
            transfer_id: "file-contract".to_string(),
            paused: true,
        }),
        file_transfer::status_payload(&file_transfer::FileTransferStatus {
            transfer_id: "file-contract".to_string(),
            content_sha256: "0".repeat(64),
            total_chunks: 2,
            received_chunks: 2,
            complete: true,
        }),
        file_transfer::status_query_payload(&file_transfer::FileStatusQuery {
            transfer_id: "file-contract".to_string(),
        }),
        iroh_media::payload(media_control()),
        iroh_media::packet_payload(packet.clone()),
        iroh_media::packet_batch_payload(iroh_media::IrohMediaPacketBatchInput {
            packets: vec![packet],
        }),
        iroh_media::packet_payload(native_frame_packet()),
        super::pq::contract_offer_payload(),
    ];
    let validator = protocol_validator();
    for fixture in fixtures {
        let kind = fixture
            .get("kind")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let errors = validator
            .iter_errors(&fixture)
            .map(|error| error.to_string())
            .collect::<Vec<_>>();
        assert!(errors.is_empty(), "{kind} drifted from schema: {errors:?}");
    }
}

#[test]
fn schema_rejects_unknown_fields_and_caption_shape_drift() {
    let validator = protocol_validator();
    let mut unknown = chat::conversation_clear_payload();
    unknown["unexpected"] = json!(true);
    assert!(!validator.is_valid(&unknown));

    let mut caption = iroh_media::payload(media_control());
    caption["control"]
        .as_object_mut()
        .unwrap()
        .remove("caption");
    assert!(!validator.is_valid(&caption));
}
