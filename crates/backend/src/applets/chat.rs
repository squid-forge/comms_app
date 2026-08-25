use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChatInput {
    pub body: String,
    /// Optional stable reference for the message this chat replies to. Chat
    /// replies use the shared envelope id; file replies use the transfer id
    /// because each side assigns the file-offer history entry a different id.
    /// Bounded by the message-id alphabet and length (see `valid_reference`).
    #[serde(default)]
    pub reply_to: String,
    /// Sender-generated request id used only to reconcile HTTP and WebSocket
    /// delivery acknowledgements in the local client.
    #[serde(default)]
    pub client_message_id: String,
}

#[cfg(test)]
pub(crate) fn payload_with_reply(body: String, reply_to: Option<&str>) -> Value {
    payload_with_reply_and_client_id(body, reply_to, None)
}

pub(crate) fn payload_with_reply_and_client_id(
    body: String,
    reply_to: Option<&str>,
    client_message_id: Option<&str>,
) -> Value {
    let mut fields = json!({
        "kind": "chat",
        "body": body,
    });
    if let Some(reply) = reply_to.filter(|value| !value.is_empty()) {
        fields["replyTo"] = json!(reply);
    }
    if let Some(client_message_id) = client_message_id.filter(|value| !value.is_empty()) {
        fields["clientMessageId"] = json!(client_message_id);
    }
    fields
}

/// Payload kind for a delete-for-both-parties request.
pub(crate) const CHAT_DELETE_KIND: &str = "chat_delete";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ChatDeleteInput {
    pub message_id: String,
}

pub(crate) fn delete_payload(message_id: String) -> Value {
    json!({
        "kind": CHAT_DELETE_KIND,
        "messageId": message_id,
    })
}

/// Payload kind for a delete-for-both-parties request that targets a file
/// offer. The peer removes the matching `file_offer` from history and deletes
/// the receive-cache copy of the file. The transfer id is the stable identifier
/// carried inside both sides' file-offer history entries.
pub(crate) const FILE_DELETE_KIND: &str = "file_delete";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileDeleteInput {
    pub transfer_id: String,
}

pub(crate) fn file_delete_payload(transfer_id: String) -> Value {
    json!({
        "kind": FILE_DELETE_KIND,
        "transferId": transfer_id,
    })
}

/// Payload kind for attaching or updating a note on a sent file. The peer
/// updates the matching `file_offer` payload's `caption` field, so the note
/// appears inline under the file bubble for both users.
pub(crate) const FILE_NOTE_KIND: &str = "file_note";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileNoteInput {
    pub transfer_id: String,
    pub note: String,
}

pub(crate) fn file_note_payload(transfer_id: String, note: String) -> Value {
    json!({
        "kind": FILE_NOTE_KIND,
        "transferId": transfer_id,
        "note": note,
    })
}

/// Authenticated control that removes conversation content on the receiving
/// peer without revoking the relationship, verification, or session keys.
pub(crate) const CONVERSATION_CLEAR_KIND: &str = "conversation_clear";

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ConversationClearInput {}

pub(crate) fn conversation_clear_payload() -> Value {
    json!({ "kind": CONVERSATION_CLEAR_KIND })
}

/// Bound for the optional `replyTo` field. Matches the message-id cap enforced
/// elsewhere (e.g. `client_delete_message`).
pub(crate) const REPLY_TO_MAX_CHARS: usize = 160;

/// Bound for the transfer id shared by `file_delete` and `file_note`.
pub(crate) const FILE_TRANSFER_ID_MAX_CHARS: usize = 120;

/// Bound for a file note. Matches the caption cap on `file_offer`.
pub(crate) const FILE_NOTE_MAX_CHARS: usize = 8_000;

pub(crate) fn valid_reference(value: &str, max_chars: usize) -> bool {
    !value.is_empty()
        && value.chars().count() <= max_chars
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_unknown_request_fields() {
        let input = serde_json::json!({
            "body": "hello",
            "unexpected": true,
        });
        assert!(serde_json::from_value::<ChatInput>(input).is_err());
    }

    #[test]
    fn chat_payload_omits_reply_to_when_absent() {
        assert_eq!(
            payload_with_reply("hi".to_string(), None),
            serde_json::json!({ "kind": "chat", "body": "hi" })
        );
    }

    #[test]
    fn chat_payload_with_reply_includes_reply_to() {
        assert_eq!(
            payload_with_reply("hi".to_string(), Some("msg-abc")),
            serde_json::json!({ "kind": "chat", "body": "hi", "replyTo": "msg-abc" })
        );
    }

    #[test]
    fn chat_payload_with_reply_ignores_empty_reply() {
        assert_eq!(
            payload_with_reply("hi".to_string(), Some("")),
            serde_json::json!({ "kind": "chat", "body": "hi" })
        );
    }

    #[test]
    fn chat_input_accepts_optional_reply_to() {
        let input: ChatInput =
            serde_json::from_value(serde_json::json!({ "body": "hi", "replyTo": "msg-1" }))
                .expect("optional replyTo is accepted");
        assert_eq!(input.body, "hi");
        assert_eq!(input.reply_to, "msg-1");
    }

    #[test]
    fn chat_input_defaults_reply_to_to_empty() {
        let input: ChatInput = serde_json::from_value(serde_json::json!({ "body": "hi" }))
            .expect("replyTo defaults to empty");
        assert_eq!(input.reply_to, "");
        assert_eq!(input.client_message_id, "");
    }

    #[test]
    fn chat_payload_carries_client_message_id_for_ack_reconciliation() {
        assert_eq!(
            payload_with_reply_and_client_id("hi".to_string(), Some("msg-abc"), Some("client-123")),
            serde_json::json!({
                "kind": "chat",
                "body": "hi",
                "replyTo": "msg-abc",
                "clientMessageId": "client-123"
            })
        );
    }

    #[test]
    fn chat_delete_payload_carries_only_the_message_id() {
        assert_eq!(
            delete_payload("env-123".to_string()),
            serde_json::json!({ "kind": "chat_delete", "messageId": "env-123" })
        );
    }

    #[test]
    fn rejects_unknown_chat_delete_fields() {
        let input = serde_json::json!({
            "messageId": "env-1",
            "unexpected": true,
        });
        assert!(serde_json::from_value::<ChatDeleteInput>(input).is_err());
    }

    #[test]
    fn file_delete_payload_carries_only_transfer_id() {
        assert_eq!(
            file_delete_payload("tx-1".to_string()),
            serde_json::json!({ "kind": "file_delete", "transferId": "tx-1" })
        );
    }

    #[test]
    fn rejects_unknown_file_delete_fields() {
        let input = serde_json::json!({
            "transferId": "tx-1",
            "unexpected": true,
        });
        assert!(serde_json::from_value::<FileDeleteInput>(input).is_err());
    }

    #[test]
    fn file_note_payload_carries_transfer_id_and_note() {
        assert_eq!(
            file_note_payload("tx-9".to_string(), "see attached".to_string()),
            serde_json::json!({
                "kind": "file_note",
                "transferId": "tx-9",
                "note": "see attached",
            })
        );
    }

    #[test]
    fn conversation_clear_payload_has_no_untrusted_scope_fields() {
        assert_eq!(
            conversation_clear_payload(),
            serde_json::json!({ "kind": "conversation_clear" })
        );
        assert!(serde_json::from_value::<ConversationClearInput>(serde_json::json!({})).is_ok());
        assert!(
            serde_json::from_value::<ConversationClearInput>(
                serde_json::json!({ "pairingId": "client-controlled" })
            )
            .is_err()
        );
    }

    #[test]
    fn rejects_unknown_file_note_fields() {
        let input = serde_json::json!({
            "transferId": "tx-1",
            "note": "hi",
            "unexpected": true,
        });
        assert!(serde_json::from_value::<FileNoteInput>(input).is_err());
    }

    #[test]
    fn control_references_use_the_bounded_token_alphabet() {
        assert!(valid_reference("file-offer_123", 160));
        assert!(!valid_reference("", 160));
        assert!(!valid_reference("../file", 160));
        assert!(!valid_reference("not a token", 160));
        assert!(!valid_reference(&"a".repeat(161), 160));
    }
}
