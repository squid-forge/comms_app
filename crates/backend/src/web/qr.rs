//! Local QR pairing code API: render a shareable code and scan camera frames.

use axum::{Extension, Json, extract::State};
use serde::{Deserialize, Serialize};

use crate::applets;
use crate::domain::state::*;
use crate::server::boot::*;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QrCodeInput {
    pub data: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct QrScanInput {
    pub width: usize,
    pub height: usize,
    pub pixels: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QrCodeResponse {
    pub span: u32,
    pub path: String,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct QrScanResponse {
    pub text: Option<String>,
}

pub(crate) async fn client_qr_code(
    State(_state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<QrCodeInput>,
) -> Result<Json<QrCodeResponse>, AppError> {
    let (span, path) = applets::qr::render_code(&input.data).map_err(AppError::bad_request)?;
    Ok(Json(QrCodeResponse { span, path }))
}

pub(crate) async fn client_qr_scan(
    State(_state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<QrScanInput>,
) -> Result<Json<QrScanResponse>, AppError> {
    use base64::Engine;
    use base64::engine::general_purpose::STANDARD;
    let pixels = STANDARD
        .decode(input.pixels.as_bytes())
        .map_err(|_| AppError::bad_request("qr scan frame is not valid base64"))?;
    let text = applets::qr::decode_gray(&pixels, input.width, input.height)
        .map_err(AppError::bad_request)?;
    Ok(Json(QrScanResponse { text }))
}
