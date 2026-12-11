#![cfg(target_os = "android")]

use anyhow::{Context, Result, bail};
use secure_comms_backend::EmbeddedProfile;
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};
use tauri::Manager;

mod background;
mod platform;

static BACKGROUND_MESSAGING: AtomicBool = AtomicBool::new(false);

static PROCESS_BACKEND: OnceLock<Arc<secure_comms_backend::EmbeddedBackendController>> =
    OnceLock::new();

fn process_backend() -> Arc<secure_comms_backend::EmbeddedBackendController> {
    PROCESS_BACKEND
        .get_or_init(|| Arc::new(secure_comms_backend::EmbeddedBackendController::new()))
        .clone()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let backend = process_backend();
    let setup_backend = backend.clone();
    let permission_backend = backend.clone();
    let permission_page = Arc::new(Mutex::new(None));
    let context = tauri::generate_context!();
    let result = tauri::Builder::default()
        .plugin(platform::navigation::plugin(
            backend.clone(),
            permission_page.clone(),
        ))
        .on_permission_request(move |webview, kind| {
            let status = permission_backend.status();
            // Android permission callbacks are synchronous on the UI thread.
            // Reading webview.url() dispatches back to that same thread; use
            // the origin recorded by the navigation guard instead.
            let page = permission_page.lock().ok();
            platform::navigation::permission_response(
                webview.label(),
                page.as_deref().and_then(|page| page.as_ref()),
                status
                    .info
                    .as_ref()
                    .map(|backend| backend.base_url.as_str()),
                kind,
            )
        })
        .invoke_handler(tauri::generate_handler![
            platform::platform_info,
            platform::issue_bootstrap,
            platform::start_session,
        ])
        .setup(move |app| {
            app.manage(Arc::new(Mutex::new(platform::BackendState::new(
                setup_backend.clone(),
            ))));
            let needs_choice = resolve_app_data_dir(app.handle())
                .is_ok_and(|root| platform::has_saved_profiles(&root));
            if !needs_choice {
                start_embedded_backend_supervisor(
                    app.handle(),
                    setup_backend.clone(),
                    EmbeddedProfile::Temporary,
                    None,
                );
            }
            Ok(())
        })
        .build(context);
    match result {
        Ok(app) => app.run(move |_, event| {
            if matches!(event, tauri::RunEvent::Exit)
                && !BACKGROUND_MESSAGING.load(Ordering::Acquire)
                && let Err(error) = backend.shutdown()
            {
                eprintln!("Secure Comms backend shutdown is unresolved: {error:#}");
            }
        }),
        Err(error) => {
            if let Err(shutdown_error) = backend.shutdown() {
                eprintln!("Secure Comms backend shutdown is unresolved: {shutdown_error:#}");
            }
            eprintln!("Secure Comms could not start: {error}");
        }
    }
}

fn start_embedded_backend_supervisor<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    backend: Arc<secure_comms_backend::EmbeddedBackendController>,
    profile: EmbeddedProfile,
    restore_passphrase: Option<secure_comms_backend::Passphrase>,
) {
    match backend.reserve_start() {
        Ok(Some(info)) => {
            println!(
                "Secure Comms adopted the process backend at {}",
                info.base_url
            );
            return;
        }
        Ok(None) => {}
        Err(error) => {
            eprintln!("Secure Comms backend initialization was prevented: {error:#}");
            return;
        }
    }
    let app_data_dir = match resolve_app_data_dir(app) {
        Ok(path) => path,
        Err(error) => {
            eprintln!("Secure Comms could not resolve its data directory: {error:#}");
            backend.fail_reserved_start(format!("{error:#}"));
            return;
        }
    };
    let (public_dir, public_asset_hashes) = match materialize_frontend(app, &app_data_dir) {
        Ok(materialized) => materialized,
        Err(error) => {
            eprintln!("Secure Comms could not prepare its frontend: {error:#}");
            backend.fail_reserved_start(format!("failed to prepare embedded frontend: {error:#}"));
            return;
        }
    };
    let backend_for_thread = backend.clone();
    let spawn_result = thread::Builder::new()
        .name("secure-comms-backend-start".to_string())
        .spawn(move || {
            match backend_for_thread.complete_start(start_embedded_backend(
                app_data_dir,
                public_dir,
                public_asset_hashes,
                profile,
                restore_passphrase,
            )) {
                Ok(info) => {
                    println!(
                        "Secure Comms embedded backend listening at {}",
                        info.base_url
                    );
                }
                Err(error) => {
                    eprintln!("Secure Comms embedded backend failed to start: {error:#}");
                }
            }
        });

    if let Err(error) = spawn_result {
        eprintln!("Secure Comms could not start its backend supervisor: {error}");
        backend.fail_reserved_start(format!(
            "failed to spawn embedded backend supervisor thread: {error}"
        ));
    }
}

fn resolve_app_data_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf> {
    app.path()
        .app_data_dir()
        .context("failed to resolve app data directory")
}

fn start_embedded_backend(
    app_data_dir: PathBuf,
    public_dir: PathBuf,
    public_asset_hashes: HashMap<String, [u8; 32]>,
    profile: EmbeddedProfile,
    restore_passphrase: Option<secure_comms_backend::Passphrase>,
) -> Result<secure_comms_backend::EmbeddedBackend> {
    std::fs::create_dir_all(&app_data_dir).with_context(|| {
        format!(
            "failed to create app data directory {}",
            app_data_dir.display()
        )
    })?;
    secure_comms_backend::spawn_embedded_backend(
        app_data_dir,
        public_dir,
        public_asset_hashes,
        profile,
        restore_passphrase,
    )
}

fn materialize_frontend<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    app_data_dir: &Path,
) -> Result<(PathBuf, HashMap<String, [u8; 32]>)> {
    let public_dir = app_data_dir.join("web");
    let resolver = app.asset_resolver();
    let asset_paths = resolver
        .iter()
        .map(|(path, _)| path.into_owned())
        .collect::<Vec<_>>();
    if asset_paths.is_empty() {
        bail!("the native package contains no embedded frontend assets");
    }
    let mut prepared_assets = Vec::with_capacity(asset_paths.len());
    let mut asset_hashes = HashMap::with_capacity(asset_paths.len());
    for asset_path in asset_paths {
        let relative_path = safe_asset_path(&asset_path)?;
        let asset = resolver
            .get(asset_path.clone())
            .with_context(|| format!("embedded frontend asset is missing: {asset_path}"))?;
        let bytes = asset.bytes().to_vec();
        asset_hashes.insert(
            relative_path.to_string_lossy().replace('\\', "/"),
            Sha256::digest(&bytes).into(),
        );
        prepared_assets.push((relative_path, bytes));
    }

    for required in ["index.html", "app.html"] {
        if !prepared_assets
            .iter()
            .any(|(path, _)| path == Path::new(required))
        {
            bail!("embedded frontend is missing {required}");
        }
    }

    if let Ok(metadata) = std::fs::symlink_metadata(&public_dir) {
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            bail!("embedded frontend destination is not an app-owned directory");
        }
        std::fs::remove_dir_all(&public_dir).with_context(|| {
            format!(
                "failed to clear embedded frontend directory {}",
                public_dir.display()
            )
        })?;
    }
    std::fs::create_dir_all(&public_dir).with_context(|| {
        format!(
            "failed to create embedded frontend directory {}",
            public_dir.display()
        )
    })?;

    for (relative_path, bytes) in prepared_assets {
        let destination = public_dir.join(&relative_path);
        if let Some(parent) = destination.parent() {
            std::fs::create_dir_all(parent).with_context(|| {
                format!(
                    "failed to create frontend asset directory {}",
                    parent.display()
                )
            })?;
        }
        std::fs::write(&destination, bytes)
            .with_context(|| format!("failed to write frontend asset {}", destination.display()))?;
    }
    println!(
        "Secure Comms prepared {} embedded frontend assets",
        asset_hashes.len()
    );
    Ok((public_dir, asset_hashes))
}

fn safe_asset_path(asset_path: &str) -> Result<PathBuf> {
    let relative = Path::new(asset_path.trim_start_matches('/'));
    if relative.as_os_str().is_empty()
        || !relative
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
    {
        bail!("embedded frontend contains an unsafe asset path: {asset_path}");
    }
    Ok(relative.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::safe_asset_path;
    use std::path::PathBuf;

    #[test]
    fn accepts_normal_embedded_asset_paths() {
        assert_eq!(
            safe_asset_path("/assets/app.js").expect("asset path should be safe"),
            PathBuf::from("assets/app.js")
        );
    }

    #[test]
    fn rejects_empty_or_traversing_asset_paths() {
        assert!(safe_asset_path("/").is_err());
        assert!(safe_asset_path("../outside.js").is_err());
        assert!(safe_asset_path("assets/../../outside.js").is_err());
    }
}
