//! Bounded, resumable one-to-one file transfer.
//!
//! Files travel as a `file_offer` (metadata) plus many encrypted `file_chunk`
//! envelopes over the authenticated capsule. This module owns the receive side:
//! it validates each inbound batch *before* allocating storage, persists chunks
//! to a disk-backed pairing-generation-encrypted receive cache under a single
//! `inbound_file_lock`, reassembles only when all chunks are present, and serves
//! preview/download/save responses with strict path and MIME handling.

use serde_json::Value;
use std::time::Duration;
use zeroize::Zeroizing;

mod cache_crypto;
mod control;
mod export;
mod integrity;
mod memory;
mod outbound;
mod preview;
mod protocol;
mod quota;
mod reader;
mod receive;

use cache_crypto::{
    CacheObject, cache_object_aad, decrypt_bytes, encrypt_bytes, manifest_matches_cache_scope,
    read_encrypted_manifest, read_encrypted_manifest_blocking, require_manifest_cache_scope,
    write_encrypted_manifest, write_secure_atomic,
};
pub(crate) use control::{
    FILE_STATUS_QUERY_KIND, FILE_TRANSFER_CONTROL_KIND, FILE_TRANSFER_STATUS_KIND, FileStatusQuery,
    FileTransferControl, FileTransferStatus, control_payload, parse_control_payload,
    status_payload, status_query_payload, validate_control, validate_status, validate_status_query,
};
pub(crate) use export::{open_saved_encrypted_transfer, save_completed_transfer};
pub(crate) use integrity::valid_content_sha256;
use integrity::{
    decoded_base64url_len, manifest_content_sha256, verify_chunks_sha256, verify_sha256,
};
pub(crate) use memory::{MemoryReceives, SESSION_MEMORY_MODE};
pub(crate) use outbound::{
    OutboundSpoolEntry, OutboundSpoolMetadata, clear_outbound_cache, create_outbound_spool,
    full_chunk_sizes, list_outbound_spools, mark_outbound_acknowledged, mark_outbound_peer_paused,
    outbound_spool_batch, remove_outbound_spool, stage_outbound_batch, stage_outbound_binary_batch,
};
pub(crate) use preview::validate_inline_image_chunks;
#[cfg(test)]
pub(crate) use protocol::chunk_payload;
pub(crate) use protocol::{
    FileChunkBatchInput, FileChunkInput, FileChunkResponse, FileResumeEntry, ValidatedChunkBatch,
    chunk_batch_payload, chunk_matches_offer, offer_payload, parse_offer_payload,
};
pub(crate) use quota::ReceiveCacheUsage;
use reader::{CachedChunks, all_chunks_present, read_chunk};
pub(crate) use reader::{
    is_safe_preview_mime, open_completed_transfer_download, read_completed_transfer,
};
pub(crate) use receive::sanitize_path_component;
use receive::saved_chunk_progress;
pub(crate) use receive::{
    clean_startup_residue, clear_conversation_file_cache, clear_receive_cache, find_resume_entry,
    inspect_receive_cache_usage, list_resumes, persist_chunk_batch, remove_receive_cache_transfer,
    saved_files_dir, scoped_receive_cache_dir, set_receive_cache_paused, valid_transfer_id,
};

const ENCRYPTED_FILE_MAGIC: &[u8] = b"SCENC3\n";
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
pub(crate) const CONSENT_TRANSFER_PREFIX: &str = "file_consent_";
pub(crate) const MAX_FILE_PREVIEW_BYTES: usize = 16 * 1024 * 1024;
pub(crate) const MAX_FILE_BATCH_CHUNKS: usize = 2;
const MAX_FILE_BATCH_BASE64_CHARS: usize = MAX_FILE_BATCH_CHUNKS * MAX_FILE_CHUNK_BASE64_CHARS;
// Base64url without padding for exactly 512 KiB of raw bytes.
const MAX_FILE_CHUNK_BASE64_CHARS: usize = 699_051;

fn manifest_total_chunks(manifest: &Value) -> Option<usize> {
    manifest
        .get("totalChunks")
        .and_then(Value::as_u64)
        .and_then(|value| usize::try_from(value).ok())
        .filter(|value| (1..=MAX_FILE_CHUNKS).contains(value))
}

pub(crate) fn file_chunk_count(size: u64, chunk_bytes: usize) -> Option<usize> {
    let chunk_bytes = u64::try_from(chunk_bytes).ok().filter(|value| *value > 0)?;
    if size == 0 || size > MAX_FILE_TRANSFER_BYTES {
        return None;
    }
    usize::try_from(size.div_ceil(chunk_bytes))
        .ok()
        .filter(|value| (1..=MAX_FILE_CHUNKS).contains(value))
}

#[derive(Debug, Clone)]
pub(crate) struct ReceiveCacheContext {
    pub(crate) key: Zeroizing<[u8; 32]>,
    pub(crate) pairing_id: String,
    pub(crate) generation: String,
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

#[cfg(test)]
#[path = "file_transfer_tests.rs"]
mod tests;
