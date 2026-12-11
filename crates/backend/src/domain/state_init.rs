//! New-profile creation and persisted-profile restoration.

use super::*;

impl InnerState {
    pub(crate) fn new(storage: StorageSettings) -> Self {
        let instance_id = token("osi", 24);
        let display_name = random_display_name(&instance_id);

        Self {
            instance_id: instance_id.clone(),
            booted_at: OffsetDateTime::now_utc(),
            client_invite_key: token("osi_invite", 32),
            client_identity: ClientIdentity {
                client_id: format!("client-{}", &instance_id[0..8.min(instance_id.len())]),
                display_name: display_name.clone(),
            },
            identity_keypair: IdentityKeypair::generate(),
            ephemeral_storage_key: Zeroizing::new(random_key_32()),
            receive_cache_generation: token("cache", 18),
            settings: Settings {
                display_name,
                identity_configured: false,
                storage,
                peer: PeerSettings::default(),
                contacts: Vec::new(),
            },
            groups: Vec::new(),
            pairing: None,
            relationships: HashMap::new(),
            pairings: HashMap::new(),
            sessions: HashMap::new(),
            allowed_pairing_ids: HashSet::new(),
            seen_peer_envelope_ids: HashSet::new(),
            seen_peer_envelope_order: VecDeque::new(),
            seen_peer_envelope_recorded_at_unix: VecDeque::new(),
            seen_file_envelope_transfers: HashMap::new(),
            peer_messages: HashMap::new(),
            history_trimmed: HashSet::new(),
            outbound_file_transfers: HashMap::new(),
            active_media_session: None,
            incoming_media_invites: Vec::new(),
            session_hash_key: Zeroizing::new(random_key_32()),
            auth_epoch: 0,
        }
    }

    pub(super) fn from_persisted(mut state: PersistedAppState) -> Result<Self> {
        if state.schema != PERSISTED_STATE_SCHEMA {
            anyhow::bail!("unsupported persistent state schema {}", state.schema);
        }
        if state.instance_id.trim().is_empty()
            || state.instance_id.len() > 160
            || !state.instance_id.is_ascii()
        {
            anyhow::bail!("persistent instance id is invalid");
        }
        if state.client_invite_key.trim().is_empty() || state.client_invite_key.len() > 160 {
            anyhow::bail!("persistent invite key is invalid");
        }
        let identity_keypair = IdentityKeypair::from_secret_key_base64(&state.identity_secret_key)
            .map_err(anyhow::Error::msg)?;
        let persisted_storage_key = decode_key_32(&state.storage_key, "storage key")?;
        let cache_generation_is_valid = valid_cache_generation(&state.receive_cache_generation);
        let storage_key = if cache_generation_is_valid {
            persisted_storage_key
        } else {
            // Legacy flat-cache state receives a new namespace and key.
            Zeroizing::new(random_key_32())
        };
        let receive_cache_generation = if cache_generation_is_valid {
            state.receive_cache_generation.clone()
        } else {
            token("cache", 18)
        };
        let display_name = state
            .display_name
            .trim()
            .chars()
            .take(80)
            .collect::<String>();
        if display_name.is_empty() {
            anyhow::bail!("persistent display name is invalid");
        }
        let now = OffsetDateTime::now_utc();
        let replay_tombstones = state.take_replay_tombstones();
        let peer = state.take_peer_settings();
        let relationships = state.take_relationships();
        let instance_id = state.instance_id;
        let session_hash_key = if state.session_hash_key.is_empty() {
            // Token hashes from an unknown previous key can never validate
            // again; dropping the unreachable records keeps session capacity
            // available, matching the malformed-key branch below.
            state.sessions.clear();
            Zeroizing::new(random_key_32())
        } else {
            decode_key_32(&state.session_hash_key, "session hash key").unwrap_or_else(|_| {
                state.sessions.clear();
                Zeroizing::new(random_key_32())
            })
        };
        let auth_epoch = state.auth_epoch;
        let contacts = normalize_contacts(state.contacts)
            .map_err(|error| anyhow::anyhow!("persistent contact roster is invalid: {error}"))?;
        let now_unix = now.unix_timestamp();
        state.sessions.retain(|_, session| {
            session.auth_epoch == auth_epoch
                && session.absolute_expires_at_unix > now_unix
                && session.idle_expires_at_unix > now_unix
        });
        while state.sessions.len() > MAX_ACTIVE_SESSIONS {
            if !evict_oldest_session(&mut state.sessions) {
                break;
            }
        }
        let mut inner = Self {
            client_identity: ClientIdentity {
                client_id: format!("client-{}", &instance_id[0..8.min(instance_id.len())]),
                display_name: display_name.clone(),
            },
            settings: Settings {
                display_name,
                identity_configured: state.identity_configured,
                storage: normalize_storage_settings(state.storage).map_err(anyhow::Error::msg)?,
                peer: PeerSettings::default(),
                contacts,
            },
            groups: state.groups,
            instance_id,
            booted_at: now,
            client_invite_key: state.client_invite_key,
            identity_keypair,
            ephemeral_storage_key: storage_key,
            receive_cache_generation,
            pairing: None,
            relationships: HashMap::new(),
            pairings: HashMap::new(),
            sessions: state.sessions,
            allowed_pairing_ids: HashSet::new(),
            seen_peer_envelope_ids: HashSet::new(),
            seen_peer_envelope_order: VecDeque::new(),
            seen_peer_envelope_recorded_at_unix: VecDeque::new(),
            seen_file_envelope_transfers: HashMap::new(),
            peer_messages: HashMap::new(),
            history_trimmed: HashSet::new(),
            outbound_file_transfers: HashMap::new(),
            active_media_session: None,
            incoming_media_invites: Vec::new(),
            session_hash_key,
            auth_epoch,
        };
        for relationship in relationships {
            apply_peer_settings_locked(&mut inner, relationship).map_err(|error| {
                anyhow::anyhow!("failed to restore relationship settings: {}", error.message)
            })?;
        }
        // Apply the active peer last to preserve the selected conversation.
        if !peer.peer_invite_key.is_empty() {
            apply_peer_settings_locked(&mut inner, peer).map_err(|error| {
                anyhow::anyhow!("failed to restore peer settings: {}", error.message)
            })?;
        }
        replay_tombstones.restore_into(&mut inner);
        for (pairing_id, mut messages) in state.peer_messages {
            if !inner.allowed_pairing_ids.contains(&pairing_id) {
                continue;
            }
            messages.retain(is_conversation_message);
            if !crate::domain::history_window::trim(&mut messages).is_empty() {
                inner.history_trimmed.insert(pairing_id.clone());
            }
            inner.peer_messages.insert(pairing_id, messages);
        }
        Ok(inner)
    }
}
