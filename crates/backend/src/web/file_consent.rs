//! Authenticated local API for a recipient's explicit file decision.

use crate::applets::file_transfer::{self, ReceiveCacheContext};
use axum::{
    Extension, Json,
    body::Body,
    extract::State,
    http::{HeaderValue, header},
    response::Response,
};
use serde::{Deserialize, Serialize};

use crate::domain::state::{AppState, SessionRecord};
use crate::server::boot::AppError;
use crate::transport::file_consent::{
    FileCommitment, FileConsentStatus, ReceiveChoice, decide_incoming,
};

pub(super) fn memory_file_response(
    state: &AppState,
    cache: &ReceiveCacheContext,
    id: &str,
    preview: bool,
) -> Result<Option<Response>, AppError> {
    let Some((file, chunks)) = state
        .memory_receives
        .lock()
        .map_err(|_| AppError::internal("session file storage is unavailable"))?
        .open(cache, id)
        .map_err(crate::domain::storage::map_file_transfer_error)?
    else {
        return Ok(None);
    };
    let length: usize = chunks.iter().map(|chunk| chunk.len()).sum();
    if preview {
        if !file_transfer::is_safe_preview_mime(&file.mime_type) {
            return Err(AppError::bad_request(
                "file type is not safe for inline preview",
            ));
        }
        file_transfer::validate_inline_image_chunks(&file.mime_type, &chunks)
            .map_err(crate::domain::storage::map_file_transfer_error)?;
    }
    let body = Body::from_stream(futures_util::stream::iter(
        chunks.into_iter().map(Ok::<_, std::io::Error>),
    ));
    let mut response = Response::builder()
        .header(header::CONTENT_LENGTH, length)
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::CONTENT_SECURITY_POLICY, "default-src 'none'");
    if preview {
        response = response.header(header::CONTENT_TYPE, file.mime_type);
    } else {
        let name = file_transfer::sanitize_path_component(&file.file_name);
        let disposition = HeaderValue::from_str(&format!("attachment; filename=\"{name}\""))
            .map_err(|error| AppError::internal(error.to_string()))?;
        response = response
            .header(header::CONTENT_TYPE, "application/octet-stream")
            .header(header::CONTENT_DISPOSITION, disposition);
    }
    response
        .body(body)
        .map(Some)
        .map_err(|error| AppError::internal(error.to_string()))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileReceiveDecision {
    offer_id: String,
    commitment: FileCommitment,
    choice: ReceiveChoice,
}

#[derive(Serialize)]
pub(crate) struct FileReceiveDecisionResult {
    status: FileConsentStatus,
}

pub(crate) async fn receive_decision(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<FileReceiveDecision>,
) -> Result<Json<FileReceiveDecisionResult>, AppError> {
    let status = decide_incoming(&state, &input.offer_id, input.commitment, input.choice).await?;
    Ok(Json(FileReceiveDecisionResult { status }))
}
