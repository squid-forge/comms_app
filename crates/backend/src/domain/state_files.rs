//! File API request/response contracts kept separate from the state machine.

use serde::{Deserialize, Serialize};

use super::FileProtocolConfig;
use super::{InnerState, OutboundFileTransfer, PeerMessageEntry};
use crate::applets::file_transfer::{FileResumeEntry, OutboundSpoolEntry};
use crate::support::util::format_time;
use time::OffsetDateTime;

pub(crate) fn restore_outbound_spool(inner: &mut InnerState, spool: OutboundSpoolEntry) {
    let metadata = spool.metadata;
    if metadata.pairing_id != inner.settings.peer.pairing_id
        || spool.acknowledged_indices.len() == metadata.total_chunks
    {
        return;
    }
    if spool.offer_sent {
        let messages = inner
            .peer_messages
            .entry(metadata.pairing_id.clone())
            .or_default();
        let message_id = format!("file-offer-{}", metadata.transfer_id);
        if !messages
            .iter()
            .any(|message| message.message_id == message_id)
        {
            messages.push(PeerMessageEntry {
                message_id,
                direction: "sent".to_string(),
                received_at: format_time(OffsetDateTime::now_utc()),
                pairing_id: metadata.pairing_id.clone(),
                from_peer_id: inner.client_identity.client_id.clone(),
                from_display_name: inner.client_identity.display_name.clone(),
                payload: serde_json::json!({
                    "kind": "file_offer",
                    "clientTransferId": metadata.client_transfer_id.clone(),
                    "transferId": metadata.transfer_id.clone(),
                    "fileName": metadata.file_name.clone(),
                    "mimeType": metadata.mime_type.clone(),
                    "caption": metadata.caption.clone(),
                    "contentSha256": metadata.content_sha256.clone(),
                    "totalChunks": metadata.total_chunks,
                    "receivedChunks": spool.acknowledged_indices.len(),
                    "size": metadata.size,
                    "complete": false,
                }),
            });
        }
    }
    inner.outbound_file_transfers.insert(
        metadata.transfer_id,
        OutboundFileTransfer {
            // Browser sessions can rotate across a native app restart. The
            // first authenticated local client to resume reclaims this lease.
            owner_session_id: String::new(),
            client_transfer_id: metadata.client_transfer_id,
            pairing_id: metadata.pairing_id,
            file_name: metadata.file_name,
            mime_type: metadata.mime_type,
            content_sha256: metadata.content_sha256,
            size: metadata.size,
            total_chunks: metadata.total_chunks,
            caption: Some(metadata.caption),
            last_activity_at_unix: OffsetDateTime::now_utc().unix_timestamp(),
            offer_sent: spool.offer_sent,
            spooled: true,
            consent_confirmed_until: None,
            batch_in_flight: false,
            paused_locally: spool.paused,
            paused_by_peer: spool.paused_by_peer,
            acknowledged_indices: spool.acknowledged_indices,
            acknowledged_bytes: spool.acknowledged_bytes,
        },
    );
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileSettings {
    pub(crate) save_dir: Option<String>,
    pub(crate) cache_dir: Option<String>,
    pub(crate) saved_dir: Option<String>,
    pub(crate) resumes: Vec<FileResumeEntry>,
    pub(crate) outgoing_resumes: Vec<OutboundFileResumeEntry>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OutboundFileResumeEntry {
    pub(crate) transfer_id: String,
    pub(crate) client_transfer_id: String,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
    pub(crate) caption: String,
    pub(crate) content_sha256: String,
    pub(crate) total_chunks: usize,
    pub(crate) staged_chunks: usize,
    pub(crate) received_chunks: usize,
    pub(crate) total_bytes: u64,
    pub(crate) acknowledged_bytes: u64,
    pub(crate) complete: bool,
    pub(crate) paused: bool,
    pub(crate) paused_by_peer: bool,
    pub(crate) outgoing: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveFileInput {
    pub(crate) transfer_id: String,
    pub(crate) storage_mode: String,
    pub(crate) gpg_recipient: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileTransferStartInput {
    pub(crate) client_transfer_id: String,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
    pub(crate) content_sha256: String,
    pub(crate) size: u64,
    #[serde(default)]
    pub(crate) caption: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileTransferStartResponse {
    pub(crate) transfer_id: String,
    pub(crate) protocol: FileProtocolConfig,
    pub(crate) staged_chunks: usize,
    pub(crate) resumed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileTransferDeliverInput {
    pub(crate) transfer_id: String,
}

impl From<OutboundSpoolEntry> for OutboundFileResumeEntry {
    fn from(entry: OutboundSpoolEntry) -> Self {
        Self {
            transfer_id: entry.metadata.transfer_id,
            client_transfer_id: entry.metadata.client_transfer_id,
            file_name: entry.metadata.file_name,
            mime_type: entry.metadata.mime_type,
            caption: entry.metadata.caption,
            content_sha256: entry.metadata.content_sha256,
            total_chunks: entry.metadata.total_chunks,
            staged_chunks: entry.staged_chunks,
            received_chunks: entry.acknowledged_indices.len(),
            total_bytes: entry.metadata.size,
            acknowledged_bytes: entry.acknowledged_bytes,
            complete: entry.acknowledged_indices.len() == entry.metadata.total_chunks,
            paused: entry.paused,
            paused_by_peer: entry.paused_by_peer,
            outgoing: true,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::applets::file_transfer::OutboundSpoolMetadata;

    #[test]
    fn resume_json_preserves_each_durable_pause_owner() {
        for (paused, paused_by_peer) in [(false, false), (true, false), (false, true), (true, true)]
        {
            let entry = OutboundFileResumeEntry::from(OutboundSpoolEntry {
                metadata: OutboundSpoolMetadata {
                    transfer_id: "file-paused".to_string(),
                    client_transfer_id: "client-file-paused".to_string(),
                    owner_session_id: "owner".to_string(),
                    pairing_id: "pair".to_string(),
                    file_name: "file.bin".to_string(),
                    mime_type: "application/octet-stream".to_string(),
                    caption: String::new(),
                    content_sha256: "0".repeat(64),
                    size: 10,
                    total_chunks: 1,
                },
                staged_chunks: 1,
                acknowledged_indices: Default::default(),
                acknowledged_bytes: 0,
                content_verified: true,
                offer_sent: true,
                paused,
                paused_by_peer,
            });
            let json = serde_json::to_value(entry).unwrap();
            assert_eq!(json["paused"], paused);
            assert_eq!(json["pausedByPeer"], paused_by_peer);
            assert_eq!(json["outgoing"], true);
        }
    }
}
