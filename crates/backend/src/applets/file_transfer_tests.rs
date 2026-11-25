//! File-transfer receive-cache, manifest, quota, and integrity unit tests.
//!
//! Separated from `file_transfer.rs` (via `#[path]`) to keep the transfer
//! pipeline focused on production allocation, persistence, and streaming.

use super::{
    export::final_file_path,
    protocol::{validate_chunk, validate_chunk_batch},
    reader::{is_safe_preview_mime, read_chunks_bounded},
    receive::{count_saved_chunks, receive_cache_dir},
    *,
};
use crate::support::util::random_id;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::Path;
use tokio::io::AsyncReadExt;

fn cache(key: [u8; 32]) -> ReceiveCacheContext {
    ReceiveCacheContext {
        key: Zeroizing::new(key),
        pairing_id: "pair-test".to_string(),
        generation: "cache-test".to_string(),
    }
}

fn chunk(index: usize) -> FileChunkInput {
    FileChunkInput {
        transfer_id: "file_test-1".to_string(),
        file_name: "example.txt".to_string(),
        mime_type: "text/plain".to_string(),
        caption: String::new(),
        content_sha256: sha256_hex(b"aa"),
        total_chunks: 2,
        index,
        data_base64: "YQ".to_string(),
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

async fn persist_test_batch(
    root: &Path,
    chunks: Vec<FileChunkInput>,
    cache: &ReceiveCacheContext,
    usage: &mut ReceiveCacheUsage,
) -> Result<FileChunkResponse, FileTransferError> {
    let batch = ValidatedChunkBatch::new(FileChunkBatchInput { chunks })?;
    persist_chunk_batch(Some(root), &batch, cache, usage).await
}

#[test]
fn received_chunk_must_match_the_announced_commitment() {
    let mut input = chunk(0);
    let mut offer = offer_payload(&input, None);
    offer["complete"] = json!(false);
    offer["caption"] = json!("Edited file note");
    assert!(chunk_matches_offer(&input, &offer));
    input.content_sha256 = sha256_hex(b"ab");
    assert!(!chunk_matches_offer(&input, &offer));
}

#[test]
fn rejects_unsafe_transfer_ids() {
    let mut input = chunk(0);
    input.transfer_id = "../other-transfer".to_string();
    assert!(matches!(
        validate_chunk(&input),
        Err(FileTransferError::BadRequest(_))
    ));
}

#[test]
fn safe_preview_mime_accepts_parameterized_voice_recordings() {
    assert!(is_safe_preview_mime("audio/webm;codecs=opus"));
    assert!(is_safe_preview_mime(" Audio/WEBM ; codecs=opus"));
    assert!(!is_safe_preview_mime("text/html; charset=utf-8"));
}

#[test]
fn file_chunk_counts_and_manifests_reject_unrepresentable_bounds() {
    assert_eq!(file_chunk_count(1, MAX_FILE_CHUNK_BYTES), Some(1));
    assert_eq!(
        file_chunk_count(MAX_FILE_TRANSFER_BYTES, MAX_FILE_CHUNK_BYTES),
        Some(MAX_FILE_CHUNKS)
    );
    assert_eq!(file_chunk_count(0, MAX_FILE_CHUNK_BYTES), None);
    assert_eq!(
        file_chunk_count(MAX_FILE_TRANSFER_BYTES + 1, MAX_FILE_CHUNK_BYTES),
        None
    );
    assert_eq!(file_chunk_count(1, 0), None);

    assert_eq!(manifest_total_chunks(&json!({ "totalChunks": 1 })), Some(1));
    assert_eq!(
        manifest_total_chunks(&json!({ "totalChunks": u64::MAX })),
        None
    );
}

#[test]
fn conversation_clear_removes_only_app_owned_file_artifacts() {
    let root = std::env::temp_dir().join(random_id("conversation-clear-test"));
    let cache_artifact = receive_cache_dir(&root).join("scope/chunk.part");
    let outbound_artifact = outbound::outbound_cache_dir(&root).join("scope/chunk.part");
    let staged_artifact = saved_files_dir(&root).join("transfer.gpg");
    let user_export = root.join("user-selected-export.txt");
    std::fs::create_dir_all(
        cache_artifact
            .parent()
            .expect("cache fixture has a parent directory"),
    )
    .expect("cache fixture directory should be created");
    std::fs::create_dir_all(
        outbound_artifact
            .parent()
            .expect("outbound fixture has a parent directory"),
    )
    .expect("outbound fixture directory should be created");
    std::fs::create_dir_all(
        staged_artifact
            .parent()
            .expect("staging fixture has a parent directory"),
    )
    .expect("staging fixture directory should be created");
    std::fs::write(&cache_artifact, b"cache").expect("cache fixture should be written");
    std::fs::write(&outbound_artifact, b"outbound").expect("outbound fixture should be written");
    std::fs::write(&staged_artifact, b"staged").expect("staging fixture should be written");
    std::fs::write(&user_export, b"export").expect("export fixture should be written");

    clear_conversation_file_cache(&root).expect("conversation cache should clear");

    assert!(receive_cache_dir(&root).is_dir());
    assert!(!cache_artifact.exists());
    assert!(!outbound_artifact.exists());
    assert!(!saved_files_dir(&root).exists());
    assert_eq!(
        std::fs::read(&user_export).expect("user export should remain"),
        b"export"
    );
    std::fs::remove_dir_all(root).expect("test root should be removable");
}

#[test]
fn rejects_inconsistent_batch_metadata() {
    let first = chunk(0);
    let mut second = chunk(1);
    second.file_name = "different.txt".to_string();
    assert!(matches!(
        validate_chunk_batch(&FileChunkBatchInput {
            chunks: vec![first, second]
        }),
        Err(FileTransferError::BadRequest(_))
    ));
}

#[test]
fn calculates_chunk_sizes_without_decoding_and_rejects_invalid_base64() {
    let input = ValidatedChunkBatch::new(FileChunkBatchInput {
        chunks: vec![chunk(0), chunk(1)],
    })
    .unwrap();
    assert_eq!(input.chunk_sizes(), [(0, 1), (1, 1)]);

    let mut invalid = chunk(0);
    invalid.data_base64 = "*".to_string();
    assert!(matches!(
        ValidatedChunkBatch::new(FileChunkBatchInput {
            chunks: vec![invalid]
        }),
        Err(FileTransferError::BadRequest(_))
    ));
    let mut noncanonical = chunk(0);
    noncanonical.data_base64 = "YR".to_string();
    assert!(
        ValidatedChunkBatch::new(FileChunkBatchInput {
            chunks: vec![noncanonical]
        })
        .is_err()
    );
}

#[tokio::test]
async fn reports_authoritative_progress_after_each_persisted_batch() {
    let root = std::env::temp_dir().join(random_id("file-progress-test"));
    let cache = cache([7u8; 32]);
    let mut usage = ReceiveCacheUsage::default();

    let first = persist_test_batch(&root, vec![chunk(0)], &cache, &mut usage)
        .await
        .expect("first chunk should persist");
    assert_eq!(first.transfer_id, "file_test-1");
    assert_eq!(first.received_chunks, 1);
    assert_eq!(first.total_chunks, 2);
    assert!(!first.complete);

    let second = persist_test_batch(&root, vec![chunk(1)], &cache, &mut usage)
        .await
        .expect("second chunk should persist");
    assert_eq!(second.received_chunks, 2);
    assert!(second.complete);

    if root.exists() {
        std::fs::remove_dir_all(root).expect("test transfer directory should be removable");
    }
}

#[tokio::test]
async fn completed_non_preview_file_can_be_downloaded() {
    let root = std::env::temp_dir().join(random_id("file-download-test"));
    let key = [13u8; 32];
    let cache = cache(key);
    let mut usage = ReceiveCacheUsage::default();
    persist_test_batch(&root, vec![chunk(0), chunk(1)], &cache, &mut usage)
        .await
        .expect("completed file should persist");

    let mut retry = chunk(1);
    retry.data_base64 = "Yg".to_string();
    assert!(
        persist_test_batch(&root, vec![retry], &cache, &mut usage)
            .await
            .expect("retry should report the unchanged transfer")
            .complete
    );

    let (mut reader, mime_type, file_name) =
        open_completed_transfer_download(Some(&root), "file_test-1", &cache)
            .await
            .expect("completed file should download");
    let mut bytes = Vec::new();
    while let Some(chunk) = reader.next().await.expect("chunk should decrypt") {
        bytes.extend_from_slice(&chunk);
    }
    assert_eq!(bytes, b"aa");
    assert_eq!(mime_type, "text/plain");
    assert_eq!(file_name, "example.txt");
    assert!(
        read_completed_transfer(Some(&root), "file_test-1", &cache)
            .await
            .is_err()
    );
    let chunks_dir = scoped_receive_cache_dir(&root, &cache)
        .join("file_test-1")
        .join("chunks");
    let aad = cache_object_aad(&cache, "file_test-1", CacheObject::Chunk(1));
    std::fs::write(
        chunks_dir.join("00000001.part"),
        encrypt_bytes(&cache.key, b"b", &aad).unwrap(),
    )
    .expect("replacement chunk should be written");
    assert!(
        open_completed_transfer_download(Some(&root), "file_test-1", &cache)
            .await
            .is_err()
    );

    std::fs::remove_dir_all(root).expect("test transfer directory should be removable");
}

#[tokio::test]
async fn bounded_chunk_reader_stops_before_later_corrupt_chunks() {
    let root = std::env::temp_dir().join(random_id("file-bounded-read-test"));
    std::fs::create_dir_all(&root).expect("chunk directory should be created");
    let cache = cache([14u8; 32]);
    let aad = cache_object_aad(&cache, "file_test-1", CacheObject::Chunk(0));
    std::fs::write(
        root.join("00000000.part"),
        encrypt_bytes(&cache.key, b"aa", &aad).unwrap(),
    )
    .expect("first chunk should be written");
    std::fs::write(root.join("00000001.part"), b"not-encrypted")
        .expect("second chunk should be written");

    let result = read_chunks_bounded(
        CachedChunks {
            directory: &root,
            total: 2,
            cache: &cache,
            transfer_id: "file_test-1",
        },
        1,
        "bounded read",
    )
    .await;
    assert!(matches!(
        result,
        Err(FileTransferError::BadRequest(message)) if message == "bounded read"
    ));

    std::fs::remove_dir_all(root).expect("test chunk directory should be removable");
}

#[test]
fn encrypted_cache_objects_are_bound_to_their_context() {
    let cache = cache([15u8; 32]);
    let chunk_zero = cache_object_aad(&cache, "file_test-1", CacheObject::Chunk(0));
    let chunk_one = cache_object_aad(&cache, "file_test-1", CacheObject::Chunk(1));
    let encrypted = encrypt_bytes(&cache.key, b"payload", &chunk_zero).unwrap();

    assert_eq!(
        decrypt_bytes(&cache.key, &encrypted, &chunk_zero).unwrap(),
        b"payload"
    );
    assert!(decrypt_bytes(&cache.key, &encrypted, &chunk_one).is_err());
}

#[tokio::test]
async fn rejects_invalid_batch_without_persisting_earlier_chunks() {
    let root = std::env::temp_dir().join(random_id("file-atomic-test"));
    let cache = cache([9u8; 32]);
    let mut invalid = chunk(1);
    invalid.data_base64 = "*".to_string();
    let mut usage = ReceiveCacheUsage::default();

    let result = persist_test_batch(&root, vec![chunk(0), invalid], &cache, &mut usage).await;

    assert!(matches!(result, Err(FileTransferError::BadRequest(_))));
    assert_eq!(
        count_saved_chunks(
            &scoped_receive_cache_dir(&root, &cache)
                .join("file_test-1")
                .join("chunks")
        ),
        0
    );
    assert!(
        !scoped_receive_cache_dir(&root, &cache)
            .join("file_test-1")
            .exists()
    );
    if root.exists() {
        std::fs::remove_dir_all(root).expect("test transfer directory should be removable");
    }
}

#[tokio::test]
async fn rejects_metadata_changes_between_batches() {
    let root = std::env::temp_dir().join(random_id("file-metadata-test"));
    let cache = cache([11u8; 32]);
    let mut usage = ReceiveCacheUsage::default();
    persist_test_batch(&root, vec![chunk(0)], &cache, &mut usage)
        .await
        .expect("first batch should persist");

    let mut changed = chunk(1);
    changed.file_name = "changed.txt".to_string();
    let result = persist_test_batch(&root, vec![changed], &cache, &mut usage).await;

    assert!(matches!(result, Err(FileTransferError::BadRequest(_))));
    assert_eq!(
        count_saved_chunks(
            &scoped_receive_cache_dir(&root, &cache)
                .join("file_test-1")
                .join("chunks")
        ),
        1
    );
    std::fs::remove_dir_all(root).expect("test transfer directory should be removable");
}

#[tokio::test]
async fn rejects_completed_content_that_does_not_match_the_offer_commitment() {
    let root = std::env::temp_dir().join(random_id("file-integrity-test"));
    let cache = cache([16u8; 32]);
    let mut usage = ReceiveCacheUsage::default();
    let mut first = chunk(0);
    let mut second = chunk(1);
    first.content_sha256 = "0".repeat(64);
    second.content_sha256 = first.content_sha256.clone();

    let result = persist_test_batch(&root, vec![first, second], &cache, &mut usage).await;

    assert!(matches!(
        result,
        Err(FileTransferError::BadRequest(message))
            if message.contains("SHA-256 content verification")
    ));
    assert_eq!(usage.active_transfers(), 1);
    assert!(!list_resumes(Some(&root), &cache)[0].complete);
    std::fs::remove_dir_all(root).expect("test root should be removable");
}

#[tokio::test]
async fn saved_gpg_export_is_served_only_from_its_scoped_path() {
    let root = std::env::temp_dir().join(random_id("gpg-download-test"));
    let cache = cache([17u8; 32]);
    let mut usage = ReceiveCacheUsage::default();
    persist_test_batch(&root, vec![chunk(0), chunk(1)], &cache, &mut usage)
        .await
        .expect("completed file should persist");

    let transfer_id = "file_test-1";
    let transfer_dir = scoped_receive_cache_dir(&root, &cache).join(transfer_id);
    let saved_dir = saved_files_dir(&root);
    std::fs::create_dir_all(&saved_dir).expect("saved directory should be created");
    let saved_path = final_file_path(&saved_dir, "file_test-1-example.txt");
    std::fs::write(&saved_path, b"encrypted-output")
        .expect("encrypted export fixture should be written");
    let mut manifest = read_encrypted_manifest(&transfer_dir, &cache, transfer_id)
        .await
        .expect("manifest should decrypt");
    manifest["savedPath"] = json!(saved_path.display().to_string());
    manifest["savedStorageMode"] = json!("permanentGpg");
    write_encrypted_manifest(&transfer_dir, &manifest, &cache, transfer_id)
        .await
        .expect("updated manifest should persist");

    let (mut file, file_name, size) =
        open_saved_encrypted_transfer(Some(&root), transfer_id, &cache)
            .await
            .expect("scoped encrypted export should download");
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)
        .await
        .expect("fixture should stream");
    assert_eq!(bytes, b"encrypted-output");
    assert_eq!(size, bytes.len() as u64);
    assert_eq!(file_name, "example.txt.gpg");

    manifest["savedPath"] = json!(root.join("other.gpg").display().to_string());
    write_encrypted_manifest(&transfer_dir, &manifest, &cache, transfer_id)
        .await
        .expect("tampered-path fixture should persist");
    assert!(
        open_saved_encrypted_transfer(Some(&root), transfer_id, &cache)
            .await
            .is_err()
    );
    manifest["savedPath"] = json!(saved_path.display().to_string());
    write_encrypted_manifest(&transfer_dir, &manifest, &cache, transfer_id)
        .await
        .expect("restored manifest should persist");
    remove_receive_cache_transfer(Some(&root), transfer_id, &cache)
        .await
        .expect("local removal should remove cache and encrypted staging");
    assert!(!saved_path.exists());

    std::fs::remove_dir_all(root).expect("test root should be removable");
}

#[test]
fn encrypted_export_file_names_fit_portable_native_limits() {
    let saved_dir = std::path::Path::new("saved-files");
    let short = final_file_path(saved_dir, "file_test-1-example.txt");
    assert_eq!(short, saved_dir.join("file_test-1-example.txt.gpg"));

    let long = final_file_path(saved_dir, &"x".repeat(400));
    let file_name = long.file_name().unwrap().to_string_lossy();
    assert!(file_name.len() <= 240);
    assert!(file_name.ends_with(".gpg"));
}

#[tokio::test]
async fn completed_transfers_release_active_slots_and_can_be_removed() {
    let root = std::env::temp_dir().join(random_id("file-reclaim-test"));
    let cache = cache([12u8; 32]);
    let mut usage = ReceiveCacheUsage::default();
    persist_test_batch(&root, vec![chunk(0), chunk(1)], &cache, &mut usage)
        .await
        .expect("completed file should persist");

    assert_eq!(usage.active_transfers(), 0);
    assert!(usage.reserved_bytes() > 0);
    let rebuilt = inspect_receive_cache_usage(Some(&root), &cache).await;
    assert_eq!(rebuilt.active_transfers(), 0);
    assert_eq!(rebuilt.reserved_bytes(), usage.reserved_bytes());
    assert!(
        !scoped_receive_cache_dir(&root, &cache)
            .join("file_test-1")
            .join(LEGACY_PUBLIC_INDEX_FILE)
            .exists()
    );
    remove_receive_cache_transfer(Some(&root), "file_test-1", &cache)
        .await
        .expect("completed cache should be removable");
    usage.remove("file_test-1");
    assert_eq!(usage.reserved_bytes(), 0);
    std::fs::remove_dir_all(root).expect("test root should be removable");
}

#[tokio::test]
async fn receive_pause_survives_usage_rebuild() {
    let root = std::env::temp_dir().join(random_id("file-pause-rebuild-test"));
    let cache = cache([18u8; 32]);
    let mut usage = ReceiveCacheUsage::default();
    persist_test_batch(&root, vec![chunk(0)], &cache, &mut usage)
        .await
        .expect("partial file should persist");

    set_receive_cache_paused(Some(&root), "file_test-1", &cache, true)
        .await
        .expect("pause state should persist");
    let rebuilt = inspect_receive_cache_usage(Some(&root), &cache).await;
    assert!(rebuilt.is_paused("file_test-1"));
    assert!(list_resumes(Some(&root), &cache)[0].paused);

    set_receive_cache_paused(Some(&root), "file_test-1", &cache, false)
        .await
        .expect("resume state should persist");
    let rebuilt = inspect_receive_cache_usage(Some(&root), &cache).await;
    assert!(!rebuilt.is_paused("file_test-1"));
    assert!(!list_resumes(Some(&root), &cache)[0].paused);

    std::fs::remove_dir_all(root).expect("test root should be removable");
}

#[test]
fn startup_cleanup_keeps_manifest_only_and_fresh_staging_directories() {
    let root = std::env::temp_dir().join(random_id("file-cleanup-test"));
    let scope = receive_cache_dir(&root).join("scope");
    let resumable = scope.join("resumable");
    let fresh_staging = scope.join("fresh-staging");
    std::fs::create_dir_all(&resumable).expect("resumable directory should be created");
    std::fs::create_dir_all(&fresh_staging).expect("staging directory should be created");
    std::fs::write(resumable.join(ENCRYPTED_MANIFEST_FILE), b"encrypted")
        .expect("manifest placeholder should be written");
    std::fs::write(resumable.join(LEGACY_PUBLIC_INDEX_FILE), b"public")
        .expect("legacy index placeholder should be written");

    let removed = clean_startup_residue(&root).expect("startup cleanup should succeed");

    assert_eq!(removed, 1);
    assert!(resumable.exists());
    assert!(fresh_staging.exists());
    assert!(!resumable.join(LEGACY_PUBLIC_INDEX_FILE).exists());
    std::fs::remove_dir_all(root).expect("test root should be removable");
}

#[tokio::test]
async fn receive_cache_isolated_by_pairing_generation() {
    let root = std::env::temp_dir().join(random_id("file-scope-test"));
    let first = cache([21u8; 32]);
    let second = ReceiveCacheContext {
        key: Zeroizing::new([22u8; 32]),
        pairing_id: "pair-second".to_string(),
        generation: "cache-second".to_string(),
    };
    let mut usage = ReceiveCacheUsage::default();
    persist_test_batch(&root, vec![chunk(0), chunk(1)], &first, &mut usage)
        .await
        .expect("first pairing transfer should persist");

    assert_eq!(list_resumes(Some(&root), &first).len(), 1);
    assert!(list_resumes(Some(&root), &second).is_empty());
    assert!(
        open_completed_transfer_download(Some(&root), "file_test-1", &second)
            .await
            .is_err()
    );

    std::fs::remove_dir_all(root).expect("test root should be removable");
}
