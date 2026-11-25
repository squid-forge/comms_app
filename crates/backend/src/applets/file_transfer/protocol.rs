//! File-transfer wire types, payload canonicalization, and validation.

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

use super::{
    FileTransferError, MAX_CAPTION_CHARS, MAX_FILE_BATCH_BASE64_CHARS, MAX_FILE_BATCH_CHUNKS,
    MAX_FILE_CHUNK_BASE64_CHARS, MAX_FILE_CHUNK_BYTES, MAX_FILE_CHUNKS, MAX_FILE_NAME_CHARS,
    MAX_FILE_TRANSFER_BYTES, MAX_MIME_TYPE_CHARS, MAX_TRANSFER_ID_CHARS, decoded_base64url_len,
    valid_content_sha256, valid_transfer_id,
};

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileChunkInput {
    pub transfer_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub caption: String,
    pub content_sha256: String,
    pub total_chunks: usize,
    pub index: usize,
    pub data_base64: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileChunkBatchInput {
    pub chunks: Vec<FileChunkInput>,
}

#[derive(Debug)]
pub(crate) struct ValidatedChunkBatch {
    input: FileChunkBatchInput,
    chunk_sizes: Vec<(usize, usize)>,
}

impl ValidatedChunkBatch {
    pub(crate) fn new(input: FileChunkBatchInput) -> Result<Self, FileTransferError> {
        validate_chunk_batch(&input)?;
        let chunk_sizes = input
            .chunks
            .iter()
            .map(|chunk| {
                let size = decoded_base64url_len(&chunk.data_base64)?;
                if size > MAX_FILE_CHUNK_BYTES {
                    return Err(FileTransferError::BadRequest(
                        "decoded file chunk is too large".to_string(),
                    ));
                }
                Ok((chunk.index, size))
            })
            .collect::<Result<_, _>>()?;
        Ok(Self { input, chunk_sizes })
    }

    pub(crate) fn input(&self) -> &FileChunkBatchInput {
        &self.input
    }

    pub(crate) fn chunks(&self) -> &[FileChunkInput] {
        &self.input.chunks
    }

    pub(crate) fn chunk_sizes(&self) -> &[(usize, usize)] {
        &self.chunk_sizes
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FileOfferInput {
    transfer_id: String,
    #[serde(default)]
    client_transfer_id: Option<String>,
    file_name: String,
    #[serde(default = "default_mime_type")]
    mime_type: String,
    #[serde(default)]
    caption: String,
    content_sha256: String,
    total_chunks: usize,
    #[serde(default)]
    size: Option<u64>,
}

fn default_mime_type() -> String {
    "application/octet-stream".to_string()
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FileChunkResponse {
    pub saved: bool,
    pub complete: bool,
    pub path: Option<String>,
    pub transfer_id: String,
    pub received_chunks: usize,
    pub total_chunks: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileResumeEntry {
    pub transfer_id: String,
    pub file_name: String,
    pub mime_type: String,
    pub caption: String,
    pub content_sha256: String,
    pub total_chunks: usize,
    pub received_chunks: usize,
    pub complete: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub paused: bool,
    pub path: Option<String>,
    pub storage_mode: String,
    pub saved_path: Option<String>,
    pub saved_storage_mode: Option<String>,
    /// Which side of the transfer this entry describes ("incoming" on the
    /// receiver). Only serialized onto the peer wire when the receiver's
    /// negotiated capabilities include `fileResumeDirection`; older peers
    /// reject unknown fields.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub direction: Option<String>,
}

pub(crate) fn validate_chunk(input: &FileChunkInput) -> Result<(), FileTransferError> {
    if input.index >= input.total_chunks || input.total_chunks == 0 {
        return Err(FileTransferError::BadRequest(
            "invalid chunk index".to_string(),
        ));
    }
    if input.total_chunks > MAX_FILE_CHUNKS {
        return Err(FileTransferError::BadRequest(
            "file transfer has too many chunks".to_string(),
        ));
    }
    if (input.total_chunks as u64).saturating_mul(MAX_FILE_CHUNK_BYTES as u64)
        > MAX_FILE_TRANSFER_BYTES
    {
        return Err(FileTransferError::BadRequest(
            "file transfer exceeds the maximum receive size".to_string(),
        ));
    }
    if !valid_transfer_id(&input.transfer_id) || input.file_name.trim().is_empty() {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid or file name is missing".to_string(),
        ));
    }
    if input.transfer_id.chars().count() > MAX_TRANSFER_ID_CHARS {
        return Err(FileTransferError::BadRequest(
            "transfer id is too long".to_string(),
        ));
    }
    if input.file_name.chars().count() > MAX_FILE_NAME_CHARS {
        return Err(FileTransferError::BadRequest(
            "file name is too long".to_string(),
        ));
    }
    if input.mime_type.chars().count() > MAX_MIME_TYPE_CHARS {
        return Err(FileTransferError::BadRequest(
            "file MIME type is too long".to_string(),
        ));
    }
    if input.caption.chars().count() > MAX_CAPTION_CHARS {
        return Err(FileTransferError::BadRequest(
            "file caption is too long".to_string(),
        ));
    }
    if !valid_content_sha256(&input.content_sha256) {
        return Err(FileTransferError::BadRequest(
            "file content commitment must be a lowercase SHA-256 digest".to_string(),
        ));
    }
    if input.data_base64.len() > MAX_FILE_CHUNK_BASE64_CHARS {
        return Err(FileTransferError::BadRequest(
            "file chunk is too large".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn validate_chunk_batch(input: &FileChunkBatchInput) -> Result<(), FileTransferError> {
    if input.chunks.is_empty() {
        return Err(FileTransferError::BadRequest(
            "file chunk batch is empty".to_string(),
        ));
    }
    if input.chunks.len() > MAX_FILE_BATCH_CHUNKS {
        return Err(FileTransferError::BadRequest(
            "file chunk batch is too large".to_string(),
        ));
    }
    let first_transfer_id = input.chunks[0].transfer_id.as_str();
    let first = &input.chunks[0];
    let mut encoded_bytes = 0usize;
    let mut indices = HashSet::with_capacity(input.chunks.len());
    for chunk in &input.chunks {
        validate_chunk(chunk)?;
        if chunk.transfer_id != first_transfer_id {
            return Err(FileTransferError::BadRequest(
                "file chunk batches must contain one transfer".to_string(),
            ));
        }
        if !indices.insert(chunk.index) {
            return Err(FileTransferError::BadRequest(
                "file chunk batch contains a duplicate index".to_string(),
            ));
        }
        if chunk.file_name != first.file_name
            || chunk.mime_type != first.mime_type
            || chunk.caption != first.caption
            || chunk.content_sha256 != first.content_sha256
            || chunk.total_chunks != first.total_chunks
        {
            return Err(FileTransferError::BadRequest(
                "file chunk batch metadata must be consistent".to_string(),
            ));
        }
        encoded_bytes = encoded_bytes.saturating_add(chunk.data_base64.len());
    }
    if encoded_bytes > MAX_FILE_BATCH_BASE64_CHARS {
        return Err(FileTransferError::BadRequest(
            "file chunk batch payload is too large".to_string(),
        ));
    }
    Ok(())
}

pub(crate) fn offer_payload(input: &FileChunkInput, client_transfer_id: Option<&str>) -> Value {
    let mut payload = json!({
        "kind": "file_offer",
        "transferId": input.transfer_id,
        "fileName": input.file_name,
        "mimeType": input.mime_type,
        "caption": input.caption,
        "contentSha256": input.content_sha256,
        "totalChunks": input.total_chunks,
    });
    if let Some(client_transfer_id) = client_transfer_id {
        payload["clientTransferId"] = json!(client_transfer_id);
    }
    payload
}

pub(crate) fn chunk_matches_offer(chunk: &FileChunkInput, offer: &Value) -> bool {
    offer.get("transferId").and_then(Value::as_str) == Some(&chunk.transfer_id)
        && offer.get("fileName").and_then(Value::as_str) == Some(&chunk.file_name)
        && offer.get("mimeType").and_then(Value::as_str) == Some(&chunk.mime_type)
        && offer.get("contentSha256").and_then(Value::as_str) == Some(&chunk.content_sha256)
        && offer.get("totalChunks").and_then(Value::as_u64) == Some(chunk.total_chunks as u64)
}

pub(crate) fn parse_offer_payload(
    payload: &Value,
) -> Result<(FileChunkInput, Option<String>, Option<u64>), FileTransferError> {
    let Some(mut fields) = payload.as_object().cloned() else {
        return Err(FileTransferError::BadRequest(
            "invalid file offer".to_string(),
        ));
    };
    if fields.remove("kind").as_ref().and_then(Value::as_str) != Some("file_offer") {
        return Err(FileTransferError::BadRequest(
            "invalid file offer".to_string(),
        ));
    }
    let offer: FileOfferInput = serde_json::from_value(Value::Object(fields))
        .map_err(|_| FileTransferError::BadRequest("invalid file offer".to_string()))?;
    if offer
        .client_transfer_id
        .as_deref()
        .is_some_and(|value| !valid_transfer_id(value))
    {
        return Err(FileTransferError::BadRequest(
            "invalid file offer".to_string(),
        ));
    }
    let client_transfer_id = offer.client_transfer_id;
    let input = FileChunkInput {
        transfer_id: offer.transfer_id,
        file_name: offer.file_name,
        mime_type: offer.mime_type,
        caption: offer.caption,
        content_sha256: offer.content_sha256,
        total_chunks: offer.total_chunks,
        index: 0,
        data_base64: String::new(),
    };
    validate_chunk(&input)?;
    if input
        .transfer_id
        .starts_with(super::CONSENT_TRANSFER_PREFIX)
        != offer.size.is_some()
        || offer.size.is_some_and(|size| {
            super::file_chunk_count(size, MAX_FILE_CHUNK_BYTES) != Some(input.total_chunks)
        })
    {
        return Err(FileTransferError::BadRequest(
            "file offer has an invalid size commitment".to_string(),
        ));
    }
    Ok((input, client_transfer_id, offer.size))
}

#[cfg(test)]
pub(crate) fn chunk_payload(input: &FileChunkInput) -> Value {
    json!({
        "kind": "file_chunk",
        "transferId": input.transfer_id,
        "fileName": input.file_name,
        "mimeType": input.mime_type,
        "caption": input.caption,
        "contentSha256": input.content_sha256,
        "totalChunks": input.total_chunks,
        "index": input.index,
        "dataBase64": input.data_base64,
    })
}

pub(crate) fn chunk_batch_payload(input: &FileChunkBatchInput) -> Value {
    json!({
        "kind": "file_chunk_batch",
        "chunks": &input.chunks,
    })
}
