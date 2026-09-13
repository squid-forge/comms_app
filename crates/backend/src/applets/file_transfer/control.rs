use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::FileTransferError;

pub(crate) const FILE_TRANSFER_CONTROL_KIND: &str = "file_transfer_control";
pub(crate) const FILE_TRANSFER_STATUS_KIND: &str = "file_transfer_status";
pub(crate) const FILE_STATUS_QUERY_KIND: &str = "file_status_query";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileTransferControl {
    pub(crate) transfer_id: String,
    pub(crate) paused: bool,
}

pub(crate) fn validate_control(input: &FileTransferControl) -> Result<(), FileTransferError> {
    if !super::valid_transfer_id(&input.transfer_id) {
        return Err(FileTransferError::BadRequest(
            "invalid file transfer control".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn control_payload(input: &FileTransferControl) -> Value {
    json!({
        "kind": FILE_TRANSFER_CONTROL_KIND,
        "transferId": input.transfer_id,
        "paused": input.paused,
    })
}

pub(crate) fn parse_control_payload(payload: &Value) -> Option<FileTransferControl> {
    if payload.get("kind").and_then(Value::as_str) != Some(FILE_TRANSFER_CONTROL_KIND) {
        return None;
    }
    let mut fields = payload.as_object()?.clone();
    fields.remove("kind");
    serde_json::from_value(Value::Object(fields)).ok()
}

/// Receiver-to-sender transfer status report. Pushed when the receiver
/// completes a transfer so a sender whose delivery loop lost the final
/// acknowledgement still learns the file was received.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileTransferStatus {
    pub(crate) transfer_id: String,
    pub(crate) content_sha256: String,
    pub(crate) total_chunks: usize,
    pub(crate) received_chunks: usize,
    pub(crate) complete: bool,
}

pub(crate) fn validate_status(input: &FileTransferStatus) -> Result<(), FileTransferError> {
    if !super::valid_transfer_id(&input.transfer_id) {
        return Err(FileTransferError::BadRequest(
            "invalid file transfer status".to_string(),
        ));
    }
    if !super::valid_content_sha256(&input.content_sha256)
        || input.total_chunks == 0
        || input.total_chunks > super::MAX_FILE_CHUNKS
        || !input.complete
        || input.received_chunks != input.total_chunks
    {
        return Err(FileTransferError::BadRequest(
            "invalid file transfer status".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn status_payload(input: &FileTransferStatus) -> Value {
    json!({
        "kind": FILE_TRANSFER_STATUS_KIND,
        "transferId": input.transfer_id,
        "contentSha256": input.content_sha256,
        "totalChunks": input.total_chunks,
        "receivedChunks": input.received_chunks,
        "complete": input.complete,
    })
}

/// Sender-to-receiver request for the receiver's current durable transfer
/// status. Lets sender restart recovery heal a completion whose delivery
/// response and completion push were both lost, without browser activity.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileStatusQuery {
    pub(crate) transfer_id: String,
}

pub(crate) fn validate_status_query(input: &FileStatusQuery) -> Result<(), FileTransferError> {
    if !super::valid_transfer_id(&input.transfer_id) {
        return Err(FileTransferError::BadRequest(
            "invalid file status query".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn status_query_payload(input: &FileStatusQuery) -> Value {
    json!({
        "kind": FILE_STATUS_QUERY_KIND,
        "transferId": input.transfer_id,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn control_is_bounded_and_canonical() {
        let input = FileTransferControl {
            transfer_id: "file-123".to_string(),
            paused: true,
        };
        assert!(validate_control(&input).is_ok());
        assert_eq!(
            control_payload(&input),
            json!({
                "kind": "file_transfer_control",
                "transferId": "file-123",
                "paused": true,
            })
        );
        assert!(parse_control_payload(&control_payload(&input)).is_some());
    }

    #[test]
    fn incomplete_status_cannot_authorize_completion_or_spool_removal() {
        let incomplete = FileTransferStatus {
            transfer_id: "file-123".to_string(),
            content_sha256: "a".repeat(64),
            total_chunks: 3,
            received_chunks: 2,
            complete: false,
        };
        assert!(validate_status(&incomplete).is_err());
    }

    #[test]
    fn status_is_bounded_and_canonical() {
        let input = FileTransferStatus {
            transfer_id: "file-123".to_string(),
            content_sha256: "a".repeat(64),
            total_chunks: 3,
            received_chunks: 3,
            complete: true,
        };
        assert!(validate_status(&input).is_ok());
        assert_eq!(
            status_payload(&input),
            json!({
                "kind": "file_transfer_status",
                "transferId": "file-123",
                "contentSha256": "a".repeat(64),
                "totalChunks": 3,
                "receivedChunks": 3,
                "complete": true,
            })
        );

        let inconsistent = FileTransferStatus {
            received_chunks: 2,
            complete: true,
            ..input.clone()
        };
        assert!(validate_status(&inconsistent).is_err());
        let overflowing = FileTransferStatus {
            received_chunks: 4,
            complete: true,
            ..input
        };
        assert!(validate_status(&overflowing).is_err());
    }

    #[test]
    fn status_query_is_bounded_and_canonical() {
        let input = FileStatusQuery {
            transfer_id: "file-123".to_string(),
        };
        assert!(validate_status_query(&input).is_ok());
        assert_eq!(
            status_query_payload(&input),
            json!({
                "kind": "file_status_query",
                "transferId": "file-123",
            })
        );
        for invalid in ["", "../file", "file with spaces", &"x".repeat(200)] {
            assert!(
                validate_status_query(&FileStatusQuery {
                    transfer_id: invalid.to_string(),
                })
                .is_err(),
                "invalid transfer id must be rejected"
            );
        }
    }
}
