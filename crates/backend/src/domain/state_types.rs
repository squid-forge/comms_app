//! State-owned records and serialized API boundary types.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

use super::FileSettings;
use crate::{
    applets::file_transfer::FileResumeEntry,
    domain::{config::*, identity::PublicIdentity},
    transport::capsule::CapsuleSettings,
};

#[derive(Debug, Clone)]
pub(crate) struct OutboundFileTransfer {
    pub(crate) owner_session_id: String,
    pub(crate) client_transfer_id: String,
    pub(crate) pairing_id: String,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
    pub(crate) content_sha256: String,
    pub(crate) size: u64,
    pub(crate) total_chunks: usize,
    pub(crate) caption: Option<String>,
    pub(crate) last_activity_at_unix: i64,
    pub(crate) offer_sent: bool,
    pub(crate) spooled: bool,
    pub(crate) consent_confirmed_until: Option<std::time::Instant>,
    pub(crate) batch_in_flight: bool,
    pub(crate) paused_locally: bool,
    pub(crate) paused_by_peer: bool,
    pub(crate) acknowledged_indices: HashSet<usize>,
    pub(crate) acknowledged_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SessionRecord {
    pub(crate) session_id: String,
    pub(crate) role: Role,
    pub(crate) issued_at_unix: i64,
    pub(crate) last_seen_at_unix: i64,
    pub(crate) idle_expires_at_unix: i64,
    pub(crate) absolute_expires_at_unix: i64,
    pub(crate) auth_epoch: u64,
    #[serde(default)]
    pub(crate) request_proof_hash: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaControlDirection {
    Local,
    Remote,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum MediaSessionPhase {
    Draft,
    Inviting,
    Incoming,
    Connected,
}

#[derive(Debug, Clone)]
pub(crate) struct ActiveMediaSession {
    pub(crate) session_id: String,
    pub(crate) pairing_id: String,
    pub(crate) phase: MediaSessionPhase,
    pub(crate) owner_client_instance_id: Option<String>,
    pub(crate) local_publishing: bool,
    pub(crate) remote_publishing: bool,
    pub(crate) local_media_epoch: u64,
    pub(crate) remote_media_epoch: u64,
    pub(crate) local_caption_sequence: u64,
    pub(crate) remote_caption_sequence: u64,
    pub(crate) revision: u64,
}

/// One ringing presentation request awaiting a local answer. Several of these
/// can be pending at once, one per caller.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaIncomingInvite {
    pub(crate) session_id: String,
    pub(crate) pairing_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaSessionStateResponse {
    pub(crate) active: bool,
    pub(crate) session_id: Option<String>,
    pub(crate) call_state: String,
    pub(crate) accepted: bool,
    pub(crate) local_publishing: bool,
    pub(crate) remote_publishing: bool,
    pub(crate) local_media_epoch: u64,
    pub(crate) remote_media_epoch: u64,
    pub(crate) owner: bool,
    pub(crate) incoming: Vec<MediaIncomingInvite>,
}

impl MediaSessionStateResponse {
    pub(super) fn idle() -> Self {
        Self {
            active: false,
            session_id: None,
            call_state: "idle".to_string(),
            accepted: false,
            local_publishing: false,
            remote_publishing: false,
            local_media_epoch: 0,
            remote_media_epoch: 0,
            owner: false,
            incoming: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) enum Role {
    Client,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BootSummary {
    pub(crate) base_url: String,
    pub(crate) urls: Vec<String>,
    pub(crate) client_url: String,
    pub(crate) bootstrap_url: Option<String>,
    pub(crate) instance_id: String,
    pub(crate) identity: PublicIdentity,
    pub(crate) capsule: CapsuleSettings,
    pub(crate) storage: StorageSettings,
    pub(crate) client: ClientBootSummary,
    pub(crate) file_dir: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BootCredentials {
    pub(crate) base_url: String,
    pub(crate) client_url: String,
    pub(crate) bootstrap_url: Option<String>,
    pub(crate) instance_id: String,
}

impl From<&BootSummary> for BootCredentials {
    fn from(summary: &BootSummary) -> Self {
        Self {
            base_url: summary.base_url.clone(),
            client_url: summary.client_url.clone(),
            bootstrap_url: summary.bootstrap_url.clone(),
            instance_id: summary.instance_id.clone(),
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ClientBootSummary {
    pub(crate) display_name: String,
    pub(crate) invite_key: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BootstrapResponse {
    pub(crate) settings: Settings,
    pub(crate) files: FileSettings,
    pub(crate) protocol: ProtocolConfig,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HandshakeLinkResponse {
    pub(crate) handshake_link: String,
    pub(crate) relay_ready: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProtocolConfig {
    pub(crate) file: FileProtocolConfig,
    pub(crate) media: MediaProtocolConfig,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileProtocolConfig {
    pub(crate) chunk_bytes: usize,
    pub(crate) batch_chunks: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaProtocolConfig {
    pub(crate) packet_bytes: usize,
    pub(crate) batch_packets: usize,
    pub(crate) recorder_slice_ms: u32,
    pub(crate) max_pending_blobs: usize,
    pub(crate) max_partial_packets: usize,
    pub(crate) max_remote_queue: usize,
    pub(crate) qualities: Vec<MediaQualityConfig>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaQualityConfig {
    pub(crate) quality: &'static str,
    pub(crate) resolution: &'static str,
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) fps: u32,
    pub(crate) video_bitrate: u32,
    pub(crate) audio_bitrate: u32,
}

#[derive(Debug, Clone)]
pub(crate) struct ClientIdentity {
    pub(crate) client_id: String,
    pub(crate) display_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct DisplayNameUpdate {
    pub(crate) display_name: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PeerLinkInput {
    pub(crate) link: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ActivePeerInput {
    pub(crate) relationship_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PeerVerificationInput {
    pub(crate) pairing_id: String,
    pub(crate) verified: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerMessageEntry {
    pub(crate) message_id: String,
    pub(crate) direction: String,
    pub(crate) received_at: String,
    pub(crate) pairing_id: String,
    pub(crate) from_peer_id: String,
    pub(crate) from_display_name: String,
    pub(crate) payload: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PeerEnvelopeInput {
    pub(crate) pairing_id: String,
    pub(crate) envelope: Value,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveConversationInput {
    pub(crate) pairing_id: Option<String>,
    pub(crate) storage_mode: String,
    pub(crate) gpg_recipient: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MediaSessionResponse {
    pub(crate) session_id: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) struct WsEvent {
    #[serde(rename = "type")]
    pub(crate) event_type: String,
    /// Explicit transfer direction for `file_transfer` events. The payload
    /// always describes the receiver's inbound state; the label keeps
    /// direction-scoped reconciliation exact when both directions share an id.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) direction: Option<&'static str>,
    #[serde(rename = "pairingId", skip_serializing_if = "Option::is_none")]
    pub(crate) pairing_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) settings: Option<Settings>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) message: Option<PeerMessageEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) transfer: Option<FileResumeEntry>,
}
