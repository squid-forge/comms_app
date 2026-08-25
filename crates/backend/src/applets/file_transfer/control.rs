use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::FileTransferError;

pub(crate) const FILE_TRANSFER_CONTROL_KIND: &str = "file_transfer_control";

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileTransferControl {
    pub(crate) transfer_id: String,
    pub(crate) paused: bool,
}

pub(crate) fn validate_control(input: &FileTransferControl) -> Result<(), FileTransferError> {
    if input.transfer_id.is_empty()
        || input.transfer_id.chars().count() > 120
        || !input
            .transfer_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    {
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
}
