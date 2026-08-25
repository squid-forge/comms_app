use std::sync::{Arc, Mutex};

use secure_comms_backend::EmbeddedBackendController;
use serde::Serialize;

pub(crate) mod navigation;

const MAX_BOOTSTRAP_ISSUES_PER_LAUNCH: u8 = 4;
const BACKEND_START_FAILURE: &str =
    "embedded backend failed to start; see the native application logs";

const PLATFORM_OS: &str = std::env::consts::OS;

const PLATFORM_FAMILY: &str = "android";

const BOOTSTRAP_RUNTIME: &str = "tauri-android";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    os: &'static str,
    family: &'static str,
    backend_phase: &'static str,
    backend_base_url: Option<String>,
    backend_error: Option<String>,
    native_screen_frames: bool,
}

pub struct BackendState {
    controller: Arc<EmbeddedBackendController>,
    bootstrap_issues: u8,
}

impl BackendState {
    pub fn new(controller: Arc<EmbeddedBackendController>) -> Self {
        Self {
            controller,
            bootstrap_issues: 0,
        }
    }
}

#[tauri::command]
pub fn platform_info(backend: tauri::State<'_, Arc<Mutex<BackendState>>>) -> PlatformInfo {
    match backend.lock() {
        Ok(state) => {
            let snapshot = state.controller.status();
            PlatformInfo {
                os: PLATFORM_OS,
                family: PLATFORM_FAMILY,
                backend_phase: snapshot.phase.as_str(),
                backend_base_url: snapshot.info.map(|info| info.base_url),
                backend_error: public_backend_error(snapshot.error),
                native_screen_frames: false,
            }
        }
        Err(_) => PlatformInfo {
            os: PLATFORM_OS,
            family: PLATFORM_FAMILY,
            backend_phase: "failed",
            backend_base_url: None,
            backend_error: Some("embedded backend state is unavailable".to_string()),
            native_screen_frames: false,
        },
    }
}

fn public_backend_error(error: Option<String>) -> Option<String> {
    error.map(|_| BACKEND_START_FAILURE.to_string())
}

#[tauri::command]
pub fn issue_bootstrap(
    backend: tauri::State<'_, Arc<Mutex<BackendState>>>,
) -> Result<String, String> {
    issue_bootstrap_for_runtime(&backend, BOOTSTRAP_RUNTIME)
}

fn issue_bootstrap_for_runtime(
    backend: &tauri::State<'_, Arc<Mutex<BackendState>>>,
    runtime: &str,
) -> Result<String, String> {
    let mut state = backend
        .lock()
        .map_err(|_| "embedded backend state is unavailable".to_string())?;
    if state.bootstrap_issues >= MAX_BOOTSTRAP_ISSUES_PER_LAUNCH {
        return Err("embedded bootstrap retry limit reached; restart Comms App".to_string());
    }
    let url = state
        .controller
        .issue_bootstrap_url(runtime)
        .map_err(|_| "embedded bootstrap could not be issued".to_string())?;
    state.bootstrap_issues += 1;
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::{BACKEND_START_FAILURE, public_backend_error};

    #[test]
    fn backend_errors_do_not_expose_private_native_details() {
        let public = public_backend_error(Some(
            "failed to read /home/alice/private/profile.key".to_string(),
        ));

        assert_eq!(public.as_deref(), Some(BACKEND_START_FAILURE));
        assert_eq!(public_backend_error(None), None);
    }
}
