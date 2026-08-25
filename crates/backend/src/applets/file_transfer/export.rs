//! Completed-file OpenPGP export and authenticated download.

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use tokio::{fs, io::AsyncWriteExt, process::Command};

use super::{
    CachedChunks, FileChunkResponse, FileStorageMode, FileTransferError, MAX_FILE_CHUNKS,
    MAX_FILE_TRANSFER_BYTES, ReceiveCacheContext, all_chunks_present, manifest_content_sha256,
    read_chunk, read_encrypted_manifest, require_manifest_cache_scope, sanitize_path_component,
    saved_files_dir, scoped_receive_cache_dir, valid_transfer_id, verify_chunks_sha256,
    write_encrypted_manifest, write_secure_atomic,
};
use crate::domain::config::normalize_gpg_fingerprint;
use crate::support::util::{now, random_id, secure_commit_file_atomic};

const MAX_GPG_EXPORT_BYTES: u64 = MAX_FILE_TRANSFER_BYTES + 1024 * 1024;
const GPG_FILE_EXPORT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(90);
const MAX_PORTABLE_FILE_NAME_BYTES: usize = 240;

pub(crate) async fn save_completed_transfer(
    file_dir: Option<&Path>,
    transfer_id: &str,
    mode: &FileStorageMode,
    cache: &ReceiveCacheContext,
) -> Result<FileChunkResponse, FileTransferError> {
    let Some(file_dir) = file_dir else {
        return Err(FileTransferError::BadRequest(
            "file save folder is not configured".to_string(),
        ));
    };
    if !valid_transfer_id(transfer_id) {
        return Err(FileTransferError::BadRequest(
            "transfer id is invalid".to_string(),
        ));
    }

    let transfer_id = sanitize_path_component(transfer_id);
    let transfer_dir = scoped_receive_cache_dir(file_dir, cache).join(&transfer_id);
    let manifest = read_encrypted_manifest(&transfer_dir, cache, &transfer_id).await?;
    require_manifest_cache_scope(&manifest, cache)?;
    let file_name = manifest
        .get("safeFileName")
        .and_then(Value::as_str)
        .or_else(|| manifest.get("fileName").and_then(Value::as_str))
        .map(sanitize_path_component)
        .unwrap_or_else(|| random_id("file"));
    let total_chunks = manifest
        .get("totalChunks")
        .and_then(Value::as_u64)
        .unwrap_or(0) as usize;
    if total_chunks == 0 {
        return Err(FileTransferError::BadRequest(
            "transfer cache has no chunks to save".to_string(),
        ));
    }
    if total_chunks > MAX_FILE_CHUNKS {
        return Err(FileTransferError::BadRequest(
            "transfer cache has too many chunks".to_string(),
        ));
    }

    let chunks_dir = transfer_dir.join("chunks");
    if !all_chunks_present(&chunks_dir, total_chunks).await {
        return Err(FileTransferError::BadRequest(
            "transfer is not complete yet".to_string(),
        ));
    }
    let content_sha256 = manifest_content_sha256(&manifest)?;
    verify_chunks_sha256(
        CachedChunks {
            directory: &chunks_dir,
            total: total_chunks,
            cache,
            transfer_id: &transfer_id,
        },
        content_sha256,
    )
    .await?;

    let saved_dir = saved_files_dir(file_dir);
    fs::create_dir_all(&saved_dir).await.map_err(|error| {
        FileTransferError::Internal(format!("failed to create saved-files folder: {error}"))
    })?;
    let final_path = final_file_path(&saved_dir, &format!("{transfer_id}-{file_name}"));
    let FileStorageMode::PermanentGpg { recipient } = mode;
    encrypt_chunks_with_gpg(
        recipient,
        &final_path,
        CachedChunks {
            directory: &chunks_dir,
            total: total_chunks,
            cache,
            transfer_id: &transfer_id,
        },
    )
    .await?;

    let mut updated_manifest = manifest;
    updated_manifest["savedPath"] = json!(final_path.display().to_string());
    updated_manifest["savedStorageMode"] = json!(mode.label());
    updated_manifest["savedAt"] = json!(now());
    write_encrypted_manifest(&transfer_dir, &updated_manifest, cache, &transfer_id).await?;

    Ok(FileChunkResponse {
        saved: true,
        complete: true,
        path: Some(final_path.display().to_string()),
        transfer_id: transfer_id.to_string(),
        received_chunks: total_chunks,
        total_chunks,
    })
}

pub(crate) async fn open_saved_encrypted_transfer(
    file_dir: Option<&Path>,
    transfer_id: &str,
    cache: &ReceiveCacheContext,
) -> Result<(fs::File, String, u64), FileTransferError> {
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
    if manifest.get("savedStorageMode").and_then(Value::as_str) != Some("permanentGpg") {
        return Err(FileTransferError::BadRequest(
            "encrypted export is not available".to_string(),
        ));
    }
    let file_name = manifest
        .get("safeFileName")
        .and_then(Value::as_str)
        .or_else(|| manifest.get("fileName").and_then(Value::as_str))
        .map(sanitize_path_component)
        .unwrap_or_else(|| random_id("file"));
    let saved_dir = saved_files_dir(file_dir);
    let expected_path = final_file_path(&saved_dir, &format!("{transfer_id}-{file_name}"));
    if manifest.get("savedPath").and_then(Value::as_str)
        != Some(expected_path.to_string_lossy().as_ref())
    {
        return Err(FileTransferError::BadRequest(
            "encrypted export path is invalid".to_string(),
        ));
    }
    let canonical_dir = fs::canonicalize(&saved_dir).await.map_err(|error| {
        FileTransferError::Internal(format!("failed to resolve saved-files folder: {error}"))
    })?;
    let canonical_path = fs::canonicalize(&expected_path).await.map_err(|error| {
        FileTransferError::Internal(format!("failed to resolve encrypted export: {error}"))
    })?;
    if canonical_path.parent() != Some(canonical_dir.as_path()) {
        return Err(FileTransferError::Internal(
            "encrypted export escaped the saved-files folder".to_string(),
        ));
    }
    let file = fs::File::open(&canonical_path).await.map_err(|error| {
        FileTransferError::Internal(format!("failed to open encrypted export: {error}"))
    })?;
    let metadata = file.metadata().await.map_err(|error| {
        FileTransferError::Internal(format!("failed to inspect encrypted export: {error}"))
    })?;
    if !metadata.is_file() || metadata.len() > MAX_GPG_EXPORT_BYTES {
        return Err(FileTransferError::Internal(
            "encrypted export is not a bounded regular file".to_string(),
        ));
    }
    Ok((file, format!("{file_name}.gpg"), metadata.len()))
}

pub(super) fn final_file_path(file_dir: &Path, file_name: &str) -> PathBuf {
    let suffix = ".gpg";
    if file_name.len() + suffix.len() <= MAX_PORTABLE_FILE_NAME_BYTES {
        return file_dir.join(format!("{file_name}{suffix}"));
    }
    let digest = Sha256::digest(file_name.as_bytes());
    let short_hash = digest[..8]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect::<String>();
    let prefix_bytes = MAX_PORTABLE_FILE_NAME_BYTES - suffix.len() - short_hash.len() - 1;
    // `sanitize_path_component` makes this input ASCII, but retaining the
    // char-boundary loop keeps the helper safe if a future caller changes.
    let mut prefix = String::new();
    for character in file_name.chars() {
        if prefix.len() + character.len_utf8() > prefix_bytes {
            break;
        }
        prefix.push(character);
    }
    file_dir.join(format!("{prefix}-{short_hash}{suffix}"))
}

async fn encrypt_chunks_with_gpg(
    recipient: &str,
    output_path: &Path,
    source: CachedChunks<'_>,
) -> Result<(), FileTransferError> {
    if recipient.trim().is_empty() {
        return Err(FileTransferError::BadRequest(
            "GPG recipient is required for permanent encrypted storage".to_string(),
        ));
    }
    let recipient = normalize_gpg_fingerprint(recipient).map_err(FileTransferError::BadRequest)?;

    let parent = output_path.parent().ok_or_else(|| {
        FileTransferError::Internal("GPG output path has no parent directory".to_string())
    })?;
    let file_name = output_path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("encrypted-file.gpg");
    let temporary_path = parent.join(format!(".{file_name}.{}.tmp", random_id("gpg")));
    write_secure_atomic(temporary_path.clone(), Vec::new(), "GPG staging file").await?;

    let mut command = Command::new("gpg");
    command
        .args([
            "--batch",
            "--yes",
            "--trust-model",
            "always",
            "--recipient",
            &recipient,
            "--encrypt",
            "--output",
        ])
        .arg(&temporary_path)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            let _ = fs::remove_file(&temporary_path).await;
            tracing::warn!(error = %error, "GPG file export could not start");
            return Err(FileTransferError::BadRequest(
                "GPG is unavailable on this device; install or configure gpg before encrypted export"
                    .to_string(),
            ));
        }
    };

    let operation = async {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| FileTransferError::Internal("failed to open gpg stdin".to_string()))?;
        for index in 0..source.total {
            let bytes = read_chunk(source, index).await?;
            stdin.write_all(&bytes).await.map_err(|error| {
                FileTransferError::Internal(format!("failed to stream file to gpg: {error}"))
            })?;
        }
        drop(stdin);
        child.wait().await.map_err(|error| {
            FileTransferError::Internal(format!("failed to wait for gpg: {error}"))
        })
    };
    let status = match tokio::time::timeout(GPG_FILE_EXPORT_TIMEOUT, operation).await {
        Ok(Ok(status)) => status,
        Ok(Err(error)) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = fs::remove_file(&temporary_path).await;
            return Err(error);
        }
        Err(_) => {
            let _ = child.kill().await;
            let _ = child.wait().await;
            let _ = fs::remove_file(&temporary_path).await;
            return Err(FileTransferError::Internal(
                "gpg file encryption timed out".to_string(),
            ));
        }
    };
    if !status.success() {
        let _ = fs::remove_file(&temporary_path).await;
        return Err(FileTransferError::BadRequest(
            "GPG could not encrypt to that fingerprint; confirm the full public key is installed"
                .to_string(),
        ));
    }

    let temporary_file = match fs::OpenOptions::new()
        .read(true)
        .open(&temporary_path)
        .await
    {
        Ok(file) => file,
        Err(error) => {
            let _ = fs::remove_file(&temporary_path).await;
            return Err(FileTransferError::Internal(format!(
                "failed to open staged GPG file: {error}"
            )));
        }
    };
    if let Err(error) = temporary_file.sync_all().await {
        let _ = fs::remove_file(&temporary_path).await;
        return Err(FileTransferError::Internal(format!(
            "failed to sync staged GPG file: {error}"
        )));
    }
    let staged_path = temporary_path.clone();
    let final_path = output_path.to_path_buf();
    let commit_result =
        tokio::task::spawn_blocking(move || secure_commit_file_atomic(&staged_path, &final_path))
            .await;
    match commit_result {
        Ok(Ok(())) => {}
        Ok(Err(error)) => {
            let _ = fs::remove_file(&temporary_path).await;
            return Err(FileTransferError::Internal(format!(
                "failed to commit GPG file: {error}"
            )));
        }
        Err(error) => {
            let _ = fs::remove_file(&temporary_path).await;
            return Err(FileTransferError::Internal(format!(
                "failed to commit GPG file: {error}"
            )));
        }
    }
    Ok(())
}
