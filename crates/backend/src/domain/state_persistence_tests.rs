//! State mutation/persistence unit tests (sessions, replay tombstones,
//! media sessions, receive-cache scope rotation).
//!
//! Separated from `state.rs` (via `#[path]`, alongside `state_session_tests`)
//! to keep the domain state module under its size ceiling.

use super::*;
use zeroize::Zeroizing;

fn media_control(
    session_id: &str,
    event: applets::iroh_media::MediaControlEvent,
) -> applets::iroh_media::MediaControl {
    let state = (event == applets::iroh_media::MediaControlEvent::Start).then_some({
        applets::iroh_media::MediaState {
            media_epoch: 1,
            video: applets::iroh_media::VideoState {
                codec: applets::iroh_media::VideoCodec::Vp8,
                target_fps: 15,
                resolution: applets::iroh_media::VideoResolution::P480,
                merge_mode: applets::iroh_media::MergeMode::AudioOnly,
                quality: applets::iroh_media::QualityPreset::Balanced,
                feeds: applets::iroh_media::VideoFeeds {
                    screen: false,
                    camera: false,
                },
                webcam: None,
            },
            audio: applets::iroh_media::AudioState {
                codec: applets::iroh_media::AudioCodec::Opus,
                microphone_enabled: true,
                system_audio_enabled: false,
                muxed: true,
            },
            connection: applets::iroh_media::ConnectionState::Unknown,
        }
    });
    applets::iroh_media::MediaControl {
        version: applets::iroh_media::PROTOCOL_VERSION,
        session_id: session_id.to_string(),
        stream: applets::iroh_media::MediaStreamKind::Control,
        event,
        state,
        error: None,
        caption: None,
        signal: None,
    }
}

#[test]
fn bootstrap_grants_are_runtime_bound_and_single_use() {
    let mut grants = BootstrapGrantStore::new();
    let grant = grants.issue("browser");
    assert!(!grants.consume(&grant, "tauri-android"));
    assert!(grants.consume(&grant, "browser"));
    assert!(!grants.consume(&grant, "browser"));

    let expired = grants.issue("browser");
    grants
        .grants
        .back_mut()
        .expect("issued grant should be present")
        .expires_at_unix = OffsetDateTime::now_utc().unix_timestamp();
    assert!(!grants.consume(&expired, "browser"));
    assert!(!BootstrapGrantStore::new().consume(&expired, "browser"));
}

#[test]
fn concurrent_bootstrap_exchange_has_exactly_one_winner() {
    let grants = Arc::new(StdMutex::new(BootstrapGrantStore::new()));
    let grant = grants.lock().unwrap().issue("browser");
    let barrier = Arc::new(std::sync::Barrier::new(3));
    let mut attempts = Vec::new();
    for _ in 0..2 {
        let grants = Arc::clone(&grants);
        let grant = grant.clone();
        let barrier = Arc::clone(&barrier);
        attempts.push(std::thread::spawn(move || {
            barrier.wait();
            grants.lock().unwrap().consume(&grant, "browser")
        }));
    }
    barrier.wait();
    let successes = attempts
        .into_iter()
        .map(|attempt| usize::from(attempt.join().expect("exchange attempt should finish")))
        .sum::<usize>();
    assert_eq!(successes, 1);
}

#[test]
fn sessions_and_websocket_tickets_are_hashed_revocable_and_single_use() {
    let mut inner = InnerState::new(StorageSettings::default());
    let (access_token, request_proof, _) = inner.create_session(Role::Client);
    assert!(!inner.sessions.contains_key(&access_token));
    assert!(
        inner
            .session_for_token_with_proof(&access_token, "wrong-proof")
            .is_none()
    );
    let session = inner
        .session_for_token_with_proof(&access_token, &request_proof)
        .expect("new session should authenticate");
    assert!(inner.refresh_session_by_id(&session.session_id, session.auth_epoch));
    let mut tickets = WsTicketStore::new();
    let ticket = tickets.issue(&session).expect("ticket should be issued");
    let (other_token, _, _) = inner.create_session(Role::Client);
    let other_session = inner
        .session_for_token(&other_token)
        .expect("second session should authenticate");
    assert!(!tickets.consume(&ticket, &other_session));
    assert!(tickets.consume(&ticket, &session));
    assert!(!tickets.consume(&ticket, &session));

    inner.revoke_all_sessions();
    assert!(inner.session_for_token(&access_token).is_none());
    assert!(!inner.refresh_session_by_id(&session.session_id, session.auth_epoch));
}

#[test]
fn a_failed_session_commit_can_restore_the_exact_previous_session_set() {
    let mut inner = InnerState::new(StorageSettings::default());
    let mut previous_tokens = Vec::new();
    for _ in 0..MAX_ACTIVE_SESSIONS {
        previous_tokens.push(inner.create_session(Role::Client).0);
    }
    let previous_sessions = inner.sessions.clone();
    let (second_token, _, _) = inner.create_session(Role::Client);

    inner.sessions = previous_sessions;

    for token in previous_tokens {
        assert!(inner.session_for_token(&token).is_some());
    }
    assert!(inner.session_for_token(&second_token).is_none());
    assert_eq!(inner.sessions.len(), MAX_ACTIVE_SESSIONS);
}

#[test]
fn persisted_session_restore_enforces_the_runtime_session_limit() {
    let mut inner = InnerState::new(StorageSettings::default());
    inner.create_session(Role::Client);
    let template = inner.sessions.values().next().unwrap().clone();
    let mut persisted =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])));
    persisted.sessions.clear();
    for index in 0..(MAX_ACTIVE_SESSIONS + 5) {
        let mut session = template.clone();
        session.session_id = format!("session-{index}");
        session.issued_at_unix = index as i64;
        session.last_seen_at_unix = index as i64;
        persisted.sessions.insert(format!("hash-{index}"), session);
    }

    let restored = InnerState::from_persisted(persisted).unwrap();

    assert_eq!(restored.sessions.len(), MAX_ACTIVE_SESSIONS);
    assert!(
        restored
            .sessions
            .values()
            .any(|session| session.session_id == format!("session-{}", MAX_ACTIVE_SESSIONS + 4))
    );
}

#[test]
fn saturated_replay_window_restores_without_evicting_fresh_tombstones() {
    let mut inner = InnerState::new(StorageSettings::default());
    let peer_identity = IdentityKeypair::generate().public_identity();
    apply_peer_settings_locked(
        &mut inner,
        PeerSettings {
            label: "Replay peer".to_string(),
            capsule_addr: String::new(),
            peer_invite_key: "replay_peer_invite".to_string(),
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
    .unwrap();
    inner.settings.peer.verified = true;
    let recorded_at = OffsetDateTime::now_utc().unix_timestamp();
    for index in 0..MAX_SEEN_PEER_ENVELOPES {
        assert!(inner.record_peer_envelope_at(format!("replay-{index}"), recorded_at,));
    }
    assert!(!inner.record_peer_envelope_at("overflow".to_string(), recorded_at));

    let persisted =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])));
    let mut restored = InnerState::from_persisted(persisted).unwrap();

    assert_eq!(
        restored.seen_peer_envelope_order.len(),
        MAX_SEEN_PEER_ENVELOPES
    );
    assert!(restored.peer_envelope_seen("replay-0"));
    assert!(!restored.replay_capacity_available());
    assert!(restored.record_peer_envelope_at(
        "after-expiry".to_string(),
        recorded_at + applets::crypto::ENVELOPE_FRESHNESS_WINDOW_SECONDS + 1,
    ));
    assert!(!restored.peer_envelope_seen("replay-0"));
    assert!(restored.peer_envelope_seen("after-expiry"));
}

#[test]
fn replay_saturation_evicts_only_tombstones_older_than_the_eviction_floor() {
    let mut inner = InnerState::new(StorageSettings::default());
    let recorded_at = OffsetDateTime::now_utc().unix_timestamp();
    for index in 0..MAX_SEEN_PEER_ENVELOPES {
        assert!(inner.record_peer_envelope_at(format!("replay-{index}"), recorded_at));
    }
    // A burst arriving while every tombstone is younger than the floor is
    // still rejected: replay protection does not degrade immediately.
    assert!(!inner.record_peer_envelope_at(
        "burst".to_string(),
        recorded_at + REPLAY_EVUCTION_FLOOR_SECONDS - 1,
    ));
    // Once the oldest tombstone ages past the floor, it is evicted so one
    // flooding relationship cannot keep every relationship's window closed.
    assert!(inner.record_peer_envelope_at(
        "aged".to_string(),
        recorded_at + REPLAY_EVUCTION_FLOOR_SECONDS,
    ));
    assert!(!inner.peer_envelope_seen("replay-0"));
    assert!(inner.peer_envelope_seen("aged"));
    assert_eq!(
        inner.seen_peer_envelope_order.len(),
        MAX_SEEN_PEER_ENVELOPES
    );
}

#[test]
fn websocket_tickets_and_connections_are_bounded_per_session() {
    let mut inner = InnerState::new(StorageSettings::default());
    let (access_token, request_proof, _) = inner.create_session(Role::Client);
    let session = inner
        .session_for_token_with_proof(&access_token, &request_proof)
        .expect("session should authenticate");
    let mut tickets = WsTicketStore::new();

    for _ in 0..MAX_PENDING_WS_TICKETS_PER_SESSION {
        assert!(tickets.issue(&session).is_some());
    }
    assert!(tickets.issue(&session).is_none());

    let mut connection_store = WsTicketStore::new();
    for _ in 0..MAX_CONCURRENT_WS_PER_SESSION {
        assert!(connection_store.acquire_connection(&session));
    }
    assert!(!connection_store.acquire_connection(&session));
    connection_store.release_connection(&session.session_id, session.auth_epoch);
    assert!(connection_store.acquire_connection(&session));

    let mut rate_store = WsTicketStore::new();
    for _ in 0..MAX_WS_TICKET_ISSUES_PER_WINDOW {
        let ticket = rate_store
            .issue(&session)
            .expect("ticket within rate window");
        assert!(rate_store.consume(&ticket, &session));
    }
    assert!(rate_store.issue(&session).is_none());
}

#[test]
fn poisoned_state_lock_is_recovered_for_later_requests() {
    let state = Arc::new(RwLock::new(1_u8));
    let poisoned = Arc::clone(&state);
    assert!(
        std::thread::spawn(move || {
            let mut guard = poisoned.write().unwrap();
            *guard = 2;
            panic!("poison test lock");
        })
        .join()
        .is_err()
    );

    assert_eq!(*read_state_lock(&state), 2);
    *write_state_lock(&state) = 3;
    assert_eq!(*read_state_lock(&state), 3);
}

#[test]
fn persistent_state_restores_identity_pairing_storage_key_and_history() {
    let mut inner = InnerState::new(StorageSettings::default());
    let peer_identity = IdentityKeypair::generate().public_identity();
    inner.client_identity.display_name = "Persistent User".to_string();
    inner.settings.display_name = "Persistent User".to_string();
    apply_peer_settings_locked(
        &mut inner,
        PeerSettings {
            label: "Persistent Peer".to_string(),
            capsule_addr: String::new(),
            peer_invite_key: "peer_invite_test".to_string(),
            peer_identity_public_key: peer_identity.public_key,
            peer_identity_fingerprint: peer_identity.fingerprint,
            local_invite_key: String::new(),
            relationship_id: String::new(),
            pairing_id: String::new(),
            verified: false,
            peer_capabilities: None,
            ..Default::default()
        },
    )
    .expect("peer settings should be valid");
    let relationship_id = inner.settings.peer.relationship_id.clone();
    let pairing_id = inner.settings.peer.pairing_id.clone();
    inner.settings.peer.verified = true;
    let expected_contacts = vec![ContactSettings {
        relationship_id: relationship_id.clone(),
        pairing_id: pairing_id.clone(),
        nickname: "Persistent Peer".to_string(),
        verified: true,
        last_seen_at: "2026-01-01T00:00:02Z".to_string(),
        label: String::new(),
    }];
    inner.settings.contacts = expected_contacts.clone();
    inner.peer_messages.insert(
        pairing_id.clone(),
        vec![
            PeerMessageEntry {
                message_id: "message-1".to_string(),
                direction: "sent".to_string(),
                received_at: "2026-01-01T00:00:00Z".to_string(),
                pairing_id: pairing_id.clone(),
                from_peer_id: inner.client_identity.client_id.clone(),
                from_display_name: inner.client_identity.display_name.clone(),
                payload: serde_json::json!({ "kind": "chat", "body": "retained" }),
            },
            PeerMessageEntry {
                message_id: "media-control-1".to_string(),
                direction: "received".to_string(),
                received_at: "2026-01-01T00:00:01Z".to_string(),
                pairing_id: pairing_id.clone(),
                from_peer_id: "peer".to_string(),
                from_display_name: "Peer".to_string(),
                payload: applets::iroh_media::payload(media_control(
                    "media-test",
                    applets::iroh_media::MediaControlEvent::Invite,
                )),
            },
        ],
    );
    inner.record_peer_envelope("env-persisted-1".to_string());
    inner.record_peer_envelope("env-persisted-2".to_string());
    let expected_instance = inner.instance_id.clone();
    let expected_invite = inner.client_invite_key.clone();
    let expected_identity = inner.identity_keypair.public_identity().public_key;
    let expected_storage_key = inner.ephemeral_storage_key.clone();
    let expected_cache_generation = inner.receive_cache_generation.clone();

    let encoded = serde_json::to_vec(&PersistedAppState::from_inner(
        &inner,
        Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])),
    ))
    .unwrap();
    let persisted: PersistedAppState = serde_json::from_slice(&encoded).unwrap();
    let restored = InnerState::from_persisted(persisted).unwrap();

    assert_eq!(restored.instance_id, expected_instance);
    assert_eq!(restored.client_invite_key, expected_invite);
    assert_eq!(
        restored.identity_keypair.public_identity().public_key,
        expected_identity
    );
    assert_eq!(restored.ephemeral_storage_key, expected_storage_key);
    assert_eq!(restored.receive_cache_generation, expected_cache_generation);
    assert_eq!(
        restored.settings.peer.relationship_id, relationship_id,
        "stable relationship identity must be recomputed after restart"
    );
    assert_eq!(restored.settings.peer.pairing_id, pairing_id);
    assert!(restored.settings.peer.verified);
    assert_eq!(restored.settings.contacts, expected_contacts);
    assert_eq!(restored.peer_messages[&pairing_id].len(), 1);
    assert!(restored.peer_envelope_seen("env-persisted-1"));
    assert!(restored.peer_envelope_seen("env-persisted-2"));
    assert!(restored.sessions.is_empty());
    assert!(restored.outbound_file_transfers.is_empty());
}

#[test]
fn persistent_state_restores_multiple_relationship_keys_and_histories() {
    let mut inner = InnerState::new(StorageSettings::default());
    let first_identity = IdentityKeypair::generate().public_identity();
    apply_peer_settings_locked(
        &mut inner,
        PeerSettings {
            label: "First".to_string(),
            capsule_addr: String::new(),
            peer_invite_key: "peer_invite_first_persisted".to_string(),
            peer_identity_public_key: first_identity.public_key,
            peer_identity_fingerprint: first_identity.fingerprint,
            local_invite_key: String::new(),
            relationship_id: String::new(),
            pairing_id: String::new(),
            verified: true,
            peer_capabilities: None,
            ..Default::default()
        },
    )
    .unwrap();
    let first_pairing = inner.settings.peer.pairing_id.clone();
    inner.client_invite_key = token("osi_invite", 32);

    let second_identity = IdentityKeypair::generate().public_identity();
    apply_peer_settings_locked(
        &mut inner,
        PeerSettings {
            label: "Second".to_string(),
            capsule_addr: String::new(),
            peer_invite_key: "peer_invite_second_persisted".to_string(),
            peer_identity_public_key: second_identity.public_key,
            peer_identity_fingerprint: second_identity.fingerprint,
            local_invite_key: String::new(),
            relationship_id: String::new(),
            pairing_id: String::new(),
            verified: true,
            peer_capabilities: None,
            ..Default::default()
        },
    )
    .unwrap();
    let second_pairing = inner.settings.peer.pairing_id.clone();
    for pairing_id in [&first_pairing, &second_pairing] {
        inner.peer_messages.insert(
            pairing_id.clone(),
            vec![PeerMessageEntry {
                message_id: format!("message-{pairing_id}"),
                direction: "received".to_string(),
                received_at: "2026-01-01T00:00:00Z".to_string(),
                pairing_id: pairing_id.clone(),
                from_peer_id: "peer".to_string(),
                from_display_name: "Peer".to_string(),
                payload: serde_json::json!({ "kind": "chat", "body": "retained" }),
            }],
        );
    }

    let encoded = serde_json::to_vec(&PersistedAppState::from_inner(
        &inner,
        Zeroizing::new(URL_SAFE_NO_PAD.encode([9u8; 32])),
    ))
    .unwrap();
    let restored = InnerState::from_persisted(serde_json::from_slice(&encoded).unwrap()).unwrap();

    assert_eq!(restored.relationships.len(), 2);
    assert_eq!(restored.pairings.len(), 2);
    assert!(restored.allowed_pairing_ids.contains(&first_pairing));
    assert!(restored.allowed_pairing_ids.contains(&second_pairing));
    assert_eq!(restored.peer_messages[&first_pairing].len(), 1);
    assert_eq!(restored.peer_messages[&second_pairing].len(), 1);
    assert_eq!(restored.settings.peer.pairing_id, second_pairing);
}

#[test]
fn malformed_persisted_contacts_fail_explicitly_instead_of_erasing_the_roster() {
    let inner = InnerState::new(StorageSettings::default());
    let mut persisted =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])));
    persisted.contacts = vec![ContactSettings {
        relationship_id: "invalid relationship id".to_string(),
        pairing_id: "pairing-valid".to_string(),
        nickname: "Peer".to_string(),
        verified: true,
        last_seen_at: "2026-08-10T00:00:00Z".to_string(),
        label: String::new(),
    }];

    let error = InnerState::from_persisted(persisted)
        .expect_err("an authenticated malformed roster must not become an empty roster");
    assert!(
        error
            .to_string()
            .contains("persistent contact roster is invalid")
    );
}

#[test]
fn pairing_scoped_websocket_events_use_the_client_contract_field() {
    let event = WsEvent {
        event_type: "conversation_cleared".to_string(),
        direction: None,
        pairing_id: Some("pairing-current".to_string()),
        settings: None,
        message: None,
        transfer: None,
    };
    let encoded = serde_json::to_value(event).unwrap();

    assert_eq!(encoded["pairingId"], "pairing-current");
    assert!(encoded.get("pairing_id").is_none());
}

#[test]
fn media_session_snapshot_follows_control_transitions_and_owner() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    inner
        .register_media_session("media-test".to_string(), "browser-test".to_string())
        .unwrap();
    assert!(!inner.media_session_snapshot("browser-test").active);

    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Invite),
            MediaControlDirection::Local,
            Some("browser-test"),
        )
        .unwrap();
    let inviting = inner.media_session_snapshot("browser-test");
    assert!(inviting.active);
    assert!(inviting.owner);
    assert_eq!(inviting.call_state, "inviting");

    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Accept),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    assert_eq!(
        inner.media_session_snapshot("different-browser").call_state,
        "connected"
    );

    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Start),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    let streaming = inner.media_session_snapshot("browser-test");
    assert!(streaming.remote_publishing);
    assert_eq!(streaming.call_state, "streaming");

    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Hangup),
            MediaControlDirection::Local,
            Some("browser-test"),
        )
        .unwrap();
    assert!(!inner.media_session_snapshot("browser-test").active);
}

#[test]
fn media_owner_blocks_other_windows_and_stale_packets() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    inner
        .register_media_session("media-test".to_string(), "owner-window".to_string())
        .unwrap();
    assert!(
        inner
            .register_media_session("replacement".to_string(), "other-window".to_string())
            .is_err()
    );
    let invite = media_control("media-test", MediaControlEvent::Invite);
    assert!(
        inner
            .authorize_local_media_control(&invite, "other-window")
            .is_err()
    );
    inner
        .authorize_local_media_control(&invite, "owner-window")
        .unwrap();
    inner
        .apply_media_control(
            "pair-test",
            &invite,
            MediaControlDirection::Local,
            Some("owner-window"),
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Accept),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    let start = media_control("media-test", MediaControlEvent::Start);
    inner
        .authorize_local_media_control(&start, "owner-window")
        .unwrap();
    inner
        .apply_media_control(
            "pair-test",
            &start,
            MediaControlDirection::Local,
            Some("owner-window"),
        )
        .unwrap();

    assert!(
        inner
            .authorize_local_media_packet("media-test", 1, "owner-window")
            .is_ok()
    );
    assert!(
        inner
            .authorize_local_media_packet("media-test", 0, "owner-window")
            .is_err()
    );
    assert!(
        inner
            .authorize_local_media_packet("media-test", 1, "other-window")
            .is_err()
    );
}

#[test]
fn first_incoming_responder_claims_the_media_session() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    inner
        .apply_media_control(
            "pair-test",
            &media_control("incoming-test", MediaControlEvent::Invite),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    inner
        .authorize_local_media_control(
            &media_control("incoming-test", MediaControlEvent::Accept),
            "first-window",
        )
        .unwrap();
    assert!(
        inner
            .authorize_local_media_control(
                &media_control("incoming-test", MediaControlEvent::Decline),
                "second-window",
            )
            .is_err()
    );
}

#[test]
fn remote_media_transitions_and_packets_require_authorized_state() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    inner
        .register_media_session("media-test".to_string(), "owner-window".to_string())
        .unwrap();

    assert!(
        inner
            .apply_media_control(
                "pair-test",
                &media_control("media-test", MediaControlEvent::Accept),
                MediaControlDirection::Remote,
                None,
            )
            .is_err()
    );
    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Invite),
            MediaControlDirection::Local,
            Some("owner-window"),
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Accept),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    assert!(
        inner
            .authorize_remote_media_packet("pair-test", "media-test", 1)
            .is_err()
    );
    inner
        .apply_media_control(
            "pair-test",
            &media_control("media-test", MediaControlEvent::Start),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    assert!(
        inner
            .authorize_remote_media_packet("pair-test", "media-test", 1)
            .is_ok()
    );
    assert!(
        inner
            .authorize_remote_media_packet("pair-test", "media-test", 2)
            .is_err()
    );
}

#[test]
fn conversation_clear_retains_relationship_session_and_replay_tombstones() {
    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    inner.allowed_pairing_ids.insert("pair-test".to_string());
    inner
        .peer_messages
        .insert("pair-test".to_string(), Vec::new());
    inner.record_peer_envelope("env-old".to_string());
    inner
        .register_media_session("media-test".to_string(), "window-test".to_string())
        .unwrap();
    let (session_token, _, _) = inner.create_session(Role::Client);
    let old_cache_generation = inner.receive_cache_generation.clone();

    assert!(inner.clear_conversation_data("pair-test"));
    assert_eq!(inner.settings.peer.pairing_id, "pair-test");
    assert!(inner.allowed_pairing_ids.contains("pair-test"));
    assert!(inner.peer_envelope_seen("env-old"));
    assert!(!inner.peer_messages.contains_key("pair-test"));
    assert!(inner.active_media_session.is_none());
    assert_ne!(inner.receive_cache_generation, old_cache_generation);
    assert!(inner.session_for_token(&session_token).is_some());
}

#[test]
fn restored_outbound_spool_rebuilds_missing_offer_and_allows_session_reclaim() {
    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    restore_outbound_spool(
        &mut inner,
        applets::file_transfer::OutboundSpoolEntry {
            metadata: applets::file_transfer::OutboundSpoolMetadata {
                transfer_id: "file-restored".to_string(),
                client_transfer_id: "client-file-restored".to_string(),
                owner_session_id: "expired-session".to_string(),
                pairing_id: "pair-test".to_string(),
                file_name: "archive.bin".to_string(),
                mime_type: "application/octet-stream".to_string(),
                caption: "restart recovery".to_string(),
                content_sha256: "0".repeat(64),
                size: 10,
                total_chunks: 1,
            },
            staged_chunks: 1,
            acknowledged_indices: HashSet::new(),
            acknowledged_bytes: 0,
            content_verified: true,
            offer_sent: true,
            paused: false,
            paused_by_peer: false,
        },
    );

    let transfer = inner
        .outbound_file_transfers
        .get("file-restored")
        .expect("spool should restore");
    assert!(transfer.owner_session_id.is_empty());
    let offer = inner.peer_messages["pair-test"]
        .iter()
        .find(|message| message.message_id == "file-offer-file-restored")
        .expect("accepted offer should be reconstructed");
    assert_eq!(offer.payload["fileName"], "archive.bin");
    assert_eq!(offer.payload["complete"], false);
}

#[path = "state_media_queue_tests.rs"]
mod media_queue_tests;
