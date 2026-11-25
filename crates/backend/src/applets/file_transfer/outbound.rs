//! Encrypted, restart-safe staging for outbound files.
//!
//! The browser uploads the complete file into this app-owned spool before any
//! peer delivery begins. Each chunk and the manifest are encrypted with the
//! profile storage key and scoped to the active pairing generation. Delivery
//! acknowledgements are committed atomically so a restarted backend can resume
//! without asking the browser to retain the original `File` object.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde_json::{Value, json};
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
};
use tokio::fs;

use super::{
    CacheObject, CachedChunks, ENCRYPTED_MANIFEST_FILE, FileChunkBatchInput, FileChunkInput,
    FileTransferError, MAX_ACTIVE_FILE_TRANSFERS, MAX_FILE_BATCH_CHUNKS, MAX_FILE_CHUNK_BYTES,
    MAX_RECEIVE_CACHE_BYTES, ReceiveCacheContext, cache_object_aad, encrypt_bytes,
    file_chunk_count, read_chunk, read_encrypted_manifest, read_encrypted_manifest_blocking,
    sanitize_path_component, saved_chunk_progress, valid_content_sha256, valid_transfer_id,
    verify_chunks_sha256, write_encrypted_manifest, write_secure_atomic,
};
use crate::support::util::now;

const OUTBOUND_CACHE_DIR: &str = "outbound-cache";
const OUTBOUND_AAD_PREFIX: &str = "outbound-";

#[derive(Debug, Clone)]
pub(crate) struct OutboundSpoolMetadata {
    pub(crate) transfer_id: String,
    pub(crate) client_transfer_id: String,
    pub(crate) owner_session_id: String,
    pub(crate) pairing_id: String,
    pub(crate) file_name: String,
    pub(crate) mime_type: String,
    pub(crate) caption: String,
    pub(crate) content_sha256: String,
    pub(crate) size: u64,
    pub(crate) total_chunks: usize,
}

#[derive(Debug, Clone)]
pub(crate) struct OutboundSpoolEntry {
    pub(crate) metadata: OutboundSpoolMetadata,
    pub(crate) staged_chunks: usize,
    pub(crate) acknowledged_indices: HashSet<usize>,
    pub(crate) acknowledged_bytes: u64,
    pub(crate) content_verified: bool,
    pub(crate) offer_sent: bool,
    pub(crate) paused: bool,
    pub(crate) paused_by_peer: bool,
}

pub(crate) fn outbound_cache_dir(file_dir: &Path) -> PathBuf {
    file_dir.join(OUTBOUND_CACHE_DIR)
}

fn scoped_outbound_cache_dir(file_dir: &Path, cache: &ReceiveCacheContext) -> PathBuf {
    outbound_cache_dir(file_dir).join(sanitize_path_component(&cache.generation))
}

fn transfer_dir(file_dir: &Path, cache: &ReceiveCacheContext, transfer_id: &str) -> PathBuf {
    scoped_outbound_cache_dir(file_dir, cache).join(sanitize_path_component(transfer_id))
}

fn spool_object_id(transfer_id: &str) -> String {
    format!("{OUTBOUND_AAD_PREFIX}{transfer_id}")
}

pub(crate) fn clear_outbound_cache(file_dir: &Path) -> std::io::Result<()> {
    match std::fs::remove_dir_all(outbound_cache_dir(file_dir)) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    std::fs::create_dir_all(outbound_cache_dir(file_dir))
}

pub(crate) async fn create_outbound_spool(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    metadata: &OutboundSpoolMetadata,
    offer_sent: bool,
) -> Result<(), FileTransferError> {
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    validate_metadata(metadata, cache)?;
    let existing = list_outbound_spools(Some(file_dir), cache);
    if existing.len() >= MAX_ACTIVE_FILE_TRANSFERS {
        return Err(FileTransferError::BadRequest(
            "too many active outbound file transfers".to_string(),
        ));
    }
    let reserved = existing.iter().fold(0_u64, |total, entry| {
        total.saturating_add(entry.metadata.size)
    });
    if reserved.saturating_add(metadata.size) > MAX_RECEIVE_CACHE_BYTES {
        return Err(FileTransferError::BadRequest(
            "outbound staging quota reached; finish or remove an existing transfer".to_string(),
        ));
    }
    let directory = transfer_dir(file_dir, cache, &metadata.transfer_id);
    if fs::metadata(directory.join(ENCRYPTED_MANIFEST_FILE))
        .await
        .is_ok()
    {
        return Err(FileTransferError::BadRequest(
            "outbound transfer already exists".to_string(),
        ));
    }
    fs::create_dir_all(directory.join("chunks"))
        .await
        .map_err(|error| {
            FileTransferError::StorageUnavailable(format!(
                "failed to create outbound staging folder: {error}"
            ))
        })?;
    let manifest = manifest_from_entry(
        &OutboundSpoolEntry {
            metadata: metadata.clone(),
            staged_chunks: 0,
            acknowledged_indices: HashSet::new(),
            acknowledged_bytes: 0,
            content_verified: false,
            offer_sent,
            paused: false,
            paused_by_peer: false,
        },
        cache,
    );
    write_spool_manifest(&directory, &manifest, cache, &metadata.transfer_id).await
}

pub(crate) async fn stage_outbound_batch(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    input: &FileChunkBatchInput,
) -> Result<OutboundSpoolEntry, FileTransferError> {
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    let first = input
        .chunks
        .first()
        .ok_or_else(|| FileTransferError::BadRequest("file chunk batch is empty".to_string()))?;
    let directory = transfer_dir(file_dir, cache, &first.transfer_id);
    let entry = read_entry_async(&directory, cache, &first.transfer_id).await?;
    require_input_matches(&entry, first, cache)?;

    let mut decoded = Vec::with_capacity(input.chunks.len());
    for chunk in &input.chunks {
        require_input_matches(&entry, chunk, cache)?;
        let bytes = URL_SAFE_NO_PAD
            .decode(chunk.data_base64.as_bytes())
            .map_err(|_| FileTransferError::BadRequest("invalid chunk base64".to_string()))?;
        if bytes.len() > MAX_FILE_CHUNK_BYTES {
            return Err(FileTransferError::BadRequest(
                "decoded file chunk is too large".to_string(),
            ));
        }
        decoded.push((chunk.index, bytes));
    }

    stage_decoded_chunks(
        &directory,
        cache,
        entry,
        decoded
            .iter()
            .map(|(index, bytes)| (*index, bytes.as_slice())),
    )
    .await
}

/// The local binary path shares encrypted chunk writes and commitment checking
/// with the legacy JSON path, without encoding plaintext into base64 first.
pub(crate) async fn stage_outbound_binary_batch(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    first: &FileChunkInput,
    bytes: &[u8],
) -> Result<OutboundSpoolEntry, FileTransferError> {
    if bytes.is_empty() || bytes.len() > MAX_FILE_BATCH_CHUNKS * MAX_FILE_CHUNK_BYTES {
        return Err(FileTransferError::BadRequest(
            "invalid binary file batch size".to_string(),
        ));
    }
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    let directory = transfer_dir(file_dir, cache, &first.transfer_id);
    let entry = read_entry_async(&directory, cache, &first.transfer_id).await?;
    require_input_matches(&entry, first, cache)?;
    stage_decoded_chunks(
        &directory,
        cache,
        entry,
        bytes
            .chunks(MAX_FILE_CHUNK_BYTES)
            .enumerate()
            .map(|(offset, bytes)| (first.index.saturating_add(offset), bytes)),
    )
    .await
}

async fn stage_decoded_chunks<'a>(
    directory: &Path,
    cache: &ReceiveCacheContext,
    mut entry: OutboundSpoolEntry,
    chunks: impl Iterator<Item = (usize, &'a [u8])>,
) -> Result<OutboundSpoolEntry, FileTransferError> {
    let chunks: Vec<_> = chunks.collect();
    for (index, bytes) in &chunks {
        let start = (*index as u64).checked_mul(MAX_FILE_CHUNK_BYTES as u64);
        let expected = start
            .and_then(|start| entry.metadata.size.checked_sub(start))
            .map(|remaining| remaining.min(MAX_FILE_CHUNK_BYTES as u64) as usize);
        if *index >= entry.metadata.total_chunks
            || expected != Some(bytes.len())
            || bytes.is_empty()
        {
            return Err(FileTransferError::BadRequest(
                "file chunk length does not match its allocation".to_string(),
            ));
        }
    }
    let chunks_dir = directory.join("chunks");
    fs::create_dir_all(&chunks_dir).await.map_err(|error| {
        FileTransferError::StorageUnavailable(format!(
            "failed to create outbound chunk folder: {error}"
        ))
    })?;
    let object_id = spool_object_id(&entry.metadata.transfer_id);
    for (index, bytes) in chunks {
        let aad = cache_object_aad(cache, &object_id, CacheObject::Chunk(index));
        let encrypted = encrypt_bytes(&cache.key, bytes, &aad)?;
        write_secure_atomic(
            chunks_dir.join(format!("{index:08}.part")),
            encrypted,
            "outbound file chunk",
        )
        .await?;
    }
    let (staged_chunks, complete) =
        saved_chunk_progress(&chunks_dir, entry.metadata.total_chunks).await;
    entry.staged_chunks = staged_chunks;
    if complete {
        verify_chunks_sha256(
            CachedChunks {
                directory: &chunks_dir,
                total: entry.metadata.total_chunks,
                cache,
                transfer_id: &object_id,
            },
            &entry.metadata.content_sha256,
        )
        .await?;
        entry.content_verified = true;
    }
    let manifest = manifest_from_entry(&entry, cache);
    write_spool_manifest(directory, &manifest, cache, &entry.metadata.transfer_id).await?;
    Ok(entry)
}

pub(crate) async fn outbound_spool_batch(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<(OutboundSpoolEntry, FileChunkBatchInput), FileTransferError> {
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let directory = transfer_dir(file_dir, cache, transfer_id);
    let entry = read_entry_async(&directory, cache, transfer_id).await?;
    if !entry.content_verified || entry.staged_chunks != entry.metadata.total_chunks {
        return Err(FileTransferError::BadRequest(
            "outbound file is not completely staged and verified".to_string(),
        ));
    }
    let pending = (0..entry.metadata.total_chunks)
        .filter(|index| !entry.acknowledged_indices.contains(index))
        .take(MAX_FILE_BATCH_CHUNKS)
        .collect::<Vec<_>>();
    if pending.is_empty() {
        return Ok((entry, FileChunkBatchInput { chunks: Vec::new() }));
    }
    let object_id = spool_object_id(transfer_id);
    let chunks_dir = directory.join("chunks");
    let mut chunks = Vec::with_capacity(pending.len());
    for index in pending {
        let bytes = read_chunk(
            CachedChunks {
                directory: &chunks_dir,
                total: entry.metadata.total_chunks,
                cache,
                transfer_id: &object_id,
            },
            index,
        )
        .await?;
        chunks.push(FileChunkInput {
            transfer_id: entry.metadata.transfer_id.clone(),
            file_name: entry.metadata.file_name.clone(),
            mime_type: entry.metadata.mime_type.clone(),
            caption: entry.metadata.caption.clone(),
            content_sha256: entry.metadata.content_sha256.clone(),
            total_chunks: entry.metadata.total_chunks,
            index,
            data_base64: URL_SAFE_NO_PAD.encode(bytes),
        });
    }
    Ok((entry, FileChunkBatchInput { chunks }))
}

pub(crate) async fn mark_outbound_acknowledged(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
    acknowledged: &[(usize, usize)],
    offer_sent: bool,
    paused: Option<bool>,
) -> Result<OutboundSpoolEntry, FileTransferError> {
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    let directory = transfer_dir(file_dir, cache, transfer_id);
    let mut entry = read_entry_async(&directory, cache, transfer_id).await?;
    for &(index, size) in acknowledged {
        if entry.acknowledged_indices.insert(index) {
            entry.acknowledged_bytes = entry.acknowledged_bytes.saturating_add(size as u64);
        }
    }
    entry.offer_sent |= offer_sent;
    if let Some(paused) = paused {
        entry.paused = paused;
    }
    let manifest = manifest_from_entry(&entry, cache);
    write_spool_manifest(&directory, &manifest, cache, transfer_id).await?;
    Ok(entry)
}

/// Per-chunk byte sizes implied by the transfer size and chunk count: full
/// chunks of `MAX_FILE_CHUNK_BYTES` plus a final remainder.
pub(crate) fn full_chunk_sizes(size: u64, total_chunks: usize) -> Option<Vec<(usize, usize)>> {
    if total_chunks == 0 || total_chunks > super::MAX_FILE_CHUNKS {
        return None;
    }
    let full = total_chunks.checked_sub(1)?;
    let full_bytes = u64::try_from(MAX_FILE_CHUNK_BYTES)
        .ok()?
        .checked_mul(full as u64)?;
    let remainder = size
        .checked_sub(full_bytes)
        .filter(|value| *value > 0 && *value <= MAX_FILE_CHUNK_BYTES as u64)?;
    let mut sizes = Vec::with_capacity(total_chunks);
    sizes.extend((0..full).map(|index| (index, MAX_FILE_CHUNK_BYTES)));
    sizes.push((total_chunks - 1, usize::try_from(remainder).ok()?));
    Some(sizes)
}

/// Record a receiver-side pause request in the durable spool. Unlike the
/// sender-local pause, this state arrives from the peer and must survive a
/// backend restart so a resumed backend does not restart delivery into a
/// transfer the receiver explicitly paused.
pub(crate) async fn mark_outbound_peer_paused(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
    paused: bool,
) -> Result<(), FileTransferError> {
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let directory = transfer_dir(file_dir, cache, transfer_id);
    let mut entry = read_entry_async(&directory, cache, transfer_id).await?;
    entry.paused_by_peer = paused;
    let manifest = manifest_from_entry(&entry, cache);
    write_spool_manifest(&directory, &manifest, cache, transfer_id).await
}

pub(crate) async fn remove_outbound_spool(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<(), FileTransferError> {
    let file_dir = file_dir.ok_or_else(|| {
        FileTransferError::BadRequest("file staging folder is not configured".to_string())
    })?;
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }
    let directory = transfer_dir(file_dir, cache, transfer_id);
    match fs::remove_dir_all(directory).await {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(FileTransferError::Internal(format!(
            "failed to remove outbound staging data: {error}"
        ))),
    }
}

pub(crate) fn list_outbound_spools(
    file_dir: Option<&Path>,
    cache: &ReceiveCacheContext,
) -> Vec<OutboundSpoolEntry> {
    let Some(file_dir) = file_dir else {
        return Vec::new();
    };
    let Ok(entries) = std::fs::read_dir(scoped_outbound_cache_dir(file_dir, cache)) else {
        return Vec::new();
    };
    let mut spools = entries
        .flatten()
        .filter_map(|entry| {
            entry.file_type().ok()?.is_dir().then_some(())?;
            let id = entry.file_name().to_string_lossy().to_string();
            read_entry(&entry.path(), cache, &id).ok()
        })
        .collect::<Vec<_>>();
    spools.sort_by(|left, right| left.metadata.file_name.cmp(&right.metadata.file_name));
    spools
}

fn validate_metadata(
    metadata: &OutboundSpoolMetadata,
    cache: &ReceiveCacheContext,
) -> Result<(), FileTransferError> {
    if !valid_transfer_id(&metadata.transfer_id)
        || (!metadata.client_transfer_id.is_empty()
            && !valid_transfer_id(&metadata.client_transfer_id))
        || metadata.pairing_id != cache.pairing_id
        || metadata.file_name.trim().is_empty()
        || metadata.file_name.chars().count() > 255
        || metadata.mime_type.chars().count() > 120
        || metadata.caption.chars().count() > 8_000
        || !valid_content_sha256(&metadata.content_sha256)
        || metadata.size > MAX_RECEIVE_CACHE_BYTES
        || file_chunk_count(metadata.size, MAX_FILE_CHUNK_BYTES) != Some(metadata.total_chunks)
    {
        return Err(FileTransferError::BadRequest(
            "outbound file metadata is invalid".to_string(),
        ));
    }
    Ok(())
}

fn require_input_matches(
    entry: &OutboundSpoolEntry,
    input: &FileChunkInput,
    cache: &ReceiveCacheContext,
) -> Result<(), FileTransferError> {
    validate_metadata(&entry.metadata, cache)?;
    if input.transfer_id != entry.metadata.transfer_id
        || input.file_name != entry.metadata.file_name
        || input.mime_type != entry.metadata.mime_type
        || input.caption != entry.metadata.caption
        || input.content_sha256 != entry.metadata.content_sha256
        || input.total_chunks != entry.metadata.total_chunks
    {
        return Err(FileTransferError::BadRequest(
            "file chunk metadata does not match its durable allocation".to_string(),
        ));
    }
    Ok(())
}

fn manifest_from_entry(entry: &OutboundSpoolEntry, cache: &ReceiveCacheContext) -> Value {
    let mut acknowledged = entry
        .acknowledged_indices
        .iter()
        .copied()
        .collect::<Vec<_>>();
    acknowledged.sort_unstable();
    json!({
        "direction": "outgoing",
        "transferId": entry.metadata.transfer_id,
        "clientTransferId": entry.metadata.client_transfer_id,
        "ownerSessionId": entry.metadata.owner_session_id,
        "pairingId": cache.pairing_id,
        "cacheGeneration": cache.generation,
        "fileName": entry.metadata.file_name,
        "mimeType": entry.metadata.mime_type,
        "caption": entry.metadata.caption,
        "contentSha256": entry.metadata.content_sha256,
        "size": entry.metadata.size,
        "totalChunks": entry.metadata.total_chunks,
        "stagedChunks": entry.staged_chunks,
        "acknowledgedIndices": acknowledged,
        "acknowledgedBytes": entry.acknowledged_bytes,
        "contentVerified": entry.content_verified,
        "offerSent": entry.offer_sent,
        "paused": entry.paused,
        "pausedByPeer": entry.paused_by_peer,
        "updatedAt": now(),
    })
}

fn read_entry(
    directory: &Path,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<OutboundSpoolEntry, FileTransferError> {
    let object_id = spool_object_id(transfer_id);
    let manifest = read_encrypted_manifest_blocking(directory, cache, &object_id)?;
    entry_from_manifest(&manifest, cache, transfer_id)
}

async fn read_entry_async(
    directory: &Path,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<OutboundSpoolEntry, FileTransferError> {
    let object_id = spool_object_id(transfer_id);
    let manifest = read_encrypted_manifest(directory, cache, &object_id).await?;
    entry_from_manifest(&manifest, cache, transfer_id)
}

fn entry_from_manifest(
    manifest: &Value,
    cache: &ReceiveCacheContext,
    fallback_id: &str,
) -> Result<OutboundSpoolEntry, FileTransferError> {
    let string = |name: &str| {
        manifest
            .get(name)
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    let transfer_id = string("transferId").unwrap_or_else(|| fallback_id.to_string());
    if manifest.get("direction").and_then(Value::as_str) != Some("outgoing")
        || manifest.get("pairingId").and_then(Value::as_str) != Some(cache.pairing_id.as_str())
        || manifest.get("cacheGeneration").and_then(Value::as_str)
            != Some(cache.generation.as_str())
    {
        return Err(FileTransferError::BadRequest(
            "outbound cache belongs to a different pairing generation".to_string(),
        ));
    }
    let metadata = OutboundSpoolMetadata {
        transfer_id,
        client_transfer_id: string("clientTransferId").unwrap_or_default(),
        owner_session_id: string("ownerSessionId").unwrap_or_default(),
        pairing_id: cache.pairing_id.clone(),
        file_name: string("fileName").unwrap_or_default(),
        mime_type: string("mimeType").unwrap_or_else(|| "application/octet-stream".to_string()),
        caption: string("caption").unwrap_or_default(),
        content_sha256: string("contentSha256").unwrap_or_default(),
        size: manifest
            .get("size")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        total_chunks: manifest
            .get("totalChunks")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or_default(),
    };
    validate_metadata(&metadata, cache)?;
    let acknowledged_indices = manifest
        .get("acknowledgedIndices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_u64)
        .filter_map(|value| usize::try_from(value).ok())
        .filter(|index| *index < metadata.total_chunks)
        .collect::<HashSet<_>>();
    Ok(OutboundSpoolEntry {
        metadata,
        staged_chunks: manifest
            .get("stagedChunks")
            .and_then(Value::as_u64)
            .and_then(|value| usize::try_from(value).ok())
            .unwrap_or_default(),
        acknowledged_indices,
        acknowledged_bytes: manifest
            .get("acknowledgedBytes")
            .and_then(Value::as_u64)
            .unwrap_or_default(),
        content_verified: manifest.get("contentVerified").and_then(Value::as_bool) == Some(true),
        offer_sent: manifest.get("offerSent").and_then(Value::as_bool) == Some(true),
        paused: manifest.get("paused").and_then(Value::as_bool) == Some(true),
        paused_by_peer: manifest.get("pausedByPeer").and_then(Value::as_bool) == Some(true),
    })
}

async fn write_spool_manifest(
    directory: &Path,
    manifest: &Value,
    cache: &ReceiveCacheContext,
    transfer_id: &str,
) -> Result<(), FileTransferError> {
    let object_id = spool_object_id(transfer_id);
    write_encrypted_manifest(directory, manifest, cache, &object_id).await
}

#[cfg(test)]
#[path = "outbound_binary_tests.rs"]
mod binary_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use sha2::{Digest, Sha256};
    use zeroize::Zeroizing;

    fn cache() -> ReceiveCacheContext {
        ReceiveCacheContext {
            key: Zeroizing::new([7; 32]),
            pairing_id: "pair-test".to_string(),
            generation: "generation-test".to_string(),
        }
    }

    fn digest(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    #[test]
    fn full_chunk_sizes_match_the_allocation_layout() {
        assert_eq!(
            full_chunk_sizes(5, 1).unwrap(),
            vec![(0, 5)],
            "a single chunk is the whole file"
        );
        assert_eq!(
            full_chunk_sizes(MAX_FILE_CHUNK_BYTES as u64 * 2, 2).unwrap(),
            vec![(0, MAX_FILE_CHUNK_BYTES), (1, MAX_FILE_CHUNK_BYTES)]
        );
        let remainder = 11_usize;
        assert_eq!(
            full_chunk_sizes(MAX_FILE_CHUNK_BYTES as u64 + remainder as u64, 2).unwrap(),
            vec![(0, MAX_FILE_CHUNK_BYTES), (1, remainder)]
        );
        assert!(
            full_chunk_sizes(remainder as u64, 2).is_none(),
            "a size smaller than one chunk cannot span two chunks"
        );
        assert!(full_chunk_sizes(0, 0).is_none());
    }

    #[tokio::test]
    async fn encrypted_outbound_spool_survives_reload_and_tracks_acknowledgements() {
        let root = std::env::temp_dir().join(crate::support::util::random_id("outbound-spool"));
        let cache = cache();
        let metadata = OutboundSpoolMetadata {
            transfer_id: "file-test".to_string(),
            client_transfer_id: "client-file-test".to_string(),
            owner_session_id: "session-test".to_string(),
            pairing_id: cache.pairing_id.clone(),
            file_name: "test.txt".to_string(),
            mime_type: "text/plain".to_string(),
            caption: "caption".to_string(),
            content_sha256: digest(b"hello"),
            size: 5,
            total_chunks: 1,
        };
        create_outbound_spool(Some(&root), &cache, &metadata, false)
            .await
            .unwrap();
        let batch = FileChunkBatchInput {
            chunks: vec![FileChunkInput {
                transfer_id: metadata.transfer_id.clone(),
                file_name: metadata.file_name.clone(),
                mime_type: metadata.mime_type.clone(),
                caption: metadata.caption.clone(),
                content_sha256: metadata.content_sha256.clone(),
                total_chunks: 1,
                index: 0,
                data_base64: URL_SAFE_NO_PAD.encode(b"hello"),
            }],
        };
        let staged = stage_outbound_batch(Some(&root), &cache, &batch)
            .await
            .unwrap();
        assert!(staged.content_verified);
        let (_, restored) = outbound_spool_batch(Some(&root), &cache, "file-test")
            .await
            .unwrap();
        assert_eq!(
            restored.chunks[0].data_base64,
            URL_SAFE_NO_PAD.encode(b"hello")
        );
        let acknowledged =
            mark_outbound_acknowledged(Some(&root), &cache, "file-test", &[(0, 5)], true, None)
                .await
                .unwrap();
        assert_eq!(acknowledged.acknowledged_bytes, 5);
        let paused =
            mark_outbound_acknowledged(Some(&root), &cache, "file-test", &[], false, Some(true))
                .await
                .unwrap();
        assert!(paused.paused);
        assert!(!paused.paused_by_peer);
        mark_outbound_peer_paused(Some(&root), &cache, "file-test", true)
            .await
            .unwrap();
        let peer_paused = list_outbound_spools(Some(&root), &cache)
            .into_iter()
            .find(|spool| spool.metadata.transfer_id == "file-test")
            .expect("spool should remain listed");
        assert!(peer_paused.paused);
        assert!(peer_paused.paused_by_peer);
        mark_outbound_peer_paused(Some(&root), &cache, "file-test", false)
            .await
            .unwrap();
        let retained_pause =
            mark_outbound_acknowledged(Some(&root), &cache, "file-test", &[], true, None)
                .await
                .unwrap();
        assert!(retained_pause.paused);
        assert!(!retained_pause.paused_by_peer);
        assert!(
            outbound_spool_batch(Some(&root), &cache, "file-test")
                .await
                .unwrap()
                .1
                .chunks
                .is_empty()
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
