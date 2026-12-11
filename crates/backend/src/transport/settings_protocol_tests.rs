//! Handshake-link construction/parsing and relationship application tests.
//!
//! Extracted from `settings_protocol.rs` via `#[path]` to keep that module
//! under its size ceiling.

use super::{
    HANDSHAKE_PROFILE_VERSION, MAX_HANDSHAKE_LINK_BYTES, MAX_RETAINED_RELATIONSHIPS,
    MIN_HANDSHAKE_PROFILE_VERSION, activate_relationship_locked, apply_peer_settings_locked,
    build_handshake_link, parse_handshake_link, push_peer_message_locked,
};
use crate::{
    domain::{
        config::{PeerSettings, StorageSettings},
        identity::{IdentityKeypair, PublicIdentity},
        state::{InnerState, PeerMessageEntry},
    },
    transport::capsule::CapsuleSettings,
};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use iroh::{EndpointAddr, SecretKey, TransportAddr};
use serde_json::json;

fn peer_settings(label: &str, invite_key: &str) -> PeerSettings {
    let identity = IdentityKeypair::generate().public_identity();
    PeerSettings {
        label: label.to_string(),
        capsule_addr: String::new(),
        peer_invite_key: invite_key.to_string(),
        peer_identity_public_key: identity.public_key,
        peer_identity_fingerprint: identity.fingerprint,
        local_invite_key: String::new(),
        relationship_id: String::new(),
        pairing_id: String::new(),
        verified: false,
        peer_capabilities: None,
        ..Default::default()
    }
}

fn relay_capsule_settings() -> CapsuleSettings {
    let endpoint_id = SecretKey::generate().public();
    let endpoint_addr = EndpointAddr::from_parts(
        endpoint_id,
        [TransportAddr::Relay(
            "https://relay.example.com".parse().unwrap(),
        )],
    );
    CapsuleSettings {
        endpoint_id: endpoint_id.to_string(),
        endpoint_addr: crate::transport::capsule::encode_endpoint_addr(&endpoint_addr)
            .expect("test relay address should encode"),
        relay_urls: vec!["https://relay.example.com/".to_string()],
        direct_addr_count: 0,
        relay_only: true,
    }
}

#[test]
fn generated_handshake_uses_one_compact_profile_parameter() {
    let identity = PublicIdentity {
        algorithm: "x25519-hkdf-sha256-aes256gcm",
        public_key: "public-key".to_string(),
        fingerprint: "fingerprint".to_string(),
    };
    let capsule = CapsuleSettings {
        endpoint_id: "endpoint".to_string(),
        endpoint_addr: "capsule-address".to_string(),
        relay_urls: vec!["https://relay.invalid".to_string()],
        direct_addr_count: 0,
        relay_only: true,
    };
    let link = build_handshake_link("Alice", "invite-key", &identity, &capsule);
    assert!(!link.contains('&'));

    let parsed = parse_handshake_link(&link).expect("generated link should parse");
    assert_eq!(parsed.label, "Alice");
    assert_eq!(parsed.capsule_addr, capsule.endpoint_addr);
    assert_eq!(parsed.peer_invite_key, "invite-key");
    assert_eq!(parsed.peer_identity_public_key, identity.public_key);
    assert_eq!(parsed.peer_identity_fingerprint, identity.fingerprint);
}

#[test]
fn two_isolated_peers_accept_each_others_links_and_derive_one_pairing() {
    let mut a = InnerState::new(StorageSettings::default());
    let mut b = InnerState::new(StorageSettings::default());
    a.settings.display_name = "Peer A".to_string();
    b.settings.display_name = "Peer B".to_string();
    let capsule_a = relay_capsule_settings();
    let capsule_b = relay_capsule_settings();
    let link_a = build_handshake_link(
        &a.settings.display_name,
        &a.client_invite_key,
        &a.identity_keypair.public_identity(),
        &capsule_a,
    );
    let link_b = build_handshake_link(
        &b.settings.display_name,
        &b.client_invite_key,
        &b.identity_keypair.public_identity(),
        &capsule_b,
    );

    apply_peer_settings_locked(
        &mut a,
        parse_handshake_link(&format!("  {link_b}\n"))
            .expect("peer B link should parse after clipboard whitespace trimming"),
    )
    .expect("peer A should accept peer B's relay-only link");
    apply_peer_settings_locked(
        &mut b,
        parse_handshake_link(&link_a).expect("peer A link should parse"),
    )
    .expect("peer B should accept peer A's relay-only link");

    assert_eq!(a.settings.peer.label, "Peer B");
    assert_eq!(b.settings.peer.label, "Peer A");
    assert!(!a.settings.peer.pairing_id.is_empty());
    assert_eq!(a.settings.peer.pairing_id, b.settings.peer.pairing_id);
    assert_eq!(
        a.settings.peer.relationship_id,
        b.settings.peer.relationship_id
    );
    assert!(a.allowed_pairing_ids.contains(&a.settings.peer.pairing_id));
    assert!(b.allowed_pairing_ids.contains(&b.settings.peer.pairing_id));
    assert_eq!(a.settings.contacts.len(), 1);
    assert_eq!(b.settings.contacts.len(), 1);
    assert_eq!(
        a.settings.contacts[0].relationship_id,
        a.settings.peer.relationship_id
    );
}

#[test]
fn retained_contacts_cannot_alias_one_authenticated_capsule_endpoint() {
    let mut inner = InnerState::new(StorageSettings::default());
    let capsule = relay_capsule_settings();
    let mut first = peer_settings("First", "invite_first_endpoint");
    first.capsule_addr = capsule.endpoint_addr.clone();
    apply_peer_settings_locked(&mut inner, first.clone()).unwrap();

    // Exact re-import remains idempotent for the same identity.
    apply_peer_settings_locked(&mut inner, first).unwrap();
    assert_eq!(inner.settings.contacts.len(), 1);
    let mut second = peer_settings("Second", "invite_second_endpoint");
    second.capsule_addr = capsule.endpoint_addr;
    let error = apply_peer_settings_locked(&mut inner, second).unwrap_err();
    assert!(error.message.contains("already assigned"));
}

#[test]
fn retained_contact_count_is_bounded() {
    let mut inner = InnerState::new(StorageSettings::default());
    for index in 0..MAX_RETAINED_RELATIONSHIPS {
        let relationship_id = format!("rel_existing_{index}");
        inner.relationships.insert(
            relationship_id.clone(),
            PeerSettings {
                relationship_id,
                ..PeerSettings::default()
            },
        );
    }
    let error = apply_peer_settings_locked(
        &mut inner,
        peer_settings("Overflow", "invite_relationship_overflow"),
    )
    .unwrap_err();
    assert!(error.message.contains("relationship limit"));
}

#[test]
fn rejects_lookalike_handshake_targets() {
    assert!(parse_handshake_link("securecomms://connect-attacker?invite=value").is_err());
}

#[test]
fn rejects_handshake_links_above_the_api_contract_limit() {
    let oversized = format!(
        "securecomms://connect?profile={}",
        "A".repeat(MAX_HANDSHAKE_LINK_BYTES)
    );
    assert!(parse_handshake_link(&oversized).is_err());
}

#[test]
fn rejects_unversioned_legacy_handshakes() {
    let link = "securecomms://connect?name=Peer&capsule=addr&invite=key&identity=public";
    assert!(parse_handshake_link(link).is_err());
}

#[test]
fn rejects_unknown_handshake_versions_and_identity_algorithms() {
    let profile = |version, algorithm| {
        URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "version": version,
                "name": "Peer",
                "identity": {
                    "algorithm": algorithm,
                    "publicKey": "public-key",
                    "fingerprint": "fingerprint",
                },
                "capsuleAddr": "capsule-address",
                "inviteKey": "invite-key",
            }))
            .unwrap(),
        )
    };

    let too_new = format!(
        "securecomms://connect?profile={}",
        profile(
            HANDSHAKE_PROFILE_VERSION + 1,
            crate::domain::identity::IDENTITY_ALGORITHM
        )
    );
    assert!(parse_handshake_link(&too_new).is_err());

    let too_old = format!(
        "securecomms://connect?profile={}",
        profile(
            MIN_HANDSHAKE_PROFILE_VERSION - 1,
            crate::domain::identity::IDENTITY_ALGORITHM
        )
    );
    assert!(parse_handshake_link(&too_old).is_err());

    let unknown_algorithm = format!(
        "securecomms://connect?profile={}",
        profile(HANDSHAKE_PROFILE_VERSION, "unknown-algorithm")
    );
    assert!(parse_handshake_link(&unknown_algorithm).is_err());
}

#[test]
fn legacy_profile_versions_pair_without_advertised_capabilities() {
    let legacy = format!(
        "securecomms://connect?profile={}",
        URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({
                "version": MIN_HANDSHAKE_PROFILE_VERSION,
                "name": "Legacy",
                "identity": {
                    "algorithm": crate::domain::identity::IDENTITY_ALGORITHM,
                    "publicKey": "public-key",
                    "fingerprint": "fingerprint",
                },
                "capsuleAddr": "capsule-address",
                "inviteKey": "invite-key",
            }))
            .unwrap(),
        )
    );
    let parsed = parse_handshake_link(&legacy).expect("v5 profile should parse");
    assert_eq!(parsed.peer_capabilities, None);
}

#[test]
fn advertised_capabilities_are_negotiated_down_to_local_support() {
    let identity = IdentityKeypair::generate().public_identity();
    let link = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&json!({
            "version": HANDSHAKE_PROFILE_VERSION,
            "name": "Newer Peer",
            "identity": {
                "algorithm": crate::domain::identity::IDENTITY_ALGORITHM,
                "publicKey": identity.public_key,
                "fingerprint": identity.fingerprint,
            },
            "capsuleAddr": "capsule-address",
            "inviteKey": "invite-key",
            "capabilities": ["chat", "futureCapability", "file_offer"],
        }))
        .unwrap(),
    );
    let parsed = parse_handshake_link(&format!("securecomms://connect?profile={link}"))
        .expect("v6 profile with capabilities should parse");
    assert_eq!(
        parsed.peer_capabilities,
        Some(vec!["chat".to_string(), "file_offer".to_string()])
    );
}

#[test]
fn generated_links_advertise_this_builds_capabilities() {
    let identity = IdentityKeypair::generate().public_identity();
    let capsule = CapsuleSettings {
        endpoint_id: "endpoint".to_string(),
        endpoint_addr: "capsule-address".to_string(),
        relay_urls: Vec::new(),
        direct_addr_count: 0,
        relay_only: true,
    };
    let link = build_handshake_link("Alice", "invite-key", &identity, &capsule);
    let parsed = parse_handshake_link(&link).expect("own link should parse");
    assert_eq!(
        parsed.peer_capabilities,
        Some(crate::transport::capabilities::supported_set())
    );
}

#[test]
fn rejects_malformed_advertised_capabilities() {
    let identity = IdentityKeypair::generate().public_identity();
    let link = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&json!({
            "version": HANDSHAKE_PROFILE_VERSION,
            "name": "Peer",
            "identity": {
                "algorithm": crate::domain::identity::IDENTITY_ALGORITHM,
                "publicKey": identity.public_key,
                "fingerprint": identity.fingerprint,
            },
            "capsuleAddr": "capsule-address",
            "inviteKey": "invite-key",
            "capabilities": ["not a valid token"],
        }))
        .unwrap(),
    );
    assert!(parse_handshake_link(&format!("securecomms://connect?profile={link}")).is_err());
}

#[test]
fn rejects_duplicate_or_extra_handshake_parameters() {
    let identity = IdentityKeypair::generate().public_identity();
    let capsule = CapsuleSettings {
        endpoint_id: "endpoint".to_string(),
        endpoint_addr: "capsule-address".to_string(),
        relay_urls: Vec::new(),
        direct_addr_count: 0,
        relay_only: true,
    };
    let link = build_handshake_link("Alice", "invite-key", &identity, &capsule);
    let profile = link.split_once("profile=").unwrap().1;

    assert!(
        parse_handshake_link(&format!(
            "securecomms://connect?profile={profile}&profile={profile}"
        ))
        .is_err()
    );
    assert!(parse_handshake_link(&format!("{link}&name=override")).is_err());
}

#[test]
fn reimporting_the_same_legacy_link_keeps_learned_capabilities() {
    let mut inner = InnerState::new(StorageSettings::default());
    let legacy = peer_settings("Legacy peer", "legacy_peer_invite");
    apply_peer_settings_locked(&mut inner, legacy.clone()).unwrap();
    assert_eq!(inner.settings.peer.peer_capabilities, None);

    // In-band feedback from an older receiver pruned one kind.
    inner.settings.peer.peer_capabilities =
        Some(vec!["chat".to_string(), "file_offer".to_string()]);
    let pairing_id = inner.settings.peer.pairing_id.clone();

    // Re-importing the same unversioned-capability link must not discard
    // what was learned about this pairing.
    apply_peer_settings_locked(&mut inner, legacy).unwrap();
    assert_eq!(inner.settings.peer.pairing_id, pairing_id);
    assert_eq!(
        inner.settings.peer.peer_capabilities,
        Some(vec!["chat".to_string(), "file_offer".to_string()])
    );
}

#[test]
fn fresh_advertisements_replace_previously_learned_capabilities() {
    let mut inner = InnerState::new(StorageSettings::default());
    let identity = IdentityKeypair::generate().public_identity();
    let mut rotated = peer_settings("Peer", "peer_invite_rotated");
    rotated.peer_identity_public_key = identity.public_key.clone();
    rotated.peer_identity_fingerprint = identity.fingerprint.clone();
    rotated.peer_capabilities = Some(vec![
        "chat".to_string(),
        crate::applets::file_transfer::FILE_STATUS_QUERY_KIND.to_string(),
    ]);
    apply_peer_settings_locked(&mut inner, rotated.clone()).unwrap();

    // The peer updates and re-pairs with a smaller advertisement.
    let mut updated = rotated;
    updated.peer_invite_key = "peer_invite_updated".to_string();
    updated.peer_capabilities = Some(vec!["chat".to_string()]);
    apply_peer_settings_locked(&mut inner, updated).unwrap();

    assert_eq!(
        inner.settings.peer.peer_capabilities,
        Some(vec!["chat".to_string()])
    );
}

#[test]
fn replay_history_remains_bounded_across_retained_relationships() {
    let mut inner = InnerState::new(StorageSettings::default());
    let first_peer = peer_settings("First peer", "first_peer_invite");
    apply_peer_settings_locked(&mut inner, first_peer.clone())
        .expect("first peer settings should be valid");
    inner.record_peer_envelope("seen-envelope".to_string());

    apply_peer_settings_locked(&mut inner, first_peer)
        .expect("unchanged peer settings should be valid");
    assert!(inner.peer_envelope_seen("seen-envelope"));

    apply_peer_settings_locked(
        &mut inner,
        peer_settings("Second peer", "second_peer_invite"),
    )
    .expect("replacement peer settings should be valid");
    assert!(inner.peer_envelope_seen("seen-envelope"));
}

#[test]
fn switching_relationships_retains_admission_and_conversation_history() {
    let mut inner = InnerState::new(StorageSettings::default());
    let first_peer = peer_settings("First peer", "first_peer_invite");
    apply_peer_settings_locked(&mut inner, first_peer.clone()).unwrap();
    let first_pairing = inner.settings.peer.pairing_id.clone();
    inner.settings.peer.verified = true;
    inner.record_peer_envelope("first-envelope".to_string());
    push_peer_message_locked(
        &mut inner,
        PeerMessageEntry {
            message_id: "first-message".to_string(),
            direction: "received".to_string(),
            received_at: "2026-08-16T00:00:00Z".to_string(),
            pairing_id: first_pairing.clone(),
            from_peer_id: "first".to_string(),
            from_display_name: "First".to_string(),
            payload: serde_json::json!({ "kind": "chat", "body": "private" }),
        },
    );

    apply_peer_settings_locked(
        &mut inner,
        peer_settings("Second peer", "second_peer_invite"),
    )
    .unwrap();
    let second_pairing = inner.settings.peer.pairing_id.clone();

    assert_ne!(first_pairing, second_pairing);
    assert_eq!(inner.allowed_pairing_ids.len(), 2);
    assert!(inner.allowed_pairing_ids.contains(&second_pairing));
    assert!(inner.allowed_pairing_ids.contains(&first_pairing));
    assert!(inner.peer_messages.contains_key(&first_pairing));
    assert!(inner.peer_envelope_seen("first-envelope"));
    assert!(inner.outbound_file_transfers.is_empty());
    assert!(inner.active_media_session.is_none());

    let first_relationship = inner
        .relationships
        .values()
        .find(|peer| peer.pairing_id == first_pairing)
        .unwrap()
        .relationship_id
        .clone();
    activate_relationship_locked(&mut inner, &first_relationship).unwrap();
    assert_eq!(inner.settings.peer.pairing_id, first_pairing);
    assert!(inner.settings.peer.verified);
    assert!(inner.peer_messages.contains_key(&first_pairing));
    assert!(inner.peer_envelope_seen("first-envelope"));
}

#[test]
fn consumed_local_invitation_does_not_change_an_existing_pairing() {
    let mut inner = InnerState::new(StorageSettings::default());
    let peer = peer_settings("First", "peer_invite_once");
    let consumed_local_invite = inner.client_invite_key.clone();
    apply_peer_settings_locked(&mut inner, peer.clone()).unwrap();
    let pairing_id = inner.settings.peer.pairing_id.clone();
    assert_eq!(inner.settings.peer.local_invite_key, consumed_local_invite);

    inner.client_invite_key = "osi_invite_next_contact_token_0000000000000000".to_string();
    apply_peer_settings_locked(&mut inner, peer).unwrap();

    assert_eq!(inner.settings.peer.pairing_id, pairing_id);
    assert_eq!(inner.settings.peer.local_invite_key, consumed_local_invite);
}

#[test]
fn verification_is_scoped_to_the_derived_pairing() {
    let mut inner = InnerState::new(StorageSettings::default());
    let first = peer_settings("First", "peer_invite_first");
    apply_peer_settings_locked(&mut inner, first.clone()).unwrap();
    inner.settings.peer.verified = true;

    apply_peer_settings_locked(&mut inner, first).unwrap();
    assert!(inner.settings.peer.verified);

    apply_peer_settings_locked(&mut inner, peer_settings("Second", "peer_invite_second")).unwrap();
    assert!(!inner.settings.peer.verified);
}

#[test]
fn invite_rotation_keeps_relationship_identity_but_rotates_pairing() {
    let mut inner = InnerState::new(StorageSettings::default());
    let identity = IdentityKeypair::generate().public_identity();
    let mut first = peer_settings("Peer", "peer_invite_first");
    first.peer_identity_public_key = identity.public_key.clone();
    first.peer_identity_fingerprint = identity.fingerprint.clone();
    apply_peer_settings_locked(&mut inner, first).unwrap();
    let relationship_id = inner.settings.peer.relationship_id.clone();
    let pairing_id = inner.settings.peer.pairing_id.clone();
    inner.settings.peer.verified = true;

    let mut rotated = peer_settings("Peer", "peer_invite_rotated");
    rotated.peer_identity_public_key = identity.public_key;
    rotated.peer_identity_fingerprint = identity.fingerprint;
    apply_peer_settings_locked(&mut inner, rotated).unwrap();

    assert_eq!(inner.settings.peer.relationship_id, relationship_id);
    assert_ne!(inner.settings.peer.pairing_id, pairing_id);
    assert!(!inner.settings.peer.verified);
}

#[test]
fn duplicate_message_id_never_produces_a_second_visible_message() {
    // Keep visible history idempotent independently of transport-level
    // replay checks. This also protects state restoration or future call
    // sites that submit the same authenticated message more than once.
    let mut inner = InnerState::new(StorageSettings::default());
    inner.settings.peer.pairing_id = "pair-test".to_string();
    let entry = PeerMessageEntry {
        message_id: "env-duplicate".to_string(),
        direction: "received".to_string(),
        received_at: "2026-07-20T00:00:00Z".to_string(),
        pairing_id: "pair-test".to_string(),
        from_peer_id: "peer".to_string(),
        from_display_name: "Peer".to_string(),
        payload: serde_json::json!({ "kind": "chat", "body": "hello" }),
    };
    push_peer_message_locked(&mut inner, entry.clone());
    push_peer_message_locked(&mut inner, entry);
    assert_eq!(
        inner.peer_messages["pair-test"].len(),
        1,
        "duplicate message_id must not produce a second visible message"
    );
}
