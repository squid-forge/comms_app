//! Session-persistence round-trip tests.
//!
//! Kept in a sibling file (referenced via `#[path]` from `state.rs`) so that
//! `state.rs` stays under its size ceiling while still locking in the
//! "sessions survive a backend restart" behaviour.

use super::*;
use zeroize::Zeroizing;

#[test]
fn new_profiles_require_a_name_and_legacy_profiles_keep_their_existing_name() {
    let mut inner = InnerState::new(StorageSettings::default());
    assert!(!inner.settings.identity_configured);
    inner.settings.identity_configured = true;
    let persisted =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])));
    let mut encoded = serde_json::to_value(persisted).unwrap();
    encoded
        .as_object_mut()
        .unwrap()
        .remove("identityConfigured");

    let restored = InnerState::from_persisted(serde_json::from_value(encoded).unwrap()).unwrap();

    assert!(restored.settings.identity_configured);
}

#[test]
fn persistent_state_restores_active_sessions_and_keeps_the_cookie_valid() {
    let mut inner = InnerState::new(StorageSettings::default());
    let (token, request_proof, _) = inner.create_session(Role::Client);
    assert!(!inner.sessions.is_empty());

    let encoded = serde_json::to_vec(&PersistedAppState::from_inner(
        &inner,
        Zeroizing::new(URL_SAFE_NO_PAD.encode([5u8; 32])),
    ))
    .unwrap();
    let mut restored =
        InnerState::from_persisted(serde_json::from_slice(&encoded).unwrap()).unwrap();

    // The session table and its hash key survive the round trip, so the
    // existing host-scoped cookie bearer still authenticates after a backend
    // restart instead of being orphaned.
    assert!(
        restored
            .session_for_token_with_proof(&token, &request_proof)
            .is_some()
    );
    assert_eq!(restored.session_hash_key, inner.session_hash_key);
}

#[test]
fn persistent_state_drops_expired_sessions_on_restore() {
    let mut inner = InnerState::new(StorageSettings::default());
    let now_unix = OffsetDateTime::now_utc().unix_timestamp();
    inner.sessions.insert(
        "stale-hash".to_string(),
        SessionRecord {
            session_id: "stale".to_string(),
            role: Role::Client,
            issued_at_unix: now_unix - 10,
            last_seen_at_unix: now_unix - 10,
            idle_expires_at_unix: now_unix - 1,
            absolute_expires_at_unix: now_unix - 1,
            auth_epoch: inner.auth_epoch,
            request_proof_hash: String::new(),
        },
    );
    let encoded = serde_json::to_vec(&PersistedAppState::from_inner(
        &inner,
        Zeroizing::new(URL_SAFE_NO_PAD.encode([6u8; 32])),
    ))
    .unwrap();
    let restored = InnerState::from_persisted(serde_json::from_slice(&encoded).unwrap()).unwrap();
    assert!(restored.sessions.is_empty());
}

#[test]
fn request_authentication_reads_are_lazy_between_idle_refreshes() {
    let mut inner = InnerState::new(StorageSettings::default());
    let (token, request_proof, _) = inner.create_session(Role::Client);
    let now_unix = OffsetDateTime::now_utc().unix_timestamp();
    let token_hash = keyed_token_hash(&inner.session_hash_key, "session", &token);
    let before = inner.sessions.get(&token_hash).cloned().unwrap();

    let authenticated = inner
        .current_session_for_token_and_proof(&token, Some(&request_proof), now_unix)
        .unwrap();
    let after = inner.sessions.get(&token_hash).cloned().unwrap();

    assert_eq!(authenticated.session_id, before.session_id);
    assert_eq!(after.last_seen_at_unix, before.last_seen_at_unix);
    assert_eq!(after.idle_expires_at_unix, before.idle_expires_at_unix);
    assert!(!session_request_refresh_due(&after, now_unix));
    assert!(session_request_refresh_due(
        &after,
        after.last_seen_at_unix + SESSION_REQUEST_REFRESH_INTERVAL_SECONDS
    ));
}

#[test]
fn session_rotation_replaces_credentials_without_replacing_the_logical_session() {
    let mut inner = InnerState::new(StorageSettings::default());
    let (old_token, old_proof, session_id) = inner.create_session(Role::Client);
    let original = inner
        .session_for_token_with_proof(&old_token, &old_proof)
        .unwrap();

    let (new_token, new_proof, rotated) = inner
        .rotate_session_credentials(&old_token, &old_proof, &session_id, original.auth_epoch)
        .unwrap();

    assert_eq!(rotated.session_id, session_id);
    assert_eq!(rotated.issued_at_unix, original.issued_at_unix);
    assert_eq!(
        rotated.absolute_expires_at_unix,
        original.absolute_expires_at_unix
    );
    assert!(
        inner
            .session_for_token_with_proof(&old_token, &old_proof)
            .is_none()
    );
    assert!(
        inner
            .session_for_token_with_proof(&new_token, &new_proof)
            .is_some()
    );
    assert!(
        inner
            .rotate_session_credentials(&old_token, &old_proof, &session_id, original.auth_epoch,)
            .is_none(),
        "superseded credentials must not rotate the replacement session"
    );
    assert!(!inner.sessions.contains_key(&new_token));
}

#[test]
fn persisted_replay_tombstones_are_pairing_scoped_bounded_and_validated() {
    let mut inner = InnerState::new(StorageSettings::default());
    let peer_identity = IdentityKeypair::generate().public_identity();
    apply_peer_settings_locked(
        &mut inner,
        PeerSettings {
            label: "Replay Peer".to_string(),
            capsule_addr: String::new(),
            peer_invite_key: "peer_invite_replay".to_string(),
            peer_identity_public_key: peer_identity.public_key,
            peer_identity_fingerprint: peer_identity.fingerprint,
            local_invite_key: String::new(),
            relationship_id: String::new(),
            pairing_id: String::new(),
            verified: true,
            peer_capabilities: None,
            ..Default::default()
        },
    )
    .expect("peer settings should be valid");
    for index in 0..MAX_SEEN_PEER_ENVELOPES {
        assert!(inner.record_peer_envelope(format!("env-{index}")));
    }
    assert!(!inner.record_peer_envelope("env-overflow".to_string()));

    let encoded = serde_json::to_vec(&PersistedAppState::from_inner(
        &inner,
        Zeroizing::new(URL_SAFE_NO_PAD.encode([7u8; 32])),
    ))
    .unwrap();
    let mut persisted: PersistedAppState = serde_json::from_slice(&encoded).unwrap();
    persisted
        .seen_peer_envelope_order
        .push_back("invalid envelope id".to_string());
    let restored = InnerState::from_persisted(persisted).unwrap();

    assert!(restored.peer_envelope_seen("env-0"));
    assert!(restored.peer_envelope_seen(&format!("env-{}", MAX_SEEN_PEER_ENVELOPES - 1)));
    assert!(!restored.peer_envelope_seen("env-overflow"));
    assert!(!restored.peer_envelope_seen("invalid envelope id"));
    assert_eq!(
        restored.seen_peer_envelope_order.len(),
        MAX_SEEN_PEER_ENVELOPES
    );

    let mut legacy =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([8u8; 32])));
    legacy.replay_pairing_ids.clear();
    let legacy_pairing_id = legacy.replay_pairing_id.clone();
    let restored_legacy = InnerState::from_persisted(legacy).unwrap();
    assert!(restored_legacy.peer_envelope_seen(&replay_tombstone_id(&legacy_pairing_id, "env-0")));
    assert!(!restored_legacy.peer_envelope_seen("env-0"));

    let mut mismatched =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([8u8; 32])));
    mismatched.replay_pairing_ids.clear();
    mismatched.replay_pairing_id = "pair-other".to_string();
    let restored = InnerState::from_persisted(mismatched).unwrap();
    assert!(restored.seen_peer_envelope_order.is_empty());

    let mut aged = inner.clone();
    aged.clear_seen_peer_envelopes();
    let now_unix = OffsetDateTime::now_utc().unix_timestamp();
    assert!(aged.record_peer_envelope_at(
        "env-expired".to_string(),
        now_unix - applets::crypto::ENVELOPE_FRESHNESS_WINDOW_SECONDS - 1,
    ));
    assert!(aged.record_peer_envelope_at("env-current".to_string(), now_unix));
    assert!(!aged.peer_envelope_seen("env-expired"));
    assert!(aged.peer_envelope_seen("env-current"));
}
