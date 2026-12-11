//! Process-scoped ownership for the backend embedded in the native shell.
//!
//! A timed-out shutdown must remain an owned lifecycle state. Dropping the
//! thread handle would detach a backend that can still hold the persistent
//! profile lock, allowing a later activity or builder initialization to race
//! an owner whose termination was never observed.

use anyhow::{Context, Result, bail};
use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{Arc, Mutex, mpsc},
    thread,
    time::Duration,
};
use tokio::sync::oneshot;
use tracing::{error, warn};

use super::runtime::serve_with_shutdown;
use crate::domain::{config::*, state::BootstrapGrantIssuer};

const EMBEDDED_BACKEND_PORT: u16 = 0;
const STARTUP_TIMEOUT: Duration = Duration::from_secs(20);
const SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Debug, Clone)]
pub struct EmbeddedBackendInfo {
    pub bind_addr: std::net::SocketAddr,
    pub base_url: String,
    pub client_url: String,
    pub(crate) bootstrap_issuer: Option<BootstrapGrantIssuer>,
}

pub struct EmbeddedBackend {
    info: EmbeddedBackendInfo,
    shutdown: Option<oneshot::Sender<()>>,
    finished: Option<mpsc::Receiver<()>>,
    thread: Option<thread::JoinHandle<()>>,
}

impl EmbeddedBackend {
    pub fn info(&self) -> &EmbeddedBackendInfo {
        &self.info
    }

    pub fn issue_bootstrap_url(&self, runtime: &str) -> Result<String> {
        self.info
            .bootstrap_issuer
            .as_ref()
            .context("embedded backend bootstrap issuer is unavailable")?
            .issue_url(runtime)
            .map_err(anyhow::Error::msg)
    }

    fn request_shutdown(&mut self) {
        if let Some(shutdown) = self.shutdown.take() {
            let _ = shutdown.send(());
        }
    }

    fn join_with_timeout(&mut self, timeout: Duration) -> bool {
        self.request_shutdown();
        let finished = self.finished.as_ref().is_none_or(|finished| {
            matches!(
                finished.recv_timeout(timeout),
                Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected)
            )
        });
        if !finished {
            return false;
        }
        self.finished.take();
        if let Some(thread) = self.thread.take()
            && thread.join().is_err()
        {
            error!("embedded backend thread panicked during shutdown");
        }
        true
    }

    fn try_join_finished(&mut self) -> bool {
        let finished = self.finished.as_ref().is_none_or(|finished| {
            matches!(
                finished.try_recv(),
                Ok(()) | Err(mpsc::TryRecvError::Disconnected)
            )
        });
        if !finished {
            return false;
        }
        self.finished.take();
        if let Some(thread) = self.thread.take()
            && thread.join().is_err()
        {
            error!("embedded backend thread panicked during shutdown");
        }
        true
    }
}

impl Drop for EmbeddedBackend {
    fn drop(&mut self) {
        if !self.join_with_timeout(SHUTDOWN_TIMEOUT) {
            // Normal callers never reach this branch: the process controller
            // retains timed-out ownership. This is a last-resort diagnostic for
            // direct API users during process teardown.
            warn!("embedded backend ownership dropped before shutdown completed");
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EmbeddedBackendPhase {
    Idle,
    Starting,
    Running,
    Stopping,
    Failed,
    Unresolved,
}

impl EmbeddedBackendPhase {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Idle => "idle",
            Self::Starting => "starting",
            Self::Running => "running",
            Self::Stopping => "stopping",
            Self::Failed => "failed",
            Self::Unresolved => "unresolved",
        }
    }
}

#[derive(Debug, Clone)]
pub struct EmbeddedBackendStatus {
    pub phase: EmbeddedBackendPhase,
    pub info: Option<EmbeddedBackendInfo>,
    pub error: Option<String>,
}

enum LifecycleState<T> {
    Idle,
    Starting,
    Running(T),
    Stopping,
    Failed(String),
    Unresolved { owner: T, error: String },
}

impl<T> LifecycleState<T> {
    fn phase(&self) -> EmbeddedBackendPhase {
        match self {
            Self::Idle => EmbeddedBackendPhase::Idle,
            Self::Starting => EmbeddedBackendPhase::Starting,
            Self::Running(_) => EmbeddedBackendPhase::Running,
            Self::Stopping => EmbeddedBackendPhase::Stopping,
            Self::Failed(_) => EmbeddedBackendPhase::Failed,
            Self::Unresolved { .. } => EmbeddedBackendPhase::Unresolved,
        }
    }
}

struct ControllerInner {
    state: LifecycleState<EmbeddedBackend>,
}

/// One process-wide owner for the embedded backend.
///
/// Native-shell activity or builder recreation may share this controller. A
/// repeated reservation adopts the running backend, refuses a concurrent
/// start, and refuses to start while shutdown ownership is unresolved.
#[derive(Clone)]
pub struct EmbeddedBackendController {
    inner: Arc<Mutex<ControllerInner>>,
}

impl Default for EmbeddedBackendController {
    fn default() -> Self {
        Self::new()
    }
}

impl EmbeddedBackendController {
    pub fn new() -> Self {
        Self {
            inner: Arc::new(Mutex::new(ControllerInner {
                state: LifecycleState::Idle,
            })),
        }
    }

    /// Reserve the only startup slot. `Some(info)` safely adopts a backend
    /// already owned by this process; `None` assigns startup to the caller.
    pub fn reserve_start(&self) -> Result<Option<EmbeddedBackendInfo>> {
        let mut inner = self.lock()?;
        Self::reap_finished_locked(&mut inner);
        match &inner.state {
            LifecycleState::Running(backend) => Ok(Some(backend.info().clone())),
            LifecycleState::Idle | LifecycleState::Failed(_) => {
                inner.state = LifecycleState::Starting;
                Ok(None)
            }
            LifecycleState::Starting => bail!("embedded backend startup is already in progress"),
            LifecycleState::Stopping => bail!("embedded backend shutdown is in progress"),
            LifecycleState::Unresolved { error, .. } => {
                bail!("embedded backend ownership is unresolved; restart is blocked: {error}")
            }
        }
    }

    /// Complete a previously reserved start and publish either the owned
    /// backend or a stable failed state.
    pub fn complete_start(&self, result: Result<EmbeddedBackend>) -> Result<EmbeddedBackendInfo> {
        let mut inner = self.lock()?;
        if !matches!(inner.state, LifecycleState::Starting) {
            bail!("embedded backend startup reservation is no longer active");
        }
        match result {
            Ok(backend) => {
                let info = backend.info().clone();
                inner.state = LifecycleState::Running(backend);
                Ok(info)
            }
            Err(error) => {
                let message = format!("{error:#}");
                inner.state = LifecycleState::Failed(message.clone());
                Err(anyhow::anyhow!(message))
            }
        }
    }

    pub fn fail_reserved_start(&self, error: impl Into<String>) {
        if let Ok(mut inner) = self.inner.lock()
            && matches!(inner.state, LifecycleState::Starting)
        {
            inner.state = LifecycleState::Failed(error.into());
        }
    }

    pub fn status(&self) -> EmbeddedBackendStatus {
        let Ok(mut inner) = self.inner.lock() else {
            return EmbeddedBackendStatus {
                phase: EmbeddedBackendPhase::Failed,
                info: None,
                error: Some("embedded backend lifecycle lock is poisoned".to_string()),
            };
        };
        Self::reap_finished_locked(&mut inner);
        let (info, error) = match &inner.state {
            LifecycleState::Running(backend) => (Some(backend.info().clone()), None),
            LifecycleState::Failed(error) => (None, Some(error.clone())),
            LifecycleState::Unresolved { error, .. } => (None, Some(error.clone())),
            _ => (None, None),
        };
        EmbeddedBackendStatus {
            phase: inner.state.phase(),
            info,
            error,
        }
    }

    pub fn issue_bootstrap_url(&self, runtime: &str) -> Result<String> {
        let mut inner = self.lock()?;
        Self::reap_finished_locked(&mut inner);
        match &inner.state {
            LifecycleState::Running(backend) => backend.issue_bootstrap_url(runtime),
            LifecycleState::Failed(error) | LifecycleState::Unresolved { error, .. } => {
                bail!("embedded backend is unavailable: {error}")
            }
            state => bail!("embedded backend is not ready ({})", state.phase().as_str()),
        }
    }

    pub fn shutdown(&self) -> Result<()> {
        self.shutdown_with_timeout(SHUTDOWN_TIMEOUT)
    }

    fn shutdown_with_timeout(&self, timeout: Duration) -> Result<()> {
        let mut backend = {
            let mut inner = self.lock()?;
            Self::reap_finished_locked(&mut inner);
            match std::mem::replace(&mut inner.state, LifecycleState::Stopping) {
                LifecycleState::Running(backend) => backend,
                LifecycleState::Unresolved { owner, .. } => owner,
                state @ (LifecycleState::Idle | LifecycleState::Failed(_)) => {
                    inner.state = state;
                    return Ok(());
                }
                state @ (LifecycleState::Starting | LifecycleState::Stopping) => {
                    inner.state = state;
                    bail!(
                        "embedded backend cannot stop while {}",
                        inner.state.phase().as_str()
                    );
                }
            }
        };
        let stopped = backend.join_with_timeout(timeout);
        let mut inner = self.lock()?;
        if stopped {
            inner.state = LifecycleState::Idle;
            Ok(())
        } else {
            let error = format!(
                "shutdown did not complete within {} ms; profile ownership remains held",
                timeout.as_millis()
            );
            inner.state = LifecycleState::Unresolved {
                owner: backend,
                error: error.clone(),
            };
            bail!(error)
        }
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, ControllerInner>> {
        self.inner
            .lock()
            .map_err(|_| anyhow::anyhow!("embedded backend lifecycle lock is poisoned"))
    }

    fn reap_finished_locked(inner: &mut ControllerInner) {
        let finished = match &mut inner.state {
            LifecycleState::Running(backend) => backend.try_join_finished(),
            LifecycleState::Unresolved { owner, .. } => owner.try_join_finished(),
            _ => false,
        };
        if finished {
            inner.state = LifecycleState::Failed(
                "embedded backend stopped; restart may now be attempted".to_string(),
            );
        }
    }
}

struct BackendThreadCompletion(Option<mpsc::Sender<()>>);

impl Drop for BackendThreadCompletion {
    fn drop(&mut self) {
        if let Some(finished) = self.0.take() {
            let _ = finished.send(());
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum EmbeddedProfile {
    Temporary,
    SavedSession,
    Legacy,
}

/// Check a saved session's passphrase before the backend starts, so the
/// startup screen can show a precise error instead of a failed start. Returns
/// `None` when the saved session unlocks with the given passphrase (or none).
pub fn saved_session_unlock_error(
    base_dir: &std::path::Path,
    passphrase: Option<&str>,
) -> Option<String> {
    let directory = base_dir.join("exports");
    match crate::domain::state_store::checkpoint::load_blocking(&directory) {
        Ok(Some(checkpoint)) => checkpoint
            .unlocked(passphrase)
            .err()
            .map(|error| error.to_string()),
        Ok(None) => Some("the saved session could not be opened".to_string()),
        Err(_) => Some("the saved session could not be opened".to_string()),
    }
}

impl EmbeddedProfile {
    pub fn is_available(self, base_dir: &std::path::Path) -> bool {
        match self {
            Self::Temporary => true,
            Self::SavedSession => {
                crate::domain::state_store::checkpoint::exists_in(&base_dir.join("exports"))
            }
            Self::Legacy => {
                let state = base_dir.join("state");
                state.join(PERSISTED_STATE_FILE).is_file()
                    || state
                        .join(format!(".{PERSISTED_STATE_FILE}.backup"))
                        .is_file()
            }
        }
    }
}

pub fn spawn_embedded_backend(
    base_dir: PathBuf,
    public_dir: PathBuf,
    public_asset_hashes: HashMap<String, [u8; 32]>,
    profile: EmbeddedProfile,
    restore_passphrase: Option<crate::support::passphrase::Passphrase>,
) -> Result<EmbeddedBackend> {
    anyhow::ensure!(
        profile.is_available(&base_dir),
        "the selected embedded profile is unavailable"
    );
    spawn_backend_thread(embedded_options(
        base_dir,
        public_dir,
        public_asset_hashes,
        profile,
        restore_passphrase,
    ))
}

fn embedded_options(
    base_dir: PathBuf,
    public_dir: PathBuf,
    public_asset_hashes: HashMap<String, [u8; 32]>,
    profile: EmbeddedProfile,
    restore_passphrase: Option<crate::support::passphrase::Passphrase>,
) -> CliOptions {
    let legacy = profile == EmbeddedProfile::Legacy;
    CliOptions {
        host: "127.0.0.1".to_string(),
        port: EMBEDDED_BACKEND_PORT,
        public_dir,
        public_asset_hashes: Some(public_asset_hashes),
        state_dir: legacy.then(|| base_dir.join("state")),
        file_dir: legacy.then(|| base_dir.join("files")),
        temporary_file_root: (!legacy).then(|| base_dir.clone()),
        history_export_dir: (!legacy).then(|| base_dir.join("exports")),
        restore_checkpoint: profile == EmbeddedProfile::SavedSession,
        restore_passphrase: restore_passphrase.filter(|value| !value.is_empty()),
        storage: StorageSettings::default(),
        diagnostics_dir: None,
        instance_label: "tauri-embedded".to_string(),
        native_bootstrap: true,
        android_app_private_profile: cfg!(target_os = "android"),
        launch_browser: false,
        browser_executable: None,
    }
}

pub(crate) fn spawn_backend_thread(options: CliOptions) -> Result<EmbeddedBackend> {
    let (ready_tx, ready_rx) = mpsc::channel::<Result<EmbeddedBackendInfo, String>>();
    let ready_error_tx = ready_tx.clone();
    let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
    let (finished_tx, finished_rx) = mpsc::channel::<()>();
    let thread = thread::Builder::new()
        .name("secure-comms-backend".to_string())
        .spawn(move || {
            let _completion = BackendThreadCompletion(Some(finished_tx));
            let runtime = match tokio::runtime::Builder::new_multi_thread()
                .enable_all()
                .build()
            {
                Ok(runtime) => runtime,
                Err(error) => {
                    let _ = ready_error_tx.send(Err(error.to_string()));
                    return;
                }
            };
            let result = runtime.block_on(serve_with_shutdown(
                options,
                async move {
                    let _ = shutdown_rx.await;
                },
                move |info| {
                    let _ = ready_tx.send(Ok(info));
                },
            ));
            if let Err(error) = result {
                let _ = ready_error_tx.send(Err(error.to_string()));
                error!(error = %error, "embedded Secure Comms backend stopped with error");
            }
        })
        .context("failed to spawn embedded Secure Comms backend thread")?;

    let info = ready_rx
        .recv_timeout(STARTUP_TIMEOUT)
        .context("embedded Secure Comms backend did not become ready")?
        .map_err(anyhow::Error::msg)?;

    Ok(EmbeddedBackend {
        info,
        shutdown: Some(shutdown_tx),
        finished: Some(finished_rx),
        thread: Some(thread),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn temporary_embedded_start_leaves_legacy_and_checkpoint_files_alone() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path();
        let public_dir = dir.join("web");
        std::fs::create_dir_all(&public_dir).unwrap();
        let state_dir = dir.join("state");
        let exports = dir.join("exports");
        std::fs::create_dir_all(&state_dir).unwrap();
        std::fs::create_dir_all(&exports).unwrap();
        let legacy_path = state_dir.join(PERSISTED_STATE_FILE);
        let checkpoint_path = exports.join("session-checkpoint.json");
        std::fs::write(&legacy_path, b"legacy profile fixture").unwrap();
        std::fs::write(&checkpoint_path, b"checkpoint fixture").unwrap();
        assert!(EmbeddedProfile::Legacy.is_available(dir));
        assert!(EmbeddedProfile::SavedSession.is_available(dir));
        let options = |profile| {
            embedded_options(
                dir.to_path_buf(),
                public_dir.clone(),
                HashMap::new(),
                profile,
                None,
            )
        };
        let legacy = options(EmbeddedProfile::Legacy);
        assert_eq!(legacy.state_dir.as_deref(), Some(state_dir.as_path()));
        assert!(legacy.temporary_file_root.is_none());
        let restored = options(EmbeddedProfile::SavedSession);
        assert!(restored.restore_checkpoint);
        assert!(restored.state_dir.is_none());
        let temporary = options(EmbeddedProfile::Temporary);
        assert!(!temporary.restore_checkpoint);
        let state = crate::domain::state::AppState::new(temporary)
            .await
            .unwrap();
        let scratch = state.file_dir.as_deref().unwrap().clone();
        assert!(state.is_temporary_profile());
        assert!(scratch.starts_with(dir));
        assert_eq!(state.checkpoint_directory(), Some(exports.as_path()));
        assert_eq!(
            std::fs::read(&legacy_path).unwrap(),
            b"legacy profile fixture"
        );
        assert_eq!(
            std::fs::read(&checkpoint_path).unwrap(),
            b"checkpoint fixture"
        );
        state.capsule.close().await;
        drop(state);
        assert!(!scratch.exists());
    }

    #[test]
    fn lifecycle_phases_keep_unresolved_owner_distinct() {
        assert_eq!(
            LifecycleState::<()>::Idle.phase(),
            EmbeddedBackendPhase::Idle
        );
        assert_eq!(
            LifecycleState::<()>::Starting.phase(),
            EmbeddedBackendPhase::Starting
        );
        assert_eq!(
            LifecycleState::Running(()).phase(),
            EmbeddedBackendPhase::Running
        );
        assert_eq!(
            LifecycleState::Unresolved {
                owner: (),
                error: "timed out".to_string(),
            }
            .phase(),
            EmbeddedBackendPhase::Unresolved
        );
    }

    #[test]
    fn repeated_reservations_are_prevented_until_start_resolves() {
        let controller = EmbeddedBackendController::new();
        assert!(controller.reserve_start().unwrap().is_none());
        let error = controller.reserve_start().unwrap_err().to_string();
        assert!(error.contains("already in progress"));
        controller.fail_reserved_start("startup failed safely");
        assert_eq!(controller.status().phase, EmbeddedBackendPhase::Failed);
        assert!(controller.reserve_start().unwrap().is_none());
    }

    #[test]
    fn shutdown_timeout_retains_owner_and_blocks_restart_until_completion() {
        let controller = EmbeddedBackendController::new();
        let (shutdown_tx, _shutdown_rx) = oneshot::channel();
        let (finished_tx, finished_rx) = mpsc::channel();
        let (release_tx, release_rx) = mpsc::channel();
        let (completion_tx, completion_rx) = mpsc::channel();
        let thread = thread::spawn(move || {
            let _ = release_rx.recv();
            let _ = finished_tx.send(());
            let _ = completion_tx.send(());
        });
        let backend = EmbeddedBackend {
            info: EmbeddedBackendInfo {
                bind_addr: "127.0.0.1:1".parse().unwrap(),
                base_url: "http://127.0.0.1:1".to_string(),
                client_url: "http://127.0.0.1:1/app".to_string(),
                bootstrap_issuer: None,
            },
            shutdown: Some(shutdown_tx),
            finished: Some(finished_rx),
            thread: Some(thread),
        };
        controller.inner.lock().unwrap().state = LifecycleState::Running(backend);

        let error = controller
            .shutdown_with_timeout(Duration::from_millis(1))
            .unwrap_err()
            .to_string();
        assert!(error.contains("ownership remains held"));
        assert_eq!(controller.status().phase, EmbeddedBackendPhase::Unresolved);
        assert!(controller.reserve_start().is_err());

        release_tx.send(()).unwrap();
        completion_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("test backend should report completion");
        assert_eq!(controller.status().phase, EmbeddedBackendPhase::Failed);
        assert!(controller.reserve_start().unwrap().is_none());
        controller.fail_reserved_start("test complete");
    }
}
