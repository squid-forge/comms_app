use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use serde_json::json;
use std::path::Path as FsPath;
use tracing::{error, warn};

use crate::domain::state::*;

const INTERNAL_ERROR_RESPONSE: &str = "internal service error";
const PEER_UNAVAILABLE_RESPONSE: &str = "peer unavailable";

pub(crate) fn print_boot_sheet(summary: &BootSummary, credentials_path: Option<&FsPath>) {
    let displayed_client_url = if credentials_path.is_none() {
        summary
            .bootstrap_url
            .as_deref()
            .unwrap_or(&summary.client_url)
    } else {
        &summary.client_url
    };
    println!("Comms App Alpha Rust backend");
    println!("  Client UI: {displayed_client_url}");
    println!("  Instance:  {}", summary.instance_id);
    println!("  Client name: {}", summary.client.display_name);
    match credentials_path {
        Some(path) => println!(
            "  Boot credentials: {} (owner-only local file; any bootstrap grant expires and is retired after exchange)",
            path.display()
        ),
        None => println!(
            "  Boot credentials: not written; set COMMS_APP_SECURE_STATE_DIR to create the local bootstrap file"
        ),
    }
    println!("  Capsule endpoint: {}", summary.capsule.endpoint_id);
    println!(
        "  Capsule addresses: {} direct, {} relay",
        summary.capsule.direct_addr_count,
        summary.capsule.relay_urls.len()
    );
    println!(
        "  Capsule route: {}",
        if summary.capsule.relay_only {
            "relay-only"
        } else {
            "relay plus direct"
        }
    );
    println!("  Storage mode: {}", summary.storage.mode);
    println!("  Media: custom Iroh muxed WebM packets");
    if let Some(file_dir) = summary.file_dir.as_ref() {
        println!("  File folder: {file_dir}");
    }
}

#[derive(Debug)]
pub(crate) struct AppError {
    pub(crate) status: StatusCode,
    pub(crate) message: String,
}

impl AppError {
    pub(crate) fn bad_request(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            message: message.into(),
        }
    }

    pub(crate) fn unauthorized(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            message: message.into(),
        }
    }

    pub(crate) fn forbidden(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            message: message.into(),
        }
    }

    pub(crate) fn too_many_requests(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::TOO_MANY_REQUESTS,
            message: message.into(),
        }
    }

    pub(crate) fn internal(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            message: message.into(),
        }
    }

    pub(crate) fn insufficient_storage(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::INSUFFICIENT_STORAGE,
            message: message.into(),
        }
    }

    pub(crate) fn peer_unavailable(message: impl Into<String>) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            message: message.into(),
        }
    }

    pub(crate) fn response_message(&self) -> &str {
        if self.status == StatusCode::SERVICE_UNAVAILABLE {
            PEER_UNAVAILABLE_RESPONSE
        } else if self.status == StatusCode::INSUFFICIENT_STORAGE {
            "This device does not have enough writable storage for that file action."
        } else if self.status.is_server_error() {
            INTERNAL_ERROR_RESPONSE
        } else {
            &self.message
        }
    }
}

impl IntoResponse for AppError {
    fn into_response(self) -> Response {
        let response_message = self.response_message().to_string();
        let status = self.status;
        let message = self.message;
        if status.is_server_error() && status != StatusCode::SERVICE_UNAVAILABLE {
            error!(status = %status, error = %message, "request failed");
        } else {
            warn!(status = %status, error = %message, "request failed");
        }
        (
            status,
            Json(json!({
                "error": response_message,
            })),
        )
            .into_response()
    }
}

#[cfg(test)]
mod tests {
    use super::AppError;

    #[test]
    fn internal_error_details_are_not_exposed_to_clients() {
        let error = AppError::internal("failed to read /private/state/app-state.json");

        assert_eq!(error.response_message(), "internal service error");
        assert!(!error.response_message().contains("/private/state"));
    }

    #[test]
    fn actionable_request_errors_remain_visible() {
        let error = AppError::bad_request("pairing link is invalid");

        assert_eq!(error.response_message(), "pairing link is invalid");
    }

    #[test]
    fn peer_unavailable_details_are_safe_and_actionable() {
        let error =
            AppError::peer_unavailable("failed to contact private peer capsule at secret endpoint");

        assert_eq!(error.status, axum::http::StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(error.response_message(), "peer unavailable");
        assert!(!error.response_message().contains("secret endpoint"));
    }

    #[test]
    fn storage_failures_are_actionable_without_exposing_private_paths() {
        let error = AppError::insufficient_storage("write failed at /private/files/chunk");

        assert_eq!(error.status, axum::http::StatusCode::INSUFFICIENT_STORAGE);
        assert!(error.response_message().contains("writable storage"));
        assert!(!error.response_message().contains("/private/files"));
    }
}
