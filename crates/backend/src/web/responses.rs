//! Typed success contracts for local action endpoints.
//!
//! Payload bodies remain flexible where the peer protocol requires them, but
//! every HTTP success response has a concrete owner and stable field names.

use serde::Serialize;

use crate::domain::state::PeerMessageEntry;
use crate::transport::peer::PeerDeliveryResponse;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MessageSendResponse {
    #[serde(flatten)]
    pub(crate) delivery: PeerDeliveryResponse,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<PeerMessageEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) persisted: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) persistence_warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeleteForBothResponse {
    pub(crate) deleted: bool,
    pub(crate) peer_deleted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) persistence_warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ConversationClearResponse {
    pub(crate) cleared: bool,
    pub(crate) scope: &'static str,
    pub(crate) pairing_retained: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) peer_cleared: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) persistence_warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileNoteResponse {
    pub(crate) attached: bool,
    pub(crate) peer_attached: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) persistence_warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutboundTransferStatus {
    pub(crate) transfer_id: String,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
    pub(crate) caption: String,
    pub(crate) content_sha256: String,
    pub(crate) total_chunks: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) staged_chunks: Option<usize>,
    pub(crate) received_chunks: usize,
    pub(crate) complete: bool,
    pub(crate) outgoing: bool,
    pub(crate) total_bytes: u64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileStageResponse {
    pub(crate) staged: bool,
    pub(crate) transfer: OutboundTransferStatus,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DeliveredFileResponse {
    #[serde(flatten)]
    pub(crate) delivery: PeerDeliveryResponse,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<PeerMessageEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) persistence_warning: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PendingFileDeliveryResponse {
    pub(crate) transfer: OutboundTransferStatus,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum FileDeliveryResponse {
    Delivered(Box<DeliveredFileResponse>),
    Pending(PendingFileDeliveryResponse),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalFileControlResponse {
    pub(crate) accepted: bool,
    pub(crate) local_only: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileTransferStatusResponse {
    pub(crate) transfer_id: String,
    pub(crate) queried: bool,
    pub(crate) complete: bool,
    pub(crate) received_chunks: usize,
    pub(crate) total_chunks: usize,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum FileControlResponse {
    Peer(Box<PeerDeliveryResponse>),
    Local(LocalFileControlResponse),
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveConversationResponse {
    pub(crate) saved: bool,
    pub(crate) path: String,
    pub(crate) storage_mode: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaveFileResponse {
    pub(crate) saved: bool,
    pub(crate) complete: bool,
    pub(crate) transfer_id: String,
    pub(crate) received_chunks: usize,
    pub(crate) total_chunks: usize,
    pub(crate) storage_mode: String,
    pub(crate) download_url: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LocalMediaControlResponse {
    pub(crate) accepted: bool,
    pub(crate) peer_notified: bool,
    pub(crate) warning: String,
}

#[derive(Debug, Serialize)]
#[serde(untagged)]
pub(crate) enum MediaControlResponse {
    Peer(Box<PeerDeliveryResponse>),
    Local(LocalMediaControlResponse),
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::applets::file_transfer::FileResumeEntry;

    fn delivery() -> PeerDeliveryResponse {
        PeerDeliveryResponse {
            file_consent: None,
            pq_confirm: None,
            accepted: true,
            pairing_id: "pairing-1".to_string(),
            envelope_id: Some("envelope-1".to_string()),
            transfer: None,
        }
    }

    #[test]
    fn peer_delivery_contract_keeps_null_transfer() {
        assert_eq!(
            serde_json::to_value(delivery()).unwrap(),
            json!({
                "accepted": true,
                "pairingId": "pairing-1",
                "envelopeId": "envelope-1",
                "transfer": null,
            })
        );
    }

    #[test]
    fn optional_action_fields_are_omitted_until_the_action_owns_them() {
        let response = MessageSendResponse {
            delivery: delivery(),
            message: None,
            persisted: None,
            persistence_warning: Some("retry locally".to_string()),
        };
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "accepted": true,
                "pairingId": "pairing-1",
                "envelopeId": "envelope-1",
                "transfer": null,
                "persistenceWarning": "retry locally",
            })
        );
    }

    #[test]
    fn pending_delivery_does_not_claim_a_new_peer_send() {
        let response = FileDeliveryResponse::Pending(PendingFileDeliveryResponse {
            transfer: OutboundTransferStatus {
                transfer_id: "transfer-1".to_string(),
                file_name: "file.bin".to_string(),
                mime_type: "application/octet-stream".to_string(),
                caption: String::new(),
                content_sha256: "a".repeat(64),
                total_chunks: 2,
                staged_chunks: None,
                received_chunks: 2,
                complete: true,
                outgoing: true,
                total_bytes: 8,
            },
        });
        let value = serde_json::to_value(response).unwrap();
        assert_eq!(value["transfer"]["complete"], true);
        assert!(value.get("accepted").is_none());
        assert!(value["transfer"].get("stagedChunks").is_none());
    }

    #[test]
    fn peer_notified_is_explicit_on_local_privacy_fallback() {
        let response = MediaControlResponse::Local(LocalMediaControlResponse {
            accepted: true,
            peer_notified: false,
            warning: "peer notification failed".to_string(),
        });
        assert_eq!(
            serde_json::to_value(response).unwrap(),
            json!({
                "accepted": true,
                "peerNotified": false,
                "warning": "peer notification failed",
            })
        );
    }

    #[test]
    fn file_resume_variant_remains_available_to_delivered_responses() {
        let response = DeliveredFileResponse {
            delivery: PeerDeliveryResponse {
                file_consent: None,
                pq_confirm: None,
                accepted: true,
                pairing_id: "pairing-1".to_string(),
                envelope_id: Some("envelope-1".to_string()),
                transfer: Some(FileResumeEntry {
                    transfer_id: "transfer-1".to_string(),
                    file_name: "file.bin".to_string(),
                    mime_type: "application/octet-stream".to_string(),
                    caption: String::new(),
                    content_sha256: "a".repeat(64),
                    total_chunks: 1,
                    received_chunks: 1,
                    complete: true,
                    paused: false,
                    path: None,
                    storage_mode: "ephemeralEncrypted".to_string(),
                    saved_path: None,
                    saved_storage_mode: None,
                    direction: None,
                }),
            },
            message: None,
            persistence_warning: None,
        };
        assert_eq!(
            serde_json::to_value(response).unwrap()["transfer"]["transferId"],
            "transfer-1"
        );
    }
}
