//! Peer protocol capability registry and negotiation.
//!
//! Payload kinds double as capability tokens, so a capability set fully
//! describes what one build will accept. Peers advertise their set in the
//! handshake profile (v6+) and in every unsupported-kind rejection; the
//! intersection governs what this build sends. Relationships paired before
//! advertisement (profile v5) keep the legacy set below until in-band
//! feedback establishes the peer's actual support.

use serde_json::Value;

use crate::applets::file_transfer::{
    FILE_STATUS_QUERY_KIND, FILE_TRANSFER_CONTROL_KIND, FILE_TRANSFER_STATUS_KIND,
};
use crate::transport::file_consent::FILE_CONSENT_QUERY;

pub(crate) const CAPABILITY_FILE_RESUME_DIRECTION: &str = "fileResumeDirection";

/// Every payload kind this build accepts, plus field-level capabilities.
pub(crate) const SUPPORTED_CAPABILITIES: &[&str] = &[
    "chat",
    "chat_delete",
    "conversation_clear",
    "file_delete",
    "file_note",
    "file_offer",
    "file_chunk",
    "file_chunk_batch",
    FILE_TRANSFER_CONTROL_KIND,
    FILE_TRANSFER_STATUS_KIND,
    FILE_STATUS_QUERY_KIND,
    FILE_CONSENT_QUERY,
    crate::web::status::QUERY,
    "iroh_media_control",
    "iroh_media_packet",
    "iroh_media_packet_batch",
    crate::transport::pq_upgrade::PQ_OFFER_KIND,
    CAPABILITY_FILE_RESUME_DIRECTION,
];

/// Assumed support for peers that advertise nothing (profile v5): the payload
/// kinds of the previous protocol generation and no field-level additions.
pub(crate) const LEGACY_CAPABILITIES: &[&str] = &[
    "chat",
    "chat_delete",
    "conversation_clear",
    "file_delete",
    "file_note",
    "file_offer",
    "file_chunk",
    "file_chunk_batch",
    FILE_TRANSFER_CONTROL_KIND,
    FILE_TRANSFER_STATUS_KIND,
    FILE_STATUS_QUERY_KIND,
    "iroh_media_control",
    "iroh_media_packet",
    "iroh_media_packet_batch",
];

const MAX_ADVERTISED_CAPABILITIES: usize = 32;
const MAX_CAPABILITY_CHARS: usize = 64;

pub(crate) fn supported_set() -> Vec<String> {
    SUPPORTED_CAPABILITIES
        .iter()
        .map(|value| value.to_string())
        .collect()
}

/// Intersection of an advertised set with this build's support, in this
/// build's canonical order, without duplicates.
pub(crate) fn negotiate(advertised: &[String]) -> Vec<String> {
    SUPPORTED_CAPABILITIES
        .iter()
        .filter(|capability| advertised.iter().any(|value| value == *capability))
        .map(|capability| capability.to_string())
        .collect()
}

/// Whether a relationship permits one capability. `None` means the peer never
/// advertised a set, so the legacy assumptions apply.
pub(crate) fn allows(peer: Option<&[String]>, capability: &str) -> bool {
    match peer {
        Some(advertised) => advertised.iter().any(|value| value == capability),
        None => LEGACY_CAPABILITIES.contains(&capability),
    }
}

/// The effective set after learning that one capability is unsupported.
pub(crate) fn without(peer: Option<&[String]>, capability: &str) -> Vec<String> {
    let effective: Vec<String> = match peer {
        Some(advertised) => advertised.to_vec(),
        None => LEGACY_CAPABILITIES
            .iter()
            .map(|value| value.to_string())
            .collect(),
    };
    effective
        .into_iter()
        .filter(|value| value.as_str() != capability)
        .collect()
}

/// Parse an in-band advertised set from a rejection response. Returns `None`
/// for malformed input; an empty list is preserved as a valid advertisement.
pub(crate) fn parse_advertised(value: Option<&Value>) -> Option<Vec<String>> {
    let list = value?.as_array()?;
    if list.len() > MAX_ADVERTISED_CAPABILITIES {
        return None;
    }
    let mut advertised = Vec::with_capacity(list.len());
    for entry in list {
        let token = entry.as_str()?;
        if !valid_capability_token(token) {
            return None;
        }
        advertised.push(token.to_string());
    }
    Some(advertised)
}

/// Validate one profile-embedded capability token.
pub(crate) fn valid_capability_token(token: &str) -> bool {
    !token.is_empty()
        && token.chars().count() <= MAX_CAPABILITY_CHARS
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn negotiation_keeps_only_supported_capabilities_without_duplicates() {
        let advertised = [
            "chat".to_string(),
            "chat".to_string(),
            "futureKind".to_string(),
            CAPABILITY_FILE_RESUME_DIRECTION.to_string(),
        ];
        assert_eq!(
            negotiate(&advertised),
            vec![
                "chat".to_string(),
                CAPABILITY_FILE_RESUME_DIRECTION.to_string()
            ]
        );
        assert!(negotiate(&[]).is_empty());
    }

    #[test]
    fn legacy_peers_support_kinds_but_not_field_additions() {
        let legacy = None;
        assert!(allows(legacy, "file_status_query"));
        assert!(allows(legacy, "file_chunk_batch"));
        assert!(!allows(legacy, CAPABILITY_FILE_RESUME_DIRECTION));

        let advertised = vec!["chat".to_string()];
        assert!(allows(Some(&advertised), "chat"));
        assert!(!allows(Some(&advertised), "file_status_query"));
    }

    #[test]
    fn learning_removes_exactly_the_rejected_capability() {
        let effective = without(None, FILE_STATUS_QUERY_KIND);
        assert!(!allows(Some(&effective), FILE_STATUS_QUERY_KIND));
        assert!(allows(Some(&effective), "file_chunk"));
        assert!(!allows(
            Some(&without(Some(&effective), CAPABILITY_FILE_RESUME_DIRECTION)),
            CAPABILITY_FILE_RESUME_DIRECTION
        ));
    }

    #[test]
    fn every_advertised_capability_is_bounded() {
        assert!(valid_capability_token("file_status_query"));
        assert!(!valid_capability_token("file status"));
        assert!(!valid_capability_token(""));
        assert!(!valid_capability_token(&"x".repeat(65)));

        let parsed = parse_advertised(Some(&serde_json::json!(["chat", "file_offer"])));
        assert_eq!(
            parsed,
            Some(vec!["chat".to_string(), "file_offer".to_string()])
        );
        assert!(parse_advertised(Some(&serde_json::json!(["not valid"]))).is_none());
        assert!(parse_advertised(Some(&serde_json::json!([]))).is_some());
        assert!(parse_advertised(None).is_none());
    }

    #[test]
    fn every_supported_kind_is_accepted_by_inbound_dispatch() {
        // The registry must not drift from the dispatch table: each kind it
        // lists has to decode or produce a kind-specific rejection, proving
        // canonical_inbound_payload recognizes it.
        for capability in SUPPORTED_CAPABILITIES {
            if *capability == CAPABILITY_FILE_RESUME_DIRECTION {
                continue;
            }
            let payload = serde_json::json!({ "kind": capability });
            match crate::transport::payload::canonical_inbound_payload(&payload) {
                Ok(_) => {}
                Err(error) => assert_ne!(
                    error.message, "unsupported inbound payload kind",
                    "dispatch no longer recognizes {capability}"
                ),
            }
        }
    }
}
