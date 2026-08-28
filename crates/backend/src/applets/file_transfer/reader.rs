//! Completed-transfer streaming, bounded preview reads, and chunk decryption.

use serde_json::Value;
use std::path::{Path, PathBuf};
use tokio::{fs, io::AsyncReadExt};

use super::{
    CacheObject, ENCRYPTED_FILE_MAGIC, FileTransferError, MAX_FILE_CHUNK_BYTES, MAX_FILE_CHUNKS,
    MAX_FILE_PREVIEW_BYTES, ReceiveCacheContext, cache_object_aad, decrypt_bytes,
    manifest_content_sha256, read_encrypted_manifest, require_manifest_cache_scope,
    sanitize_path_component, saved_chunk_progress, scoped_receive_cache_dir, valid_transfer_id,
    verify_chunks_sha256, verify_sha256,
};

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
pub(super) struct CachedChunks<'a> {
    pub(super) directory: &'a Path,
    pub(super) total: usize,
    pub(super) cache: &'a ReceiveCacheContext,
    pub(super) transfer_id: &'a str,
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

pub(super) async fn all_chunks_present(chunks_dir: &Path, total_chunks: usize) -> bool {
    saved_chunk_progress(chunks_dir, total_chunks).await.1
}

pub(super) async fn read_chunks_bounded(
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

pub(super) async fn read_chunk(
    source: CachedChunks<'_>,
    index: usize,
) -> Result<Vec<u8>, FileTransferError> {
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
