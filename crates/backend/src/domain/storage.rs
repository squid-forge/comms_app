use anyhow::Result;
use serde_json::Value;
use std::{
    io::{Read, Write},
    path::Path as FsPath,
    process::{Command, Stdio},
    thread,
    time::{Duration as StdDuration, Instant},
};
use time::OffsetDateTime;

use crate::applets;
use crate::applets::file_transfer::{FileStorageMode, ReceiveCacheContext};
use crate::domain::config::*;
use crate::domain::state::*;
use crate::server::boot::*;
use crate::support::util::*;

const GPG_EXPORT_TIMEOUT: StdDuration = StdDuration::from_secs(90);
const MAX_GPG_CONVERSATION_OUTPUT_BYTES: usize = 16 * 1024 * 1024;
const MAX_GPG_DIAGNOSTIC_BYTES: usize = 16 * 1024;
#[derive(Debug, Clone)]
pub(crate) struct ExplicitSaveMode {
    pub(crate) gpg_recipient: String,
}

pub(crate) fn file_settings(state: &AppState, cache: &ReceiveCacheContext) -> FileSettings {
    let outgoing_resumes = applets::file_transfer::list_outbound_spools(
        state.file_dir.as_ref().map(|path| path.as_path()),
        cache,
    )
    .into_iter()
    .map(|entry| OutboundFileResumeEntry {
        transfer_id: entry.metadata.transfer_id,
        client_transfer_id: entry.metadata.client_transfer_id,
        file_name: entry.metadata.file_name,
        mime_type: entry.metadata.mime_type,
        caption: entry.metadata.caption,
        content_sha256: entry.metadata.content_sha256,
        total_chunks: entry.metadata.total_chunks,
        staged_chunks: entry.staged_chunks,
        received_chunks: entry.acknowledged_indices.len(),
        total_bytes: entry.metadata.size,
        acknowledged_bytes: entry.acknowledged_bytes,
        complete: entry.acknowledged_indices.len() == entry.metadata.total_chunks,
        paused: entry.paused,
        outgoing: true,
    })
    .collect();
    FileSettings {
        save_dir: state
            .file_dir
            .as_ref()
            .map(|path| path.display().to_string()),
        cache_dir: state.file_dir.as_ref().map(|path| {
            applets::file_transfer::scoped_receive_cache_dir(path.as_path(), cache)
                .display()
                .to_string()
        }),
        saved_dir: state.file_dir.as_ref().map(|path| {
            applets::file_transfer::saved_files_dir(path.as_path())
                .display()
                .to_string()
        }),
        resumes: applets::file_transfer::list_resumes(
            state.file_dir.as_ref().map(|path| path.as_path()),
            cache,
        ),
        outgoing_resumes,
    }
}

pub(crate) fn explicit_save_mode_locked(
    inner: &InnerState,
    storage_mode: &str,
    gpg_recipient: &str,
) -> Result<ExplicitSaveMode, AppError> {
    let mode = normalize_storage_mode(storage_mode).map_err(AppError::bad_request)?;
    if mode != STORAGE_MODE_GPG {
        return Err(AppError::bad_request(
            "explicit saves must use permanentGpg encrypted storage",
        ));
    }
    let recipient = if gpg_recipient.trim().is_empty() {
        inner.settings.storage.gpg_recipient.clone()
    } else {
        gpg_recipient.to_string()
    };
    if recipient.trim().is_empty() {
        return Err(AppError::bad_request(
            "GPG recipient is required for encrypted saves",
        ));
    }
    let recipient = normalize_gpg_fingerprint(&recipient).map_err(AppError::bad_request)?;

    Ok(ExplicitSaveMode {
        gpg_recipient: recipient,
    })
}

pub(crate) fn explicit_file_storage_mode_locked(
    storage_mode: &str,
    gpg_recipient: &str,
) -> Result<FileStorageMode, AppError> {
    let mode = normalize_storage_mode(storage_mode).map_err(AppError::bad_request)?;
    if mode != STORAGE_MODE_GPG {
        return Err(AppError::bad_request(
            "encrypted file export must use permanentGpg storage",
        ));
    }
    let recipient = normalize_gpg_fingerprint(gpg_recipient).map_err(AppError::bad_request)?;
    Ok(FileStorageMode::PermanentGpg { recipient })
}

pub(crate) fn is_conversation_message(message: &PeerMessageEntry) -> bool {
    matches!(
        message.payload.get("kind").and_then(Value::as_str),
        Some("chat") | Some("file_offer")
    )
}

pub(crate) fn is_transient_payload(payload: &Value) -> bool {
    matches!(
        payload.get("kind").and_then(Value::as_str),
        Some(
            "iroh_media_control"
                | "iroh_media_packet"
                | "iroh_media_packet_batch"
                | "file_chunk"
                | "file_chunk_batch"
                | "file_transfer_control"
        )
    )
}

pub(crate) fn is_media_packet_payload(payload: &Value) -> bool {
    matches!(
        payload.get("kind").and_then(Value::as_str),
        Some("iroh_media_packet" | "iroh_media_packet_batch")
    )
}

pub(crate) fn save_json_document(
    file_dir: &FsPath,
    folder: &str,
    prefix: &str,
    save_mode: &ExplicitSaveMode,
    document: &Value,
) -> Result<String, AppError> {
    let folder_path = file_dir.join(folder);
    std::fs::create_dir_all(&folder_path).map_err(|error| AppError::internal(error.to_string()))?;
    let timestamp = safe_file_label(&format_time(OffsetDateTime::now_utc()));
    let prefix = safe_file_label(prefix);
    let plaintext = format!(
        "{}\n",
        serde_json::to_string_pretty(document)
            .map_err(|error| AppError::internal(error.to_string()))?
    );
    let encrypted =
        gpg_encrypt_text(&save_mode.gpg_recipient, &plaintext).map_err(AppError::internal)?;
    let path = folder_path.join(format!("{prefix}-{timestamp}.json.gpg.asc"));
    secure_write_file_atomic(&path, encrypted.as_bytes())
        .map_err(|error| AppError::internal(error.to_string()))?;
    Ok(path.display().to_string())
}

pub(crate) fn gpg_encrypt_text(recipient: &str, plaintext: &str) -> Result<String, String> {
    if recipient.trim().is_empty() {
        return Err("GPG recipient is required".to_string());
    }
    let recipient = normalize_gpg_fingerprint(recipient)?;

    // `--trust-model always` deliberately bypasses GPG's web-of-trust check.
    // The recipient is an explicit key selector from persistent settings or an
    // authenticated local save request, passed as one process argument rather
    // than through a shell. This operation guarantees encryption to the key GPG
    // selects; it does not certify that key's owner. A full fingerprint is
    // required, and users must verify it separately. Remote peer payloads cannot
    // select the export recipient.
    let mut child = Command::new("gpg")
        .args([
            "--batch",
            "--yes",
            "--armor",
            "--trust-model",
            "always",
            "--recipient",
            &recipient,
            "--encrypt",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("failed to run gpg: {error}"))?;
    let mut stdin = child
        .stdin
        .take()
        .ok_or_else(|| "failed to open gpg stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "failed to open gpg stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "failed to open gpg stderr".to_string())?;
    let plaintext = plaintext.as_bytes().to_vec();
    let writer = thread::spawn(move || stdin.write_all(&plaintext));
    let output_reader =
        thread::spawn(move || read_bounded_pipe(stdout, MAX_GPG_CONVERSATION_OUTPUT_BYTES));
    let diagnostic_reader =
        thread::spawn(move || read_bounded_pipe(stderr, MAX_GPG_DIAGNOSTIC_BYTES));

    let deadline = Instant::now() + GPG_EXPORT_TIMEOUT;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(status),
            Ok(None) if Instant::now() < deadline => {
                thread::sleep(StdDuration::from_millis(25));
            }
            Ok(None) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err("gpg encryption timed out".to_string());
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                break Err(format!("failed to wait for gpg: {error}"));
            }
        }
    };

    let write_result = writer
        .join()
        .map_err(|_| "gpg input writer stopped".to_string())?;
    let encrypted = output_reader
        .join()
        .map_err(|_| "gpg output reader stopped".to_string())?
        .map_err(|error| format!("failed to read gpg output: {error}"))?;
    // Always drain diagnostics, but never reflect GPG's raw stderr into the
    // browser response or durable application state.
    let diagnostic_result = diagnostic_reader
        .join()
        .map_err(|_| "gpg diagnostic reader stopped".to_string())?;

    let status = status?;
    write_result.map_err(|error| format!("failed to write to gpg: {error}"))?;
    diagnostic_result.map_err(|error| format!("failed to read gpg diagnostics: {error}"))?;
    if !status.success() {
        return Err("gpg failed to encrypt conversation".to_string());
    }
    String::from_utf8(encrypted).map_err(|_| "gpg returned non-text armored output".to_string())
}

fn read_bounded_pipe(reader: impl Read, max_bytes: usize) -> std::io::Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader
        .take((max_bytes.saturating_add(1)) as u64)
        .read_to_end(&mut bytes)?;
    if bytes.len() > max_bytes {
        return Err(std::io::Error::other(
            "gpg process output exceeded its limit",
        ));
    }
    Ok(bytes)
}

pub(crate) fn map_file_transfer_error(
    error: applets::file_transfer::FileTransferError,
) -> AppError {
    match error {
        applets::file_transfer::FileTransferError::BadRequest(message) => {
            AppError::bad_request(message)
        }
        applets::file_transfer::FileTransferError::Internal(message) => AppError::internal(message),
        applets::file_transfer::FileTransferError::StorageUnavailable(message) => {
            AppError::insufficient_storage(message)
        }
    }
}

pub(crate) fn clean_text(value: &str, max_len: usize) -> Result<String, AppError> {
    let value = value.trim().chars().take(max_len).collect::<String>();
    if value.is_empty() {
        return Err(AppError::bad_request("value is required"));
    }
    Ok(value)
}

pub(crate) fn payload_kind(value: &Value) -> &str {
    value
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("unknown")
}

pub(crate) fn normalized_peer_label(value: &str) -> String {
    if value.trim().is_empty() {
        "Peer".to_string()
    } else {
        value.trim().chars().take(80).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::gpg_encrypt_text;

    #[test]
    fn conversation_export_rejects_ambiguous_gpg_key_selectors() {
        let error = gpg_encrypt_text("recipient@example.test", "private message")
            .expect_err("an email address must not select an encryption key");

        assert!(error.contains("full 40- or 64-character hexadecimal GPG fingerprint"));
    }
}
