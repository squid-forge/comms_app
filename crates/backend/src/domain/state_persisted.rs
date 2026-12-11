//! Serialized projection of application state.
//!
//! Keeping this mapping separate prevents the live-state module from mixing
//! persistence compatibility details into its runtime state machines.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, VecDeque};
use zeroize::Zeroizing;

use super::{InnerState, PERSISTED_STATE_SCHEMA, PeerMessageEntry, SessionRecord};
use crate::domain::config::{ContactSettings, HybridConfirm, PeerSettings, StorageSettings};
use crate::domain::storage::is_conversation_message;

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PersistedAppState {
    pub(super) schema: u32,
    pub(super) instance_id: String,
    pub(super) client_invite_key: String,
    pub(super) identity_secret_key: Zeroizing<String>,
    pub(super) capsule_secret_key: Zeroizing<String>,
    pub(super) storage_key: String,
    #[serde(default)]
    pub(super) receive_cache_generation: String,
    pub(super) display_name: String,
    #[serde(default = "legacy_identity_is_configured")]
    pub(super) identity_configured: bool,
    pub(super) storage: StorageSettings,
    peer: PersistedPeerSettings,
    /// Schema-v1 stored only `peer`. The default keeps those profiles
    /// loadable while newer profiles retain every relationship credential.
    #[serde(default)]
    relationships: Vec<PersistedPeerSettings>,
    #[serde(default)]
    pub(super) contacts: Vec<ContactSettings>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) groups: Vec<crate::domain::groups::Group>,
    #[serde(default)]
    pub(super) peer_messages: HashMap<String, Vec<PeerMessageEntry>>,
    // Sessions, their hash key, and the auth epoch are persisted so a host-scoped
    // session survives a backend restart. Only keyed token hashes are stored.
    #[serde(default)]
    pub(super) sessions: HashMap<String, SessionRecord>,
    #[serde(default)]
    pub(super) session_hash_key: String,
    #[serde(default)]
    pub(super) auth_epoch: u64,
    // Replay tombstones are scoped to the exact derived pairing. Persisting the
    // bounded insertion order keeps captured durable envelopes from becoming
    // valid again after an otherwise clean process restart.
    #[serde(default)]
    pub(super) replay_pairing_id: String,
    /// New multi-contact snapshots store relationship-scoped replay hashes and
    /// the complete set of pairings they cover. `replay_pairing_id` remains as
    /// a schema-v1 migration source for older unscoped envelope IDs.
    #[serde(default)]
    pub(super) replay_pairing_ids: Vec<String>,
    #[serde(default)]
    pub(super) seen_peer_envelope_order: VecDeque<String>,
    #[serde(default)]
    pub(super) seen_peer_envelope_recorded_at_unix: VecDeque<i64>,
}

impl PersistedAppState {
    pub(super) fn from_inner(inner: &InnerState, capsule_secret_key: Zeroizing<String>) -> Self {
        let peer_messages = inner
            .peer_messages
            .iter()
            .filter(|(pairing_id, _)| inner.allowed_pairing_ids.contains(*pairing_id))
            .map(|(pairing_id, messages)| {
                (
                    pairing_id.clone(),
                    messages
                        .iter()
                        .filter(|message| is_conversation_message(message))
                        .cloned()
                        .collect(),
                )
            })
            .collect();
        let mut replay_pairing_ids = inner
            .allowed_pairing_ids
            .iter()
            .cloned()
            .collect::<Vec<_>>();
        replay_pairing_ids.sort();
        Self {
            schema: PERSISTED_STATE_SCHEMA,
            instance_id: inner.instance_id.clone(),
            client_invite_key: inner.client_invite_key.clone(),
            identity_secret_key: inner.identity_keypair.secret_key_base64(),
            capsule_secret_key,
            storage_key: URL_SAFE_NO_PAD.encode(inner.ephemeral_storage_key.as_ref()),
            receive_cache_generation: inner.receive_cache_generation.clone(),
            display_name: inner.client_identity.display_name.clone(),
            identity_configured: inner.settings.identity_configured,
            storage: inner.settings.storage.clone(),
            peer: PersistedPeerSettings::from(&inner.settings.peer),
            relationships: inner
                .relationships
                .values()
                .map(|peer| {
                    if peer.relationship_id == inner.settings.peer.relationship_id {
                        PersistedPeerSettings::from(&inner.settings.peer)
                    } else {
                        PersistedPeerSettings::from(peer)
                    }
                })
                .collect(),
            contacts: inner.settings.contacts.clone(),
            groups: inner.groups.clone(),
            peer_messages,
            sessions: inner.sessions.clone(),
            session_hash_key: URL_SAFE_NO_PAD.encode(inner.session_hash_key.as_ref()),
            auth_epoch: inner.auth_epoch,
            replay_pairing_id: (!inner.settings.peer.pairing_id.is_empty())
                .then(|| inner.settings.peer.pairing_id.clone())
                .or_else(|| inner.allowed_pairing_ids.iter().next().cloned())
                .unwrap_or_default(),
            replay_pairing_ids,
            seen_peer_envelope_order: inner.seen_peer_envelope_order.clone(),
            seen_peer_envelope_recorded_at_unix: inner.seen_peer_envelope_recorded_at_unix.clone(),
        }
    }

    pub(super) fn take_peer_settings(&mut self) -> PeerSettings {
        std::mem::take(&mut self.peer).into_peer_settings()
    }

    pub(super) fn take_relationships(&mut self) -> Vec<PeerSettings> {
        std::mem::take(&mut self.relationships)
            .into_iter()
            .map(PersistedPeerSettings::into_peer_settings)
            .collect()
    }

    pub(super) fn take_replay_tombstones(&mut self) -> PersistedReplayTombstones {
        PersistedReplayTombstones {
            pairing_id: std::mem::take(&mut self.replay_pairing_id),
            pairing_ids: std::mem::take(&mut self.replay_pairing_ids),
            envelope_order: std::mem::take(&mut self.seen_peer_envelope_order),
            recorded_at_unix: std::mem::take(&mut self.seen_peer_envelope_recorded_at_unix),
        }
    }
}

fn legacy_identity_is_configured() -> bool {
    true
}

pub(super) struct PersistedReplayTombstones {
    pairing_id: String,
    pairing_ids: Vec<String>,
    envelope_order: VecDeque<String>,
    recorded_at_unix: VecDeque<i64>,
}

impl PersistedReplayTombstones {
    pub(super) fn restore_into(self, inner: &mut InnerState) {
        let scoped_snapshot = !self.pairing_ids.is_empty();
        if scoped_snapshot {
            if !self
                .pairing_ids
                .iter()
                .any(|pairing_id| inner.allowed_pairing_ids.contains(pairing_id))
            {
                return;
            }
        } else if self.pairing_id.is_empty()
            || !inner.allowed_pairing_ids.contains(&self.pairing_id)
        {
            return;
        }
        let restored_at_unix = time::OffsetDateTime::now_utc().unix_timestamp();
        for (index, envelope_id) in self.envelope_order.into_iter().enumerate() {
            if crate::applets::chat::valid_reference(&envelope_id, 160) {
                let replay_id = if scoped_snapshot {
                    envelope_id
                } else {
                    // Preserve schema-v1 replay protection by converting the
                    // previously raw envelope ID into the new pairing scope.
                    super::replay_tombstone_id(&self.pairing_id, &envelope_id)
                };
                let recorded_at_unix = self
                    .recorded_at_unix
                    .get(index)
                    .copied()
                    .unwrap_or(restored_at_unix)
                    // A clock jump at write time must not wedge replay
                    // capacity until wall time catches up with a future
                    // timestamp.
                    .min(restored_at_unix);
                if !inner.record_peer_envelope_at(replay_id, recorded_at_unix) {
                    break;
                }
            }
        }
    }
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedPeerSettings {
    label: String,
    capsule_addr: String,
    peer_invite_key: String,
    peer_identity_public_key: String,
    peer_identity_fingerprint: String,
    #[serde(default)]
    local_invite_key: String,
    #[serde(default)]
    verified: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    peer_capabilities: Option<Vec<String>>,
    #[serde(default)]
    pairing_hybrid_secret: String,
    #[serde(default)]
    pairing_hybrid_pairing_id: String,
    #[serde(default)]
    pairing_hybrid_ready: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pairing_hybrid_confirm: Option<HybridConfirm>,
}

impl From<&PeerSettings> for PersistedPeerSettings {
    fn from(peer: &PeerSettings) -> Self {
        Self {
            label: peer.label.clone(),
            capsule_addr: peer.capsule_addr.clone(),
            peer_invite_key: peer.peer_invite_key.clone(),
            peer_identity_public_key: peer.peer_identity_public_key.clone(),
            peer_identity_fingerprint: peer.peer_identity_fingerprint.clone(),
            local_invite_key: peer.local_invite_key.clone(),
            verified: peer.verified,
            peer_capabilities: peer.peer_capabilities.clone(),
            pairing_hybrid_secret: peer.pairing_hybrid_secret.clone(),
            pairing_hybrid_pairing_id: peer.pairing_hybrid_pairing_id.clone(),
            pairing_hybrid_ready: peer.pairing_hybrid_ready,
            pairing_hybrid_confirm: peer.pairing_hybrid_confirm.clone(),
        }
    }
}

impl PersistedPeerSettings {
    fn into_peer_settings(self) -> PeerSettings {
        PeerSettings {
            label: self.label,
            capsule_addr: self.capsule_addr,
            peer_invite_key: self.peer_invite_key,
            peer_identity_public_key: self.peer_identity_public_key,
            peer_identity_fingerprint: self.peer_identity_fingerprint,
            local_invite_key: self.local_invite_key,
            relationship_id: String::new(),
            pairing_id: String::new(),
            verified: self.verified,
            peer_capabilities: self.peer_capabilities,
            pairing_hybrid_secret: self.pairing_hybrid_secret,
            pairing_hybrid_pairing_id: self.pairing_hybrid_pairing_id,
            pairing_hybrid_ready: self.pairing_hybrid_ready,
            pairing_hybrid_confirm: self.pairing_hybrid_confirm,
        }
    }
}
