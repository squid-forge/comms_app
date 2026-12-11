use std::{
    path::Path,
    sync::{Arc, Mutex},
};

use secure_comms_backend::{EmbeddedBackendController, EmbeddedBackendPhase, EmbeddedProfile};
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
    saved_session_available: bool,
    legacy_profile_available: bool,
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
pub fn platform_info<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    backend: tauri::State<'_, Arc<Mutex<BackendState>>>,
) -> PlatformInfo {
    match backend.lock() {
        Ok(state) => {
            let snapshot = state.controller.status();
            let root = super::resolve_app_data_dir(&app).ok();
            let can_choose = matches!(
                snapshot.phase,
                EmbeddedBackendPhase::Idle | EmbeddedBackendPhase::Failed
            );
            PlatformInfo {
                os: PLATFORM_OS,
                family: PLATFORM_FAMILY,
                backend_phase: snapshot.phase.as_str(),
                backend_base_url: snapshot.info.map(|info| info.base_url),
                backend_error: public_backend_error(snapshot.error),
                saved_session_available: can_choose
                    && root
                        .as_deref()
                        .is_some_and(|path| EmbeddedProfile::SavedSession.is_available(path)),
                legacy_profile_available: can_choose
                    && root
                        .as_deref()
                        .is_some_and(|path| EmbeddedProfile::Legacy.is_available(path)),
            }
        }
        Err(_) => PlatformInfo {
            os: PLATFORM_OS,
            family: PLATFORM_FAMILY,
            backend_phase: "failed",
            backend_base_url: None,
            backend_error: Some("embedded backend state is unavailable".to_string()),
            saved_session_available: false,
            legacy_profile_available: false,
        },
    }
}

pub(super) fn has_saved_profiles(root: &Path) -> bool {
    EmbeddedProfile::SavedSession.is_available(root) || EmbeddedProfile::Legacy.is_available(root)
}

#[tauri::command]
pub async fn start_session<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    webview: tauri::webview::Webview<R>,
    backend: tauri::State<'_, Arc<Mutex<BackendState>>>,
    mode: String,
    passphrase: Option<secure_comms_backend::Passphrase>,
) -> Result<(), String> {
    if webview.label() != "main"
        || !webview
            .url()
            .is_ok_and(|url| navigation::is_bundled_origin(&url))
    {
        return Err("Session selection is available at app startup.".into());
    }
    let profile = match mode.as_str() {
        "temporary" => EmbeddedProfile::Temporary,
        "savedSession" => EmbeddedProfile::SavedSession,
        "legacy" => EmbeddedProfile::Legacy,
        _ => return Err("Unknown session choice.".into()),
    };
    let passphrase = passphrase.filter(|value| !value.is_empty());
    let controller = backend
        .lock()
        .map_err(|_| "The app session is unavailable.")?
        .controller
        .clone();
    if !matches!(
        controller.status().phase,
        EmbeddedBackendPhase::Idle | EmbeddedBackendPhase::Failed
    ) {
        return Err("A session is already starting or running.".into());
    }
    let root =
        super::resolve_app_data_dir(&app).map_err(|_| "The app data directory is unavailable.")?;
    if !profile.is_available(&root) {
        return Err("The selected saved session is unavailable.".into());
    }
    // Verify the passphrase before starting so a wrong one reports precisely
    // instead of failing the whole backend start.
    if profile == EmbeddedProfile::SavedSession {
        let preflight_passphrase = passphrase.clone();
        let error = tauri::async_runtime::spawn_blocking(move || {
            secure_comms_backend::saved_session_unlock_error(
                &root,
                preflight_passphrase
                    .as_ref()
                    .map(|passphrase| passphrase.as_str()),
            )
        })
        .await
        .map_err(|_| "The saved session check stopped.")?;
        if let Some(error) = error {
            return Err(error);
        }
    }
    super::start_embedded_backend_supervisor(&app, controller, profile, passphrase);
    Ok(())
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
        return Err("Embedded bootstrap retry limit reached. Restart the app.".to_string());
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
