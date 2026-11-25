//! Bounds for retained conversation entries and metadata for the local timeline.

use serde::Serialize;
use serde_json::Value;

use crate::domain::state::{InnerState, PeerMessageEntry};
use crate::server::runtime::HISTORY_LIMIT;

// A profile can retain 64 contacts. Budget each window independently so
// growth in one conversation cannot silently evict a different conversation.
const HISTORY_BYTES: usize = 512 * 1024;
const WARNING_ENTRIES: usize = HISTORY_LIMIT * 4 / 5;
const WARNING_BYTES: usize = HISTORY_BYTES * 3 / 4;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryWindow {
    near_limit: bool,
    trimmed: bool,
    oldest_message_id: Option<String>,
    can_save_checkpoint: bool,
}

pub(crate) fn window(
    inner: &InnerState,
    pairing_id: &str,
    can_save_checkpoint: bool,
) -> HistoryWindow {
    let messages = inner
        .peer_messages
        .get(pairing_id)
        .map_or(&[][..], Vec::as_slice);
    HistoryWindow {
        near_limit: messages.len() >= WARNING_ENTRIES || retained_bytes(messages) >= WARNING_BYTES,
        trimmed: inner.history_trimmed.contains(pairing_id),
        oldest_message_id: messages.first().map(|entry| entry.message_id.clone()),
        can_save_checkpoint,
    }
}

pub(crate) fn trim(messages: &mut Vec<PeerMessageEntry>) -> Vec<PeerMessageEntry> {
    let mut bytes = retained_bytes(messages);
    let mut remove = 0;
    while messages.len() - remove > HISTORY_LIMIT || bytes > HISTORY_BYTES {
        bytes = bytes.saturating_sub(entry_bytes(&messages[remove]));
        remove += 1;
    }
    messages.drain(..remove).collect()
}

fn retained_bytes(messages: &[PeerMessageEntry]) -> usize {
    messages.iter().map(entry_bytes).sum()
}

fn entry_bytes(entry: &PeerMessageEntry) -> usize {
    std::mem::size_of::<PeerMessageEntry>()
        + entry.message_id.capacity()
        + entry.direction.capacity()
        + entry.received_at.capacity()
        + entry.pairing_id.capacity()
        + entry.from_peer_id.capacity()
        + entry.from_display_name.capacity()
        + value_bytes(&entry.payload)
}

fn value_bytes(value: &Value) -> usize {
    let nested = match value {
        Value::String(text) => text.capacity(),
        Value::Array(items) => items.iter().map(value_bytes).sum(),
        Value::Object(fields) => fields
            .iter()
            .map(|(key, value)| 64 + key.capacity() + value_bytes(value))
            .sum(),
        _ => 0,
    };
    std::mem::size_of::<Value>() + nested
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::transport::settings_protocol::push_peer_message_locked;
    use serde_json::json;

    fn entry(index: usize, text: &str) -> PeerMessageEntry {
        PeerMessageEntry {
            message_id: index.to_string(),
            direction: "received".into(),
            received_at: String::new(),
            pairing_id: "pair".into(),
            from_peer_id: String::new(),
            from_display_name: String::new(),
            payload: json!({"kind":"chat","body":text}),
        }
    }

    #[test]
    fn warns_before_count_limit_and_marks_eviction() {
        let mut inner = InnerState::new(Default::default());
        for index in 0..WARNING_ENTRIES {
            assert!(!window(&inner, "pair", false).near_limit);
            assert!(push_peer_message_locked(&mut inner, entry(index, "chat")).is_empty());
        }
        assert!(window(&inner, "pair", true).near_limit);
        assert!(!window(&inner, "pair", true).trimmed);
        for index in WARNING_ENTRIES..=HISTORY_LIMIT {
            push_peer_message_locked(&mut inner, entry(index, "chat"));
        }
        let window = window(&inner, "pair", true);
        assert!(window.trimmed);
        assert_eq!(window.oldest_message_id.as_deref(), Some("1"));
    }

    #[test]
    fn trims_large_entries_before_the_count_limit() {
        let text = "a".repeat(24 * 1024);
        let mut inner = InnerState::new(Default::default());
        for index in 0..95 {
            push_peer_message_locked(&mut inner, entry(index, &text));
        }
        let messages = &inner.peer_messages["pair"];
        assert!(messages.len() < 95);
        assert!(retained_bytes(messages) <= HISTORY_BYTES);
        assert_eq!(messages.last().unwrap().message_id, "94");
        assert!(window(&inner, "pair", false).trimmed);
        assert!(!window(&inner, "other", false).trimmed);
    }
}
