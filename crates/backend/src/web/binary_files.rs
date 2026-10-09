//! Bounded local binary uploads. Peer payloads and durable formats stay unchanged.

use axum::{
    Extension, Json,
    body::Bytes,
    extract::{Path, State},
    http::{HeaderMap, header},
};

use crate::{
    applets::file_transfer::{self, FileChunkInput, MAX_FILE_CHUNK_BYTES},
    domain::state::{AppState, SessionRecord},
    domain::storage::map_file_transfer_error,
    server::boot::AppError,
    web::{
        handlers::{claim_outbound_batch, staging_response, validate_staging_scope},
        responses::FileStageResponse,
    },
};

pub(crate) async fn upload(
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
    Path((transfer_id, index)): Path<(String, usize)>,
    headers: HeaderMap,
    bytes: Bytes,
) -> Result<Json<FileStageResponse>, AppError> {
    if headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        != Some("application/octet-stream")
    {
        return Err(AppError::bad_request(
            "binary file uploads require application/octet-stream",
        ));
    }
    if !file_transfer::valid_transfer_id(&transfer_id) || bytes.is_empty() {
        return Err(AppError::bad_request("invalid binary file upload"));
    }
    // Metadata comes from Rust's allocation, never from caller-supplied headers.
    let first = {
        let inner = state.read_inner();
        let transfer = inner
            .outbound_file_transfers
            .get(&transfer_id)
            .ok_or_else(|| AppError::bad_request("unknown file transfer allocation"))?;
        FileChunkInput {
            transfer_id,
            file_name: transfer.file_name.clone(),
            mime_type: transfer.mime_type.clone(),
            caption: transfer.caption.clone().unwrap_or_default(),
            content_sha256: transfer.content_sha256.clone(),
            total_chunks: transfer.total_chunks,
            index,
            data_base64: String::new(),
        }
    };
    let sizes: Vec<_> = bytes
        .chunks(MAX_FILE_CHUNK_BYTES)
        .enumerate()
        .map(|(offset, chunk)| (index.saturating_add(offset), chunk.len()))
        .collect();
    let (cache, _lease) = claim_outbound_batch(&state, &session, &first, &sizes)?;
    let _spool_guard = state.outbound_file_lock.lock().await;
    validate_staging_scope(&state, &session, &first, &sizes)?;
    let staged = file_transfer::stage_outbound_binary_batch(
        state.file_dir.as_deref().map(|path| path.as_path()),
        &cache,
        &first,
        &bytes,
    )
    .await
    .map_err(map_file_transfer_error)?;
    Ok(Json(staging_response(staged)))
}

#[cfg(test)]
#[path = "binary_files_tests.rs"]
mod tests;
