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
use crate::transport::capsule::CapsuleSettings;

pub(crate) const MAX_HANDSHAKE_LINK_BYTES: usize = 8 * 1024;
const HANDSHAKE_PROFILE_VERSION: u32 = 6;
/// Profiles below this cannot pair with this build; pairing is interactive,
/// so a hard fail with a clear message beats silent capability downgrades.
const MIN_HANDSHAKE_PROFILE_VERSION: u32 = 5;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandshakeProfile {
    version: u32,
    name: String,
    identity: HandshakeIdentity,
    capsule_addr: String,
    invite_key: String,
    /// Advertised protocol capabilities (profile v6+). Absent in v5.
    #[serde(default)]
    capabilities: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct HandshakeIdentity {
    algorithm: String,
    public_key: String,
    fingerprint: String,
}

pub(crate) fn push_peer_message_locked(
    inner: &mut InnerState,
    entry: PeerMessageEntry,
) -> Vec<PeerMessageEntry> {
    let pairing_id = entry.pairing_id.clone();
    let messages = inner.peer_messages.entry(pairing_id.clone()).or_default();
    if messages
        .iter()
        .any(|message| message.message_id == entry.message_id)
    {
        return Vec::new();
    }
    messages.push(entry);
    let evicted = crate::domain::history_window::trim(messages);
    if !evicted.is_empty() {
        inner.history_trimmed.insert(pairing_id);
    }
    evicted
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
    let relay_ready = !capsule.relay_only || !capsule.relay_urls.is_empty();
    let handshake_link = if relay_ready {
        build_handshake_link(
            &inner.settings.display_name,
            &inner.client_invite_key,
            &inner.identity_keypair.public_identity(),
            &capsule,
        )
    } else {
        String::new()
    };
    HandshakeLinkResponse {
        handshake_link,
        relay_ready,
    }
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
        "capabilities": crate::transport::capabilities::supported_set(),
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
    if !(MIN_HANDSHAKE_PROFILE_VERSION..=HANDSHAKE_PROFILE_VERSION).contains(&profile.version) {
        return Err(format!(
            "peer handshake profile version {} is not supported; update the app on one device and pair again",
            profile.version
        ));
    }
    if profile.identity.algorithm != IDENTITY_ALGORITHM {
        return Err("unsupported peer identity algorithm".to_string());
    }
    if profile.capabilities.len() > 32
        || profile
            .capabilities
            .iter()
            .any(|capability| !crate::transport::capabilities::valid_capability_token(capability))
    {
        return Err("peer handshake capabilities are invalid".to_string());
    }
    // A v5 peer advertises nothing: `None` keeps the legacy capability
    // assumptions until in-band feedback establishes its actual support.
    let peer_capabilities = (profile.version >= HANDSHAKE_PROFILE_VERSION)
        .then(|| crate::transport::capabilities::negotiate(&profile.capabilities));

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
        peer_capabilities,
        pairing_hybrid_secret: String::new(),
        pairing_hybrid_pairing_id: String::new(),
        pairing_hybrid_ready: false,
        pairing_hybrid_confirm: None,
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
#[path = "settings_protocol_tests.rs"]
mod handshake_tests;
