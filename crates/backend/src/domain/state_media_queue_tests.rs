use super::*;

#[test]
fn several_callers_ring_at_once_and_answer_independently() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-alice".to_string();
    inner.settings.contacts = vec![ContactSettings {
        relationship_id: "rel-bob".to_string(),
        pairing_id: "pair-bob".to_string(),
        nickname: "Bob".to_string(),
        verified: true,
        last_seen_at: "2026-07-27T10:00:00Z".to_string(),
        label: String::new(),
    }];

    // Alice rings first and owns the active slot; Bob's request queues behind
    // hers even though he is not the active conversation.
    inner
        .apply_media_control(
            "pair-alice",
            &media_control("ring-alice", MediaControlEvent::Invite),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-bob",
            &media_control("ring-bob", MediaControlEvent::Invite),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    let snapshot = inner.media_session_snapshot("window");
    assert_eq!(snapshot.call_state, "incoming");
    assert_eq!(snapshot.incoming.len(), 2);
    assert_eq!(snapshot.incoming[0].session_id, "ring-alice");
    assert_eq!(snapshot.incoming[1].pairing_id, "pair-bob");

    // Replayed invites never duplicate a ring.
    inner
        .apply_media_control(
            "pair-bob",
            &media_control("ring-bob", MediaControlEvent::Invite),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    assert_eq!(inner.media_session_snapshot("window").incoming.len(), 2);

    // Choosing Bob over Alice promotes him and leaves Alice ringing.
    inner
        .authorize_local_media_control(
            &media_control("ring-bob", MediaControlEvent::Accept),
            "window",
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-bob",
            &media_control("ring-bob", MediaControlEvent::Accept),
            MediaControlDirection::Local,
            Some("window"),
        )
        .unwrap();
    let snapshot = inner.media_session_snapshot("window");
    assert!(snapshot.accepted);
    assert_eq!(snapshot.incoming.len(), 1);
    assert_eq!(snapshot.incoming[0].session_id, "ring-alice");

    // Declining Alice silences only her ring.
    inner
        .authorize_local_media_control(
            &media_control("ring-alice", MediaControlEvent::Decline),
            "window",
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-alice",
            &media_control("ring-alice", MediaControlEvent::Decline),
            MediaControlDirection::Local,
            Some("window"),
        )
        .unwrap();
    let snapshot = inner.media_session_snapshot("window");
    assert!(snapshot.accepted);
    assert!(snapshot.incoming.is_empty());
}

#[test]
fn callers_keep_ringing_while_a_presentation_is_live() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-alice".to_string();
    inner.settings.contacts = vec![ContactSettings {
        relationship_id: "rel-bob".to_string(),
        pairing_id: "pair-bob".to_string(),
        nickname: "Bob".to_string(),
        verified: true,
        last_seen_at: "2026-07-27T10:00:00Z".to_string(),
        label: String::new(),
    }];

    inner
        .apply_media_control(
            "pair-alice",
            &media_control("call-alice", MediaControlEvent::Invite),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-alice",
            &media_control("call-alice", MediaControlEvent::Accept),
            MediaControlDirection::Local,
            Some("window"),
        )
        .unwrap();

    // Bob rings during the live call and simply waits.
    inner
        .apply_media_control(
            "pair-bob",
            &media_control("ring-bob", MediaControlEvent::Invite),
            MediaControlDirection::Remote,
            None,
        )
        .unwrap();
    let snapshot = inner.media_session_snapshot("window");
    assert!(snapshot.accepted);
    assert_eq!(snapshot.incoming.len(), 1);
    assert_eq!(snapshot.incoming[0].pairing_id, "pair-bob");

    // Taking Bob's call now would drop Alice's live presentation.
    assert!(
        inner
            .authorize_local_media_control(
                &media_control("ring-bob", MediaControlEvent::Accept),
                "other-window",
            )
            .is_err()
    );
    assert!(
        inner
            .apply_media_control(
                "pair-bob",
                &media_control("ring-bob", MediaControlEvent::Accept),
                MediaControlDirection::Local,
                Some("window"),
            )
            .is_err()
    );

    // Declining Bob is fine and Alice's call continues untouched.
    inner
        .authorize_local_media_control(
            &media_control("ring-bob", MediaControlEvent::Decline),
            "window",
        )
        .unwrap();
    inner
        .apply_media_control(
            "pair-bob",
            &media_control("ring-bob", MediaControlEvent::Decline),
            MediaControlDirection::Local,
            Some("window"),
        )
        .unwrap();
    let snapshot = inner.media_session_snapshot("window");
    assert!(snapshot.accepted);
    assert!(snapshot.incoming.is_empty());
}

#[test]
fn unknown_callers_never_ring() {
    use applets::iroh_media::MediaControlEvent;

    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-alice".to_string();
    assert!(
        inner
            .apply_media_control(
                "pair-stranger",
                &media_control("ring-x", MediaControlEvent::Invite),
                MediaControlDirection::Remote,
                None,
            )
            .is_err()
    );
    assert!(inner.media_session_snapshot("window").incoming.is_empty());
}
