use anyhow::Result;
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::Deserialize;
use serde_json::json;
use std::{collections::HashMap, fmt::Write as FmtWrite};

use crate::applets;
use crate::domain::config::*;
use crate::domain::identity::{IDENTITY_ALGORITHM, PublicIdentity};
use crate::domain::state::*;
use crate::domain::storage::*;
use crate::server::runtime::*;
use crate::transport::capsule::CapsuleSettings;

pub(crate) const MAX_HANDSHAKE_LINK_BYTES: usize = 8 * 1024;
const HANDSHAKE_PROFILE_VERSION: u32 = 5;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandshakeProfile {
    version: u32,
    name: String,
    identity: HandshakeIdentity,
    capsule_addr: String,
    invite_key: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandshakeIdentity {
    algorithm: String,
    public_key: String,
    fingerprint: String,
}

pub(crate) fn push_peer_message_locked(inner: &mut InnerState, entry: PeerMessageEntry) {
    let messages = inner
        .peer_messages
        .entry(entry.pairing_id.clone())
        .or_default();
    if messages
        .iter()
        .any(|message| message.message_id == entry.message_id)
    {
        return;
    }
    messages.push(entry);
    while messages.len() > HISTORY_LIMIT {
        messages.remove(0);
    }
}

#[cfg(test)]
use super::relationship_store::MAX_RETAINED_RELATIONSHIPS;
pub(crate) use super::relationship_store::{
    activate_relationship_locked, apply_peer_settings_locked, remove_relationship_locked,
};
pub(crate) fn bootstrap_response(
    state: &AppState,
    settings: Settings,
    cache: &applets::file_transfer::ReceiveCacheContext,
) -> BootstrapResponse {
    BootstrapResponse {
        settings,
        files: file_settings(state, cache),
        protocol: protocol_config(),
    }
}

pub(crate) fn settings_event(state: &AppState, inner: &InnerState) -> WsEvent {
    WsEvent {
        event_type: "settings".to_string(),
        direction: None,
        pairing_id: None,
        settings: Some(state.settings_snapshot(inner)),
        message: None,
        transfer: None,
    }
}

pub(crate) fn handshake_link_response(
    state: &AppState,
    inner: &InnerState,
) -> HandshakeLinkResponse {
    let capsule = state.capsule.settings();
    let handshake_link = build_handshake_link(
        &inner.settings.display_name,
        &inner.client_invite_key,
        &inner.identity_keypair.public_identity(),
        &capsule,
    );
    HandshakeLinkResponse { handshake_link }
}

pub(crate) fn build_handshake_link(
    display_name: &str,
    invite_key: &str,
    identity: &PublicIdentity,
    capsule: &CapsuleSettings,
) -> String {
    let profile = json!({
        "version": HANDSHAKE_PROFILE_VERSION,
        "name": display_name,
        "identity": identity,
        "capsuleAddr": capsule.endpoint_addr,
        "inviteKey": invite_key,
    });
    let profile_param = serde_json::to_vec(&profile)
        .map(|bytes| URL_SAFE_NO_PAD.encode(bytes))
        .unwrap_or_default();

    let mut url = String::from("securecomms://connect");
    append_query_param(&mut url, "profile", &profile_param);
    url
}

pub(crate) fn parse_handshake_link(link: &str) -> Result<PeerSettings, String> {
    let text = link.trim();
    if text.len() > MAX_HANDSHAKE_LINK_BYTES {
        return Err("peer handshake link is too large".to_string());
    }
    let (target, query) = text
        .split_once('?')
        .ok_or_else(|| "peer handshake link is missing query parameters".to_string())?;
    if target != "securecomms://connect" {
        return Err("peer handshake link must start with securecomms://connect".to_string());
    }
    let params = parse_query_params(query)?;
    if params.len() != 1 {
        return Err("peer handshake link must contain exactly one profile parameter".to_string());
    }
    let encoded_profile = params
        .get("profile")
        .ok_or_else(|| "peer handshake link is missing its versioned profile".to_string())?;
    let profile = decode_handshake_profile(encoded_profile)?;
    if profile.version != HANDSHAKE_PROFILE_VERSION {
        return Err(format!(
            "unsupported peer handshake profile version {}",
            profile.version
        ));
    }
    if profile.identity.algorithm != IDENTITY_ALGORITHM {
        return Err("unsupported peer identity algorithm".to_string());
    }

    let label = profile.name;
    let capsule_addr = profile.capsule_addr;
    let peer_invite_key = profile.invite_key;
    let peer_identity_public_key = profile.identity.public_key;
    let peer_identity_fingerprint = profile.identity.fingerprint;
    if capsule_addr.is_empty() || peer_invite_key.is_empty() || peer_identity_public_key.is_empty()
    {
        return Err(
            "peer handshake link must include capsule, invite, and identity fields".to_string(),
        );
    }

    Ok(PeerSettings {
        label,
        capsule_addr,
        peer_invite_key,
        peer_identity_public_key,
        peer_identity_fingerprint,
        local_invite_key: String::new(),
        relationship_id: String::new(),
        pairing_id: String::new(),
        verified: false,
    })
}

pub(crate) fn parse_query_params(query: &str) -> Result<HashMap<String, String>, String> {
    let mut params = HashMap::new();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = url_query_decode(key)?;
        if params.insert(key, url_query_decode(value)?).is_some() {
            return Err("peer handshake link contains a duplicate parameter".to_string());
        }
    }
    Ok(params)
}

fn decode_handshake_profile(value: &str) -> Result<HandshakeProfile, String> {
    let bytes = URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .map_err(|_| "peer handshake profile is not valid base64url".to_string())?;
    serde_json::from_slice(&bytes)
        .map_err(|_| "peer handshake profile has an invalid structure".to_string())
}

pub(crate) fn append_query_param(url: &mut String, key: &str, value: &str) {
    url.push(if url.contains('?') { '&' } else { '?' });
    url.push_str(&url_query_encode(key));
    url.push('=');
    url.push_str(&url_query_encode(value));
}

pub(crate) fn url_query_encode(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    encoded
}

pub(crate) fn url_query_decode(value: &str) -> Result<String, String> {
    let bytes = value.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' => {
                if index + 2 >= bytes.len() {
                    return Err("peer handshake link has malformed percent encoding".to_string());
                }
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).map_err(|_| {
                    "peer handshake link has malformed percent encoding".to_string()
                })?;
                let byte = u8::from_str_radix(hex, 16).map_err(|_| {
                    "peer handshake link has malformed percent encoding".to_string()
                })?;
                decoded.push(byte);
                index += 3;
            }
            b'+' => {
                decoded.push(b' ');
                index += 1;
            }
            byte => {
                decoded.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8(decoded).map_err(|_| "peer handshake link is not valid UTF-8".to_string())
}

pub(crate) fn protocol_config() -> ProtocolConfig {
    ProtocolConfig {
        file: FileProtocolConfig {
            chunk_bytes: applets::file_transfer::MAX_FILE_CHUNK_BYTES,
            batch_chunks: applets::file_transfer::MAX_FILE_BATCH_CHUNKS,
        },
        media: MediaProtocolConfig {
            packet_bytes: applets::iroh_media::MAX_PACKET_RAW_BYTES,
            batch_packets: applets::iroh_media::MAX_PACKET_BATCH_PACKETS,
            recorder_slice_ms: applets::iroh_media::RECORDER_SLICE_MS,
            max_pending_blobs: applets::iroh_media::MAX_PENDING_BLOBS,
            max_partial_packets: 32,
            max_remote_queue: 6,
            qualities: vec![
                MediaQualityConfig {
                    quality: "low",
                    resolution: "480p",
                    width: 854,
                    height: 480,
                    fps: 10,
                    video_bitrate: 48_000,
                    audio_bitrate: 24_000,
                },
                MediaQualityConfig {
                    quality: "balanced",
                    resolution: "480p",
                    width: 854,
                    height: 480,
                    fps: 15,
                    video_bitrate: 96_000,
                    audio_bitrate: 24_000,
                },
                MediaQualityConfig {
                    quality: "high",
                    resolution: "720p",
                    width: 1280,
                    height: 720,
                    fps: 24,
                    video_bitrate: 220_000,
                    audio_bitrate: 24_000,
                },
            ],
        },
    }
}

#[cfg(test)]
mod tests {
    use super::{
        HANDSHAKE_PROFILE_VERSION, MAX_HANDSHAKE_LINK_BYTES, MAX_RETAINED_RELATIONSHIPS,
        activate_relationship_locked, apply_peer_settings_locked, build_handshake_link,
        parse_handshake_link, push_peer_message_locked,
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

        let unknown_version = format!(
            "securecomms://connect?profile={}",
            profile(6, crate::domain::identity::IDENTITY_ALGORITHM)
        );
        assert!(parse_handshake_link(&unknown_version).is_err());

        let unknown_algorithm = format!(
            "securecomms://connect?profile={}",
            profile(HANDSHAKE_PROFILE_VERSION, "unknown-algorithm")
        );
        assert!(parse_handshake_link(&unknown_algorithm).is_err());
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

        apply_peer_settings_locked(&mut inner, peer_settings("Second", "peer_invite_second"))
            .unwrap();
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
}
