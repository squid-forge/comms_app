//! Bounded, resumable one-to-one file transfer.
//!
//! Files travel as a `file_offer` (metadata) plus many encrypted `file_chunk`
//! envelopes over the authenticated capsule. This module owns the receive side:
//! it validates each inbound batch *before* allocating storage, persists chunks
//! to a disk-backed pairing-generation-encrypted receive cache under a single
//! `inbound_file_lock`, reassembles only when all chunks are present, and serves
//! preview/download/save responses with strict path and MIME handling.

use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit, Payload},
};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::{fs, io::AsyncReadExt};
use zeroize::Zeroizing;

use crate::support::util::{now, random_id, random_nonce, secure_write_file_atomic};

mod control;
mod export;
mod integrity;
mod outbound;
mod quota;
pub(crate) use control::{
    FILE_TRANSFER_CONTROL_KIND, FileTransferControl, control_payload, parse_control_payload,
    validate_control,
};
use export::final_file_path;
pub(crate) use export::{open_saved_encrypted_transfer, save_completed_transfer};
pub(crate) use integrity::valid_content_sha256;
use integrity::{
    decoded_base64url_len, manifest_content_sha256, verify_chunks_sha256, verify_sha256,
};
pub(crate) use outbound::{
    OutboundSpoolEntry, OutboundSpoolMetadata, clear_outbound_cache, create_outbound_spool,
    list_outbound_spools, mark_outbound_acknowledged, outbound_spool_batch, remove_outbound_spool,
    stage_outbound_batch,
};
pub(crate) use quota::ReceiveCacheUsage;

const ENCRYPTED_FILE_MAGIC: &[u8] = b"SCENC3\n";
const RECEIVE_CACHE_AAD_DOMAIN: &[u8] = b"secure-comms.receive-cache.v3";
const RECEIVE_CACHE_DIR: &str = "receive-cache";
const SAVED_FILES_DIR: &str = "saved-files";
const ENCRYPTED_MANIFEST_FILE: &str = "resume.json.enc";
const LEGACY_PUBLIC_INDEX_FILE: &str = "resume.index.json";
const STARTUP_RESIDUE_GRACE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_SAFE_PATH_COMPONENT_CHARS: usize = 180;
const MAX_TRANSFER_ID_CHARS: usize = 160;
const MAX_FILE_NAME_CHARS: usize = 255;
const MAX_MIME_TYPE_CHARS: usize = 120;
const MAX_CAPTION_CHARS: usize = 8_000;
const MAX_FILE_CHUNKS: usize = 131_072;
const MAX_ACTIVE_FILE_TRANSFERS: usize = 128;
const MAX_RECEIVE_CACHE_BYTES: u64 = 64 * 1024 * 1024 * 1024;
pub(crate) const MAX_FILE_CHUNK_BYTES: usize = 512 * 1024;
pub(crate) const MAX_FILE_TRANSFER_BYTES: u64 = 64 * 1024 * 1024 * 1024;
pub(crate) const MAX_FILE_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_FILE_BATCH_CHUNKS: usize = 2;
const MAX_FILE_BATCH_BASE64_CHARS: usize = MAX_FILE_BATCH_CHUNKS * MAX_FILE_CHUNK_BASE64_CHARS;
// Base64url without padding for exactly 512 KiB of raw bytes.
const MAX_FILE_CHUNK_BASE64_CHARS: usize = 699_051;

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
    file_name: String,
    #[serde(default = "default_mime_type")]
    mime_type: String,
    #[serde(default)]
    caption: String,
    content_sha256: String,
    total_chunks: usize,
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
}

#[derive(Debug, Clone)]
pub(crate) struct ReceiveCacheContext {
    pub(crate) key: Zeroizing<[u8; 32]>,
    pub(crate) pairing_id: String,
    pub(crate) generation: String,
}

pub(crate) struct CompletedTransferReader {
    chunks_dir: PathBuf,
    total_chunks: usize,
    next_chunk: usize,
    cache: ReceiveCacheContext,
    transfer_id: String,
}

impl CompletedTransferReader {
    pub(crate) async fn next(&mut self) -> Result<Option<Vec<u8>>, FileTransferError> {
        if self.next_chunk >= self.total_chunks {
            return Ok(None);
        }
        let index = self.next_chunk;
        let bytes = read_chunk(
            CachedChunks {
                directory: &self.chunks_dir,
                total: self.total_chunks,
                cache: &self.cache,
                transfer_id: &self.transfer_id,
            },
            index,
        )
        .await?;
        self.next_chunk += 1;
        Ok(Some(bytes))
    }
}

#[derive(Debug, Clone, Copy)]
enum CacheObject {
    Manifest,
    Chunk(usize),
}

#[derive(Debug, Clone, Copy)]
struct CachedChunks<'a> {
    directory: &'a Path,
    total: usize,
    cache: &'a ReceiveCacheContext,
    transfer_id: &'a str,
}

#[derive(Debug, Clone)]
pub(crate) enum FileStorageMode {
    PermanentGpg { recipient: String },
}

#[derive(Debug)]
pub(crate) enum FileTransferError {
    BadRequest(String),
    Internal(String),
    StorageUnavailable(String),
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

pub(crate) fn offer_payload(input: &FileChunkInput) -> Value {
    json!({
        "kind": "file_offer",
        "transferId": input.transfer_id,
        "fileName": input.file_name,
        "mimeType": input.mime_type,
        "caption": input.caption,
        "contentSha256": input.content_sha256,
        "totalChunks": input.total_chunks,
    })
}

pub(crate) fn parse_offer_payload(payload: &Value) -> Result<FileChunkInput, FileTransferError> {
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
    Ok(input)
}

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

pub(crate) async fn persist_chunk_batch(
    file_dir: Option<&Path>,
    input: &ValidatedChunkBatch,
    cache: &ReceiveCacheContext,
    usage: &mut ReceiveCacheUsage,
) -> Result<FileChunkResponse, FileTransferError> {
    persist_chunks(file_dir, input.chunks(), cache, usage).await
}

async fn persist_chunks(
    file_dir: Option<&Path>,
    inputs: &[FileChunkInput],
    cache: &ReceiveCacheContext,
    usage: &mut ReceiveCacheUsage,
) -> Result<FileChunkResponse, FileTransferError> {
    let Some(file_dir) = file_dir else {
        return Err(FileTransferError::BadRequest(
            "file save folder is not configured".to_string(),
        ));
    };
    let input = inputs
        .first()
        .ok_or_else(|| FileTransferError::BadRequest("file chunk batch is empty".to_string()))?;
    let transfer_id = sanitize_path_component(&input.transfer_id);
    let file_name = sanitize_path_component(&input.file_name);
    let scope_dir = scoped_receive_cache_dir(file_dir, cache);
    let transfer_dir = scope_dir.join(&transfer_id);
    let key = &cache.key;

    // Decode the whole bounded batch before creating any cache directories. An
    // invalid later chunk must not consume a transfer slot or leave residue.
    let mut decoded_chunks = Vec::with_capacity(inputs.len());
    for chunk in inputs {
        let bytes = URL_SAFE_NO_PAD
            .decode(chunk.data_base64.as_bytes())
            .map_err(|_| FileTransferError::BadRequest("invalid chunk base64".to_string()))?;
        if bytes.len() > MAX_FILE_CHUNK_BYTES {
            return Err(FileTransferError::BadRequest(
                "decoded file chunk is too large".to_string(),
            ));
        }
        decoded_chunks.push((chunk.index, bytes));
    }

    let manifest_path = transfer_dir.join(ENCRYPTED_MANIFEST_FILE);
    let existing_transfer = fs::metadata(&manifest_path).await.is_ok();
    if existing_transfer {
        let existing = read_encrypted_manifest(&transfer_dir, cache, &input.transfer_id).await?;
        let metadata_matches = manifest_matches_cache_scope(&existing, cache)
            && existing.get("transferId").and_then(Value::as_str)
                == Some(input.transfer_id.as_str())
            && existing.get("fileName").and_then(Value::as_str) == Some(input.file_name.as_str())
            && existing.get("mimeType").and_then(Value::as_str) == Some(input.mime_type.as_str())
            && existing.get("caption").and_then(Value::as_str) == Some(input.caption.as_str())
            && existing.get("contentSha256").and_then(Value::as_str)
                == Some(input.content_sha256.as_str())
            && existing.get("totalChunks").and_then(Value::as_u64)
                == u64::try_from(input.total_chunks).ok();
        if !metadata_matches {
            return Err(FileTransferError::BadRequest(
                "file transfer metadata changed between batches".to_string(),
            ));
        }
    } else {
        usage.can_reserve(input.total_chunks)?;
    }

    let chunks_dir = transfer_dir.join("chunks");
    fs::create_dir_all(&chunks_dir).await.map_err(|error| {
        FileTransferError::StorageUnavailable(format!("failed to create chunk folder: {error}"))
    })?;

    let mut manifest = json!({
        "transferId": input.transfer_id,
        "fileName": input.file_name,
        "safeFileName": file_name,
        "mimeType": input.mime_type,
        "caption": input.caption,
        "contentSha256": input.content_sha256,
        "contentVerified": false,
        "totalChunks": input.total_chunks,
        "storageMode": "ephemeralEncrypted",
        "pairingId": cache.pairing_id,
        "cacheGeneration": cache.generation,
        "encryptedChunks": true,
        "updatedAt": now(),
    });
    write_encrypted_manifest(&transfer_dir, &manifest, cache, &input.transfer_id).await?;
    usage.record(&input.transfer_id, input.total_chunks, false);

    for (index, bytes) in decoded_chunks {
        let aad = cache_object_aad(cache, &input.transfer_id, CacheObject::Chunk(index));
        let chunk_bytes = encrypt_bytes(key, &bytes, &aad)?;
        let chunk_path = chunks_dir.join(format!("{index:08}.part"));
        write_secure_atomic(chunk_path, chunk_bytes, "file chunk").await?;
    }

    let (received_chunks, complete) = saved_chunk_progress(&chunks_dir, input.total_chunks).await;
    if complete {
        verify_chunks_sha256(
            CachedChunks {
                directory: &chunks_dir,
                total: input.total_chunks,
                cache,
                transfer_id: &input.transfer_id,
            },
            &input.content_sha256,
        )
        .await?;
        manifest["contentVerified"] = json!(true);
        manifest["updatedAt"] = json!(now());
        write_encrypted_manifest(&transfer_dir, &manifest, cache, &input.transfer_id).await?;
    }
    usage.record(&input.transfer_id, input.total_chunks, complete);

    Ok(FileChunkResponse {
        saved: true,
        complete,
        // The encrypted chunks are the authoritative ephemeral copy. Avoid
        // assembling and encrypting a second full-size file in memory.
        path: None,
        transfer_id: input.transfer_id.clone(),
        received_chunks,
        total_chunks: input.total_chunks,
    })
}

impl FileStorageMode {
    pub(crate) fn label(&self) -> &'static str {
        "permanentGpg"
    }
}

pub(crate) fn receive_cache_dir(file_dir: &Path) -> PathBuf {
    file_dir.join(RECEIVE_CACHE_DIR)
}

pub(crate) fn scoped_receive_cache_dir(file_dir: &Path, cache: &ReceiveCacheContext) -> PathBuf {
    receive_cache_dir(file_dir).join(sanitize_path_component(&cache.generation))
}

pub(crate) fn saved_files_dir(file_dir: &Path) -> PathBuf {
    file_dir.join(SAVED_FILES_DIR)
}

pub(crate) fn clear_receive_cache(file_dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(receive_cache_dir(file_dir)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    std::fs::create_dir_all(receive_cache_dir(file_dir))
}

/// Remove every app-owned file artifact for the active conversation.
///
/// User exports live outside these app-private directories and are never
/// touched. `saved-files` contains only temporary encrypted GPG staging
/// artifacts served by the authenticated local API.
pub(crate) fn clear_conversation_file_cache(file_dir: &Path) -> std::io::Result<()> {
    clear_receive_cache(file_dir)?;
    clear_outbound_cache(file_dir)?;
    match std::fs::remove_dir_all(saved_files_dir(file_dir)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub(crate) fn clean_startup_residue(file_dir: &Path) -> std::io::Result<usize> {
    let mut removed = 0;
    removed += remove_matching_files(file_dir, &|path| {
        path.file_name()
            .and_then(|value| value.to_str())
            .map(|name| {
                name.ends_with(".tmp-plaintext")
                    || name.ends_with(".plaintext.tmp")
                    || name == LEGACY_PUBLIC_INDEX_FILE
            })
            .unwrap_or(false)
    })?;
    let cache_dir = receive_cache_dir(file_dir);
    if let Ok(entries) = std::fs::read_dir(&cache_dir) {
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_dir() {
                continue;
            }
            let scope_or_legacy_transfer = entry.path();
            if scope_or_legacy_transfer
                .join(ENCRYPTED_MANIFEST_FILE)
                .is_file()
            {
                // Legacy flat-cache entries are deliberately left inaccessible.
                // A successful pairing mutation garbage-collects the whole old
                // cache after switching to a fresh generation.
                continue;
            }
            if let Ok(transfers) = std::fs::read_dir(&scope_or_legacy_transfer) {
                for transfer in transfers {
                    let transfer = transfer?;
                    if !transfer.file_type()?.is_dir() {
                        continue;
                    }
                    let path = transfer.path();
                    if !path.join(ENCRYPTED_MANIFEST_FILE).is_file()
                        && startup_residue_is_stale(&path)
                    {
                        std::fs::remove_dir_all(path)?;
                        removed += 1;
                    }
                }
            }
        }
    }
    Ok(removed)
}

fn startup_residue_is_stale(path: &Path) -> bool {
    path.metadata()
        .and_then(|metadata| metadata.modified())
        .and_then(|modified| modified.elapsed().map_err(std::io::Error::other))
        .is_ok_and(|age| age >= STARTUP_RESIDUE_GRACE)
}

pub(crate) async fn inspect_receive_cache_usage(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
) -> ReceiveCacheUsage {
    let Some(file_dir) = file_dir else {
        return ReceiveCacheUsage::default();
    };
    let scope_dir = scoped_receive_cache_dir(file_dir, cache);
    let Ok(mut entries) = fs::read_dir(scope_dir).await else {
        return ReceiveCacheUsage::default();
    };
    let mut usage = ReceiveCacheUsage::default();
    while let Ok(Some(entry)) = entries.next_entry().await {
        if !entry
            .file_type()
            .await
            .is_ok_and(|file_type| file_type.is_dir())
        {
            continue;
        }
        let transfer_id = entry.file_name().to_string_lossy().to_string();
        let manifest = read_encrypted_manifest(&entry.path(), cache, &transfer_id).await;
        if let Ok(manifest) = manifest
            && manifest_matches_cache_scope(&manifest, cache)
            && let Some(total_chunks) = manifest
                .get("totalChunks")
                .and_then(Value::as_u64)
                .and_then(|value| usize::try_from(value).ok())
                .filter(|value| *value > 0 && *value <= MAX_FILE_CHUNKS)
        {
            let chunks_complete = saved_chunk_progress(&entry.path().join("chunks"), total_chunks)
                .await
                .1;
            let complete = chunks_complete
                && manifest_content_sha256(&manifest).is_ok()
                && manifest.get("contentVerified").and_then(Value::as_bool) == Some(true);
            usage.record(&transfer_id, total_chunks, complete);
            usage.set_paused(
                &transfer_id,
                manifest.get("paused").and_then(Value::as_bool) == Some(true),
            );
        } else {
            // Account corrupt/foreign directories by bounded real disk usage.
            // Reserving at least one chunk remains fail-closed without allowing
            // one tiny stray directory to consume the entire 64 GiB quota.
            let reserved_bytes = cache_directory_size(&entry.path())
                .await
                .max(MAX_FILE_CHUNK_BYTES as u64);
            usage.record_unrecognized(&transfer_id, reserved_bytes);
        }
    }
    usage
}

pub(crate) async fn remove_receive_cache_transfer(
    file_dir: Option<&Path>,
    transfer_id: &str,
    cache: &ReceiveCacheContext,
) -> Result<(), FileTransferError> {
    let file_dir = file_dir
        .ok_or_else(|| FileTransferError::BadRequest("file cache is not configured".to_string()))?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let transfer_id = sanitize_path_component(transfer_id);
    let path = scoped_receive_cache_dir(file_dir, cache).join(&transfer_id);
    if let Ok(manifest) = read_encrypted_manifest(&path, cache, &transfer_id).await
        && manifest.get("savedStorageMode").and_then(Value::as_str) == Some("permanentGpg")
    {
        let file_name = manifest
            .get("safeFileName")
            .and_then(Value::as_str)
            .or_else(|| manifest.get("fileName").and_then(Value::as_str))
            .map(sanitize_path_component)
            .unwrap_or_else(|| random_id("file"));
        let saved_path = final_file_path(
            &saved_files_dir(file_dir),
            &format!("{transfer_id}-{file_name}"),
        );
        match fs::remove_file(saved_path).await {
            Ok(()) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => {
                return Err(FileTransferError::Internal(format!(
                    "failed to remove encrypted export: {error}"
                )));
            }
        }
    }
    match fs::remove_dir_all(path).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(FileTransferError::Internal(format!(
            "failed to remove transfer cache: {error}"
        ))),
    }
}

pub(crate) async fn set_receive_cache_paused(
    file_dir: Option<&Path>,
    transfer_id: &str,
    cache: &ReceiveCacheContext,
    paused: bool,
) -> Result<(), FileTransferError> {
    let file_dir = file_dir
        .ok_or_else(|| FileTransferError::BadRequest("file cache is not configured".to_string()))?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let transfer_id = sanitize_path_component(transfer_id);
    let transfer_dir = scoped_receive_cache_dir(file_dir, cache).join(&transfer_id);
    let mut manifest = read_encrypted_manifest(&transfer_dir, cache, &transfer_id).await?;
    if !manifest_matches_cache_scope(&manifest, cache) {
        return Err(FileTransferError::BadRequest(
            "file cache scope changed".to_string(),
        ));
    }
    manifest["paused"] = json!(paused);
    manifest["updatedAt"] = json!(now());
    write_encrypted_manifest(&transfer_dir, &manifest, cache, &transfer_id).await
}

fn remove_matching_files(
    root: &Path,
    should_remove: &dyn Fn(&Path) -> bool,
) -> std::io::Result<usize> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return Ok(0);
    };
    let mut removed = 0;
    for entry in entries {
        let entry = entry?;
        let path = entry.path();
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            removed += remove_matching_files(&path, should_remove)?;
        } else if file_type.is_file() && should_remove(&path) {
            std::fs::remove_file(&path)?;
            removed += 1;
        }
    }
    Ok(removed)
}

pub(crate) fn list_resumes(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
) -> Vec<FileResumeEntry> {
    let Some(file_dir) = file_dir else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(scoped_receive_cache_dir(file_dir, cache)) else {
        return Vec::new();
    };

    let mut resumes = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }

        let transfer_dir = entry.path();
        let fallback_transfer_id = entry.file_name().to_string_lossy().to_string();
        let Ok(manifest) =
            read_encrypted_manifest_blocking(&transfer_dir, cache, &fallback_transfer_id)
        else {
            continue;
        };
        if !manifest_matches_cache_scope(&manifest, cache) {
            continue;
        }

        let transfer_id = manifest
            .get("transferId")
            .and_then(Value::as_str)
            .unwrap_or(&fallback_transfer_id)
            .to_string();
        let file_name = manifest
            .get("fileName")
            .and_then(Value::as_str)
            .unwrap_or("file")
            .to_string();
        let mime_type = manifest
            .get("mimeType")
            .and_then(Value::as_str)
            .unwrap_or("application/octet-stream")
            .to_string();
        let caption = manifest
            .get("caption")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        let content_sha256 = manifest
            .get("contentSha256")
            .and_then(Value::as_str)
            .filter(|value| valid_content_sha256(value))
            .unwrap_or("")
            .to_string();
        let storage_mode = manifest
            .get("storageMode")
            .and_then(Value::as_str)
            .unwrap_or("ephemeralEncrypted");
        let saved_path = manifest
            .get("savedPath")
            .and_then(Value::as_str)
            .map(str::to_string);
        let saved_storage_mode = manifest
            .get("savedStorageMode")
            .and_then(Value::as_str)
            .map(str::to_string);
        let Some(total_chunks) = manifest
            .get("totalChunks")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .filter(|value| *value > 0 && *value <= MAX_FILE_CHUNKS)
        else {
            continue;
        };
        let received_chunks = count_saved_chunks(&transfer_dir.join("chunks"));
        let complete = total_chunks > 0
            && received_chunks >= total_chunks
            && !content_sha256.is_empty()
            && manifest.get("contentVerified").and_then(Value::as_bool) == Some(true);
        let paused = manifest.get("paused").and_then(Value::as_bool) == Some(true);

        resumes.push(FileResumeEntry {
            transfer_id,
            file_name,
            mime_type,
            caption,
            content_sha256,
            total_chunks,
            received_chunks,
            complete,
            paused,
            path: None,
            storage_mode: storage_mode.to_string(),
            saved_path,
            saved_storage_mode,
        });
    }

    resumes.sort_by(|left, right| left.file_name.cmp(&right.file_name));
    resumes
}

async fn cache_directory_size(root: &Path) -> u64 {
    let mut total = 0_u64;
    let mut pending = vec![root.to_path_buf()];
    while let Some(directory) = pending.pop() {
        let Ok(mut entries) = fs::read_dir(directory).await else {
            continue;
        };
        while let Ok(Some(entry)) = entries.next_entry().await {
            let Ok(file_type) = entry.file_type().await else {
                continue;
            };
            if file_type.is_dir() {
                pending.push(entry.path());
            } else if file_type.is_file()
                && let Ok(metadata) = fs::symlink_metadata(entry.path()).await
            {
                total = total.saturating_add(metadata.len());
            }
        }
    }
    total.min(MAX_RECEIVE_CACHE_BYTES)
}

pub(crate) async fn read_completed_transfer(
    file_dir: Option<&Path>,
    transfer_id: &str,
    cache: &ReceiveCacheContext,
) -> Result<(Vec<u8>, String), FileTransferError> {
    let (bytes, mime_type, _) =
        read_completed_transfer_bounded(file_dir, transfer_id, cache, MAX_FILE_PREVIEW_BYTES, true)
            .await?;
    Ok((bytes, mime_type))
}

pub(crate) async fn open_completed_transfer_download(
    file_dir: Option<&Path>,
    transfer_id: &str,
    cache: &ReceiveCacheContext,
) -> Result<(CompletedTransferReader, String, String), FileTransferError> {
    let file_dir = file_dir
        .ok_or_else(|| FileTransferError::BadRequest("file cache is not configured".to_string()))?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let transfer_id = sanitize_path_component(transfer_id);
    let transfer_dir = scoped_receive_cache_dir(file_dir, cache).join(&transfer_id);
    let manifest = read_encrypted_manifest(&transfer_dir, cache, &transfer_id).await?;
    require_manifest_cache_scope(&manifest, cache)?;
    let total_chunks = manifest
        .get("totalChunks")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    let chunks_dir = transfer_dir.join("chunks");
    if total_chunks == 0
        || total_chunks > MAX_FILE_CHUNKS
        || !all_chunks_present(&chunks_dir, total_chunks).await
    {
        return Err(FileTransferError::BadRequest(
            "transfer download is not complete".to_string(),
        ));
    }
    verify_chunks_sha256(
        CachedChunks {
            directory: &chunks_dir,
            total: total_chunks,
            cache,
            transfer_id: &transfer_id,
        },
        manifest_content_sha256(&manifest)?,
    )
    .await?;
    let mime_type = manifest
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("application/octet-stream")
        .to_string();
    let file_name = manifest
        .get("safeFileName")
        .and_then(Value::as_str)
        .or_else(|| manifest.get("fileName").and_then(Value::as_str))
        .map(sanitize_path_component)
        .unwrap_or_else(|| "shared-file".to_string());
    Ok((
        CompletedTransferReader {
            chunks_dir,
            total_chunks,
            next_chunk: 0,
            cache: cache.clone(),
            transfer_id,
        },
        mime_type,
        file_name,
    ))
}

async fn read_completed_transfer_bounded(
    file_dir: Option<&Path>,
    transfer_id: &str,
    cache: &ReceiveCacheContext,
    max_bytes: usize,
    preview_only: bool,
) -> Result<(Vec<u8>, String, String), FileTransferError> {
    let file_dir = file_dir
        .ok_or_else(|| FileTransferError::BadRequest("file cache is not configured".to_string()))?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let transfer_dir =
        scoped_receive_cache_dir(file_dir, cache).join(sanitize_path_component(transfer_id));
    let manifest = read_encrypted_manifest(&transfer_dir, cache, transfer_id).await?;
    require_manifest_cache_scope(&manifest, cache)?;
    let mime_type = manifest
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("application/octet-stream")
        .to_string();
    if preview_only && !is_safe_preview_mime(&mime_type) {
        return Err(FileTransferError::BadRequest(
            "file type is not safe for inline preview".to_string(),
        ));
    }
    let total_chunks = manifest
        .get("totalChunks")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    if total_chunks == 0
        || total_chunks > MAX_FILE_CHUNKS
        || !all_chunks_present(&transfer_dir.join("chunks"), total_chunks).await
    {
        return Err(FileTransferError::BadRequest(
            "transfer preview is not complete".to_string(),
        ));
    }
    let file_name = manifest
        .get("safeFileName")
        .and_then(Value::as_str)
        .or_else(|| manifest.get("fileName").and_then(Value::as_str))
        .map(sanitize_path_component)
        .unwrap_or_else(|| "shared-file".to_string());
    let chunks_dir = transfer_dir.join("chunks");
    let content_sha256 = manifest_content_sha256(&manifest)?;
    let bytes = read_chunks_bounded(
        CachedChunks {
            directory: &chunks_dir,
            total: total_chunks,
            cache,
            transfer_id,
        },
        max_bytes,
        if preview_only {
            "file is too large for inline preview"
        } else {
            "completed file exceeds the download limit"
        },
    )
    .await?;
    verify_sha256(&bytes, content_sha256)?;
    Ok((bytes, mime_type, file_name))
}

pub(crate) fn is_safe_preview_mime(mime_type: &str) -> bool {
    let essence = mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    matches!(
        essence.as_str(),
        "image/png"
            | "image/jpeg"
            | "image/gif"
            | "image/webp"
            | "image/avif"
            | "video/mp4"
            | "video/webm"
            | "video/ogg"
            | "audio/mpeg"
            | "audio/mp4"
            | "audio/ogg"
            | "audio/wav"
            | "audio/webm"
            | "audio/flac"
    )
}

async fn all_chunks_present(chunks_dir: &Path, total_chunks: usize) -> bool {
    saved_chunk_progress(chunks_dir, total_chunks).await.1
}

async fn saved_chunk_progress(chunks_dir: &Path, total_chunks: usize) -> (usize, bool) {
    if total_chunks == 0 {
        return (0, false);
    }
    let Ok(mut entries) = fs::read_dir(chunks_dir).await else {
        return (0, false);
    };
    let mut present = vec![false; total_chunks];
    loop {
        let entry = match entries.next_entry().await {
            Ok(Some(entry)) => entry,
            Ok(None) => break,
            Err(_) => return (0, false),
        };
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(index) = name
            .strip_suffix(".part")
            .and_then(|value| value.parse::<usize>().ok())
        else {
            continue;
        };
        if let Some(slot) = present.get_mut(index) {
            *slot = true;
        }
    }
    let received_chunks = present.iter().filter(|value| **value).count();
    (received_chunks, received_chunks == total_chunks)
}

async fn read_chunks_bounded(
    source: CachedChunks<'_>,
    max_bytes: usize,
    oversized_message: &str,
) -> Result<Vec<u8>, FileTransferError> {
    let mut output = Vec::new();
    for index in 0..source.total {
        let bytes = read_chunk(source, index).await?;
        if bytes.len() > max_bytes.saturating_sub(output.len()) {
            return Err(FileTransferError::BadRequest(oversized_message.to_string()));
        }
        output.extend_from_slice(&bytes);
    }
    Ok(output)
}

async fn read_chunk(source: CachedChunks<'_>, index: usize) -> Result<Vec<u8>, FileTransferError> {
    let max_stored_bytes = MAX_FILE_CHUNK_BYTES + ENCRYPTED_FILE_MAGIC.len() + 12 + 16;
    let file = fs::File::open(source.directory.join(format!("{index:08}.part")))
        .await
        .map_err(|error| FileTransferError::Internal(format!("failed to read chunk: {error}")))?;
    let mut bytes = Vec::with_capacity(max_stored_bytes);
    file.take((max_stored_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|error| FileTransferError::Internal(format!("failed to read chunk: {error}")))?;
    if bytes.len() > max_stored_bytes {
        return Err(FileTransferError::Internal(
            "stored file chunk exceeds the receive limit".to_string(),
        ));
    }
    let aad = cache_object_aad(source.cache, source.transfer_id, CacheObject::Chunk(index));
    decrypt_bytes(&source.cache.key, &bytes, &aad)
}

async fn write_encrypted_manifest(
    transfer_dir: &Path,
    manifest: &Value,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<(), FileTransferError> {
    let plaintext = serde_json::to_vec(manifest).map_err(|error| {
        FileTransferError::Internal(format!("failed to serialize resume info: {error}"))
    })?;
    let aad = cache_object_aad(cache, transfer_id, CacheObject::Manifest);
    let encrypted = encrypt_bytes(&cache.key, &plaintext, &aad)?;
    write_secure_atomic(
        transfer_dir.join(ENCRYPTED_MANIFEST_FILE),
        encrypted,
        "encrypted resume info",
    )
    .await
}

async fn write_secure_atomic(
    path: PathBuf,
    body: Vec<u8>,
    description: &'static str,
) -> Result<(), FileTransferError> {
    let path_display = path.display().to_string();
    tokio::task::spawn_blocking(move || secure_write_file_atomic(&path, &body))
        .await
        .map_err(|error| {
            FileTransferError::StorageUnavailable(format!("{description} writer stopped: {error}"))
        })?
        .map_err(|error| {
            FileTransferError::StorageUnavailable(format!(
                "failed to write {description} at {path_display}: {error}"
            ))
        })
}

async fn read_encrypted_manifest(
    transfer_dir: &Path,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<Value, FileTransferError> {
    let encrypted = fs::read(transfer_dir.join(ENCRYPTED_MANIFEST_FILE))
        .await
        .map_err(|error| {
            FileTransferError::BadRequest(format!("transfer cache was not found: {error}"))
        })?;
    decrypt_manifest_bytes(&encrypted, cache, transfer_id)
}

fn read_encrypted_manifest_blocking(
    transfer_dir: &Path,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<Value, FileTransferError> {
    let encrypted = std::fs::read(transfer_dir.join(ENCRYPTED_MANIFEST_FILE)).map_err(|error| {
        FileTransferError::BadRequest(format!("transfer cache was not found: {error}"))
    })?;
    decrypt_manifest_bytes(&encrypted, cache, transfer_id)
}

fn decrypt_manifest_bytes(
    bytes: &[u8],
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<Value, FileTransferError> {
    let aad = cache_object_aad(cache, transfer_id, CacheObject::Manifest);
    let plaintext = decrypt_bytes(&cache.key, bytes, &aad)?;
    serde_json::from_slice::<Value>(&plaintext).map_err(|error| {
        FileTransferError::Internal(format!(
            "failed to read encrypted transfer manifest: {error}"
        ))
    })
}

fn manifest_matches_cache_scope(manifest: &Value, cache: &ReceiveCacheContext) -> bool {
    manifest.get("pairingId").and_then(Value::as_str) == Some(cache.pairing_id.as_str())
        && manifest.get("cacheGeneration").and_then(Value::as_str)
            == Some(cache.generation.as_str())
}

fn require_manifest_cache_scope(
    manifest: &Value,
    cache: &ReceiveCacheContext,
) -> Result<(), FileTransferError> {
    if manifest_matches_cache_scope(manifest, cache) {
        Ok(())
    } else {
        Err(FileTransferError::BadRequest(
            "transfer cache belongs to a different pairing generation".to_string(),
        ))
    }
}

fn cache_object_aad(
    cache: &ReceiveCacheContext,
    transfer_id: &str,
    object: CacheObject,
) -> Vec<u8> {
    let mut aad = Vec::with_capacity(
        RECEIVE_CACHE_AAD_DOMAIN.len()
            + cache.pairing_id.len()
            + cache.generation.len()
            + transfer_id.len()
            + 40,
    );
    aad.extend_from_slice(RECEIVE_CACHE_AAD_DOMAIN);
    append_aad_field(&mut aad, &cache.pairing_id);
    append_aad_field(&mut aad, &cache.generation);
    append_aad_field(&mut aad, transfer_id);
    match object {
        CacheObject::Manifest => aad.push(0),
        CacheObject::Chunk(index) => {
            aad.push(1);
            aad.extend_from_slice(&(index as u64).to_be_bytes());
        }
    }
    aad
}

fn append_aad_field(aad: &mut Vec<u8>, value: &str) {
    aad.extend_from_slice(&(value.len() as u64).to_be_bytes());
    aad.extend_from_slice(value.as_bytes());
}

fn encrypt_bytes(
    key: &[u8; 32],
    plaintext: &[u8],
    aad: &[u8],
) -> Result<Vec<u8>, FileTransferError> {
    let nonce = random_nonce();
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|error| FileTransferError::Internal(error.to_string()))?;
    let ciphertext = cipher
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: plaintext,
                aad,
            },
        )
        .map_err(|_| FileTransferError::Internal("failed to encrypt stored file".to_string()))?;
    let mut output =
        Vec::with_capacity(ENCRYPTED_FILE_MAGIC.len() + nonce.len() + ciphertext.len());
    output.extend_from_slice(ENCRYPTED_FILE_MAGIC);
    output.extend_from_slice(&nonce);
    output.extend_from_slice(&ciphertext);
    Ok(output)
}

fn decrypt_bytes(key: &[u8; 32], bytes: &[u8], aad: &[u8]) -> Result<Vec<u8>, FileTransferError> {
    if bytes.len() < ENCRYPTED_FILE_MAGIC.len() + 12 || !bytes.starts_with(ENCRYPTED_FILE_MAGIC) {
        return Err(FileTransferError::Internal(
            "stored encrypted chunk is malformed".to_string(),
        ));
    }
    let nonce_start = ENCRYPTED_FILE_MAGIC.len();
    let nonce_end = nonce_start + 12;
    let nonce: [u8; 12] = bytes[nonce_start..nonce_end]
        .try_into()
        .map_err(|_| FileTransferError::Internal("stored nonce is malformed".to_string()))?;
    let cipher = Aes256Gcm::new_from_slice(key)
        .map_err(|error| FileTransferError::Internal(error.to_string()))?;
    cipher
        .decrypt(
            (&nonce).into(),
            Payload {
                msg: &bytes[nonce_end..],
                aad,
            },
        )
        .map_err(|_| FileTransferError::Internal("failed to decrypt stored chunk".to_string()))
}

fn count_saved_chunks(chunks_dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(chunks_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().and_then(|value| value.to_str()) == Some("part"))
        .count()
}

fn sanitize_path_component(value: &str) -> String {
    let cleaned = value
        .trim()
        .chars()
        .take(MAX_SAFE_PATH_COMPONENT_CHARS)
        .map(|char| {
            if char.is_ascii_alphanumeric() || char == '-' || char == '_' || char == '.' {
                char
            } else {
                '_'
            }
        })
        .collect::<String>();
    let cleaned = cleaned.trim_matches('.').to_string();
    if cleaned.is_empty() {
        random_id("file")
    } else {
        cleaned
    }
}

fn valid_transfer_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_TRANSFER_ID_CHARS
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

#[cfg(test)]
#[path = "file_transfer_tests.rs"]
mod tests;
