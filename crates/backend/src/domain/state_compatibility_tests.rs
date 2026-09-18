//! Cross-version state compatibility tests: persisted profiles written by
//! older builds must restore into current relationships without data loss.

use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::Value;
use zeroize::Zeroizing;

#[test]
fn negotiated_peer_capabilities_survive_persistence_and_restore() {
    let mut inner = InnerState::new(StorageSettings::default());
    let identity = IdentityKeypair::generate().public_identity();
    apply_peer_settings_locked(
        &mut inner,
        PeerSettings {
            label: "Negotiated peer".to_string(),
            peer_invite_key: "negotiated_peer_invite".to_string(),
            peer_identity_public_key: identity.public_key,
            peer_identity_fingerprint: identity.fingerprint,
            peer_capabilities: Some(vec!["chat".to_string()]),
            ..PeerSettings::default()
        },
    )
    .unwrap();

    let persisted =
        PersistedAppState::from_inner(&inner, Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])));
    let restored = InnerState::from_persisted(persisted).unwrap();
    assert_eq!(
        restored.settings.peer.peer_capabilities,
        Some(vec!["chat".to_string()])
    );

    // Profiles written before capability negotiation restore to the legacy
    // assumptions rather than failing to load.
    let mut legacy = serde_json::to_value(PersistedAppState::from_inner(
        &restored,
        Zeroizing::new(URL_SAFE_NO_PAD.encode([4u8; 32])),
    ))
    .unwrap();
    let strip = |value: &mut Value| {
        value
            .as_object_mut()
            .expect("peer settings are an object")
            .remove("peerCapabilities");
    };
    strip(&mut legacy["peer"]);
    for relationship in legacy["relationships"].as_array_mut().expect("list") {
        strip(relationship);
    }
    let legacy: InnerState =
        InnerState::from_persisted(serde_json::from_value(legacy).unwrap()).unwrap();
    assert_eq!(legacy.settings.peer.peer_capabilities, None);
}
