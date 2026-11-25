//! Encrypted inbound staging, cache lifecycle, quotas, and resume discovery.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use tokio::fs;

use super::export::final_file_path;
use super::{
    CacheObject, CachedChunks, ENCRYPTED_MANIFEST_FILE, FileChunkInput, FileChunkResponse,
    FileResumeEntry, FileStorageMode, FileTransferError, LEGACY_PUBLIC_INDEX_FILE,
    MAX_FILE_CHUNK_BYTES, MAX_RECEIVE_CACHE_BYTES, MAX_SAFE_PATH_COMPONENT_CHARS,
    MAX_TRANSFER_ID_CHARS, RECEIVE_CACHE_DIR, ReceiveCacheContext, ReceiveCacheUsage,
    SAVED_FILES_DIR, STARTUP_RESIDUE_GRACE, ValidatedChunkBatch, cache_object_aad,
    clear_outbound_cache, encrypt_bytes, manifest_content_sha256, manifest_matches_cache_scope,
    manifest_total_chunks, read_encrypted_manifest, read_encrypted_manifest_blocking,
    valid_content_sha256, verify_chunks_sha256, write_encrypted_manifest, write_secure_atomic,
};
use crate::support::util::{now, random_id};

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
    let chunks_dir = transfer_dir.join("chunks");
    let key = &cache.key;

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
        if existing.get("contentVerified").and_then(Value::as_bool) == Some(true)
            && saved_chunk_progress(&chunks_dir, input.total_chunks)
                .await
                .1
        {
            // A retry can recover a lost acknowledgement. A completed file's
            // verified bytes must remain stable even if the retry differs.
            usage.record(&input.transfer_id, input.total_chunks, true);
            return Ok(FileChunkResponse {
                saved: true,
                complete: true,
                path: None,
                transfer_id: input.transfer_id.clone(),
                received_chunks: input.total_chunks,
                total_chunks: input.total_chunks,
            });
        }
    } else {
        usage.can_reserve(input.total_chunks)?;
    }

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
            && let Some(total_chunks) = manifest_total_chunks(&manifest)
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
        if !entry.file_type().is_ok_and(|file_type| file_type.is_dir()) {
            continue;
        }
        let fallback_transfer_id = entry.file_name().to_string_lossy().to_string();
        if let Some(resume) = resume_entry_from_dir(&entry.path(), cache, &fallback_transfer_id) {
            resumes.push(resume);
        }
    }

    resumes.sort_by(|left, right| left.file_name.cmp(&right.file_name));
    resumes
}

/// Read one transfer's durable receive-cache resume entry. Returns `None` when
/// the transfer has no cache directory in this pairing generation or its
/// manifest does not decrypt/match the cache scope.
pub(crate) fn find_resume_entry(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Option<FileResumeEntry> {
    let file_dir = file_dir?;
    if !valid_transfer_id(transfer_id) {
        return None;
    }
    let transfer_dir =
        scoped_receive_cache_dir(file_dir, cache).join(sanitize_path_component(transfer_id));
    resume_entry_from_dir(&transfer_dir, cache, transfer_id)
}

fn resume_entry_from_dir(
    transfer_dir: &Path,
    cache: &ReceiveCacheContext,
    fallback_transfer_id: &str,
) -> Option<FileResumeEntry> {
    let manifest =
        read_encrypted_manifest_blocking(transfer_dir, cache, fallback_transfer_id).ok()?;
    if !manifest_matches_cache_scope(&manifest, cache) {
        return None;
    }

    let transfer_id = manifest
        .get("transferId")
        .and_then(Value::as_str)
        .unwrap_or(fallback_transfer_id)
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
    let total_chunks = manifest_total_chunks(&manifest)?;
    let received_chunks = count_saved_chunks(&transfer_dir.join("chunks"));
    let complete = total_chunks > 0
        && received_chunks >= total_chunks
        && !content_sha256.is_empty()
        && manifest.get("contentVerified").and_then(Value::as_bool) == Some(true);
    let paused = manifest.get("paused").and_then(Value::as_bool) == Some(true);

    Some(FileResumeEntry {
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
        direction: None,
    })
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

pub(super) async fn saved_chunk_progress(chunks_dir: &Path, total_chunks: usize) -> (usize, bool) {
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

pub(super) fn count_saved_chunks(chunks_dir: &Path) -> usize {
    let Ok(entries) = std::fs::read_dir(chunks_dir) else {
        return 0;
    };
    entries
        .flatten()
        .filter(|entry| entry.path().extension().and_then(|value| value.to_str()) == Some("part"))
        .count()
}

pub(crate) fn sanitize_path_component(value: &str) -> String {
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

pub(crate) fn valid_transfer_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= MAX_TRANSFER_ID_CHARS
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}
