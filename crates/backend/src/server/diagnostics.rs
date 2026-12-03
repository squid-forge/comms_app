//! Runtime diagnostics for local development and support.
//!
//! Diagnostics observe the running app and write redacted health/log artifacts,
//! but they are not part of any applet payload contract or peer protocol.

use serde_json::{Value, json};
use std::{
    fs::OpenOptions,
    io::{self, Write},
    net::SocketAddr,
    path::{Path as FsPath, PathBuf},
    process,
    sync::{Arc, Mutex},
};
use time::OffsetDateTime;
use tracing::{info, warn};
use tracing_subscriber::{
    EnvFilter, Layer, fmt::MakeWriter, layer::SubscriberExt, util::SubscriberInitExt,
};

use crate::{
    domain::config::CliOptions,
    domain::state::AppState,
    domain::storage::file_settings,
    server::runtime::HISTORY_LIMIT,
    support::util::{
        format_time, random_id, safe_file_label, secure_create_dir_all, secure_write_file,
        server_urls,
    },
};

#[cfg(unix)]
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

const HEALTH_INTERVAL_SECONDS: u64 = 10;
const MAX_DIAGNOSTIC_LOG_BYTES: u64 = 8 * 1024 * 1024;
const MAX_DIAGNOSTIC_RUN_DIRECTORIES: usize = 10;
const RUN_MARKER_FILE: &str = ".comms-app-diagnostics-run";
const LOG_CAP_MARKER: &[u8] =
    b"\n[diagnostic log capped; restart the app to begin a new run log]\n";
const DEFAULT_DIAGNOSTIC_LOG_FILTER: &str =
    "info,iroh=warn,iroh_relay=warn,noq=off,noq_proto=off,netwatch=warn";
const DEFAULT_TERMINAL_LOG_FILTER: &str =
    "info,iroh=warn,iroh_relay=warn,noq=off,noq_proto=off,netwatch=warn";

#[derive(Debug, Clone)]
pub(crate) struct DiagnosticsConfig {
    pub(crate) label: String,
    pub(crate) run_id: String,
    pub(crate) run_dir: PathBuf,
    latest_dir: PathBuf,
    run_log_path: PathBuf,
    latest_log_path: PathBuf,
    run_health_path: PathBuf,
    latest_health_path: PathBuf,
    run_manifest_path: PathBuf,
    latest_manifest_path: PathBuf,
}

impl DiagnosticsConfig {
    pub(crate) fn from_options(options: &CliOptions) -> Option<Self> {
        let root = options.diagnostics_dir.as_ref()?;
        let label = safe_file_label(&options.instance_label);
        let timestamp = safe_file_label(&format_time(OffsetDateTime::now_utc()));
        let suffix = random_id("run");
        let run_id = format!("{timestamp}-{label}-{suffix}");
        let runs_dir = root.join("runs");
        let run_dir = runs_dir.join(&run_id);
        let latest_dir = root.join("latest");

        if let Err(error) = secure_create_dir_all(&runs_dir) {
            eprintln!(
                "  Diagnostics: could not create {}: {error}",
                runs_dir.display()
            );
            return None;
        }
        if let Err(error) =
            prune_owned_run_directories(&runs_dir, MAX_DIAGNOSTIC_RUN_DIRECTORIES.saturating_sub(1))
        {
            eprintln!(
                "  Diagnostics: old run retention under {} was incomplete: {error}",
                runs_dir.display()
            );
        }
        if let Err(error) = secure_create_dir_all(&run_dir) {
            eprintln!(
                "  Diagnostics: could not create {}: {error}",
                run_dir.display()
            );
            return None;
        }
        let marker_path = run_dir.join(RUN_MARKER_FILE);
        if let Err(error) = secure_write_file(&marker_path, format!("{run_id}\n").as_bytes()) {
            eprintln!(
                "  Diagnostics: could not mark owned run directory {}: {error}",
                run_dir.display()
            );
            let _ = std::fs::remove_file(marker_path);
            let _ = std::fs::remove_dir(&run_dir);
            return None;
        }
        if let Err(error) = secure_create_dir_all(&latest_dir) {
            eprintln!(
                "  Diagnostics: could not create {}: {error}",
                latest_dir.display()
            );
            let _ = remove_owned_run_directory(&run_dir);
            return None;
        }

        Some(Self {
            run_log_path: run_dir.join(format!("{label}.log")),
            latest_log_path: latest_dir.join(format!("latest-{label}.log")),
            run_health_path: run_dir.join(format!("{label}.health.json")),
            latest_health_path: latest_dir.join(format!("latest-{label}.health.json")),
            run_manifest_path: run_dir.join(format!("{label}.manifest.json")),
            latest_manifest_path: latest_dir.join(format!("latest-{label}.manifest.json")),
            label,
            run_id,
            run_dir,
            latest_dir,
        })
    }
}

fn prune_owned_run_directories(runs_dir: &FsPath, keep: usize) -> io::Result<()> {
    let mut owned = Vec::new();
    for entry in std::fs::read_dir(runs_dir)? {
        let entry = entry?;
        if entry.file_type()?.is_dir() && owned_run_files(&entry.path())?.is_some() {
            owned.push(entry.path());
        }
    }
    owned.sort_by(|left, right| left.file_name().cmp(&right.file_name()));
    let remove_count = owned.len().saturating_sub(keep);
    let mut first_error = None;
    for path in owned.into_iter().take(remove_count) {
        if let Err(error) = remove_owned_run_directory(&path)
            && first_error.is_none()
        {
            first_error = Some(error);
        }
    }
    first_error.map_or(Ok(()), Err)
}

fn owned_run_files(run_dir: &FsPath) -> io::Result<Option<Vec<PathBuf>>> {
    let Some(run_name) = run_dir.file_name().and_then(|name| name.to_str()) else {
        return Ok(None);
    };
    let marker = run_dir.join(RUN_MARKER_FILE);
    let marker_metadata = match std::fs::symlink_metadata(&marker) {
        Ok(metadata) if metadata.file_type().is_file() && metadata.len() <= 256 => metadata,
        Ok(_) => return Ok(None),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    if !marker_metadata.file_type().is_file()
        || std::fs::read_to_string(&marker)?.trim() != run_name
    {
        return Ok(None);
    }

    let mut files = Vec::new();
    let mut log_files = 0;
    let mut health_files = 0;
    let mut manifest_files = 0;
    for entry in std::fs::read_dir(run_dir)? {
        if files.len() >= 4 {
            return Ok(None);
        }
        let entry = entry?;
        if !entry.file_type()?.is_file() {
            return Ok(None);
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            return Ok(None);
        };
        match name {
            RUN_MARKER_FILE => {}
            value if value.ends_with(".health.json") => health_files += 1,
            value if value.ends_with(".manifest.json") => manifest_files += 1,
            value if value.ends_with(".log") => log_files += 1,
            _ => return Ok(None),
        }
        if log_files > 1 || health_files > 1 || manifest_files > 1 {
            return Ok(None);
        }
        files.push(entry.path());
    }
    if !files.iter().any(|path| path == &marker) {
        return Ok(None);
    }
    Ok(Some(files))
}

fn remove_owned_run_directory(run_dir: &FsPath) -> io::Result<()> {
    let Some(mut files) = owned_run_files(run_dir)? else {
        return Err(io::Error::other(
            "refusing to remove an unrecognized diagnostic run directory",
        ));
    };
    files.sort_by_key(|path| path.file_name().is_some_and(|name| name == RUN_MARKER_FILE));
    for file in files {
        std::fs::remove_file(file)?;
    }
    std::fs::remove_dir(run_dir)
}

#[derive(Clone)]
struct LogWriter {
    files: Arc<Mutex<Vec<BoundedLogFile>>>,
}

impl LogWriter {
    fn new(config: &DiagnosticsConfig) -> io::Result<Self> {
        let run_log = secure_open_log(&config.run_log_path, true)?;
        let latest_log = secure_open_log(&config.latest_log_path, false)?;
        Ok(Self {
            files: Arc::new(Mutex::new(vec![run_log, latest_log])),
        })
    }
}

struct BoundedLogFile {
    file: std::fs::File,
    written: u64,
    max_bytes: u64,
    capped: bool,
}

impl BoundedLogFile {
    fn new(file: std::fs::File, max_bytes: u64) -> io::Result<Self> {
        let written = file.metadata()?.len();
        Ok(Self {
            file,
            written,
            max_bytes,
            capped: written.saturating_add(LOG_CAP_MARKER.len() as u64) > max_bytes,
        })
    }
}

impl Write for BoundedLogFile {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        if self.capped {
            return Ok(buffer.len());
        }
        let next_size = self
            .written
            .saturating_add(buffer.len() as u64)
            .saturating_add(LOG_CAP_MARKER.len() as u64);
        if next_size <= self.max_bytes {
            self.file.write_all(buffer)?;
            self.written = self.written.saturating_add(buffer.len() as u64);
        } else {
            self.file.write_all(LOG_CAP_MARKER)?;
            self.written = self.written.saturating_add(LOG_CAP_MARKER.len() as u64);
            self.capped = true;
        }
        Ok(buffer.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

fn secure_open_log(path: &FsPath, append: bool) -> io::Result<BoundedLogFile> {
    if let Some(parent) = path.parent() {
        secure_create_dir_all(parent)?;
    }
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "diagnostic log destination is not a regular file",
            ));
        }
        Ok(_) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let mut options = OpenOptions::new();
    options.create(true).write(true);
    if append {
        options.append(true);
    } else {
        options.truncate(true);
    }
    #[cfg(unix)]
    {
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "diagnostic log destination is not a regular file",
        ));
    }
    #[cfg(unix)]
    {
        file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    BoundedLogFile::new(file, MAX_DIAGNOSTIC_LOG_BYTES)
}

impl<'a> MakeWriter<'a> for LogWriter {
    type Writer = TeeWriter;

    fn make_writer(&'a self) -> Self::Writer {
        TeeWriter {
            files: self.files.clone(),
        }
    }
}

struct TeeWriter {
    files: Arc<Mutex<Vec<BoundedLogFile>>>,
}

impl TeeWriter {
    fn for_each_file(
        &self,
        mut action: impl FnMut(&mut BoundedLogFile) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut files = self
            .files
            .lock()
            .map_err(|_| io::Error::other("diagnostic log writer lock is poisoned"))?;
        let mut first_error = None;
        for file in files.iter_mut() {
            if let Err(error) = action(file)
                && first_error.is_none()
            {
                first_error = Some(error);
            }
        }
        first_error.map_or(Ok(()), Err)
    }
}

impl Write for TeeWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.for_each_file(|file| file.write_all(buf))?;
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        self.for_each_file(Write::flush)
    }
}

pub(crate) fn init_tracing(diagnostics: Option<DiagnosticsConfig>) {
    if let Some(config) = diagnostics.as_ref() {
        match LogWriter::new(config) {
            Ok(writer) => {
                let terminal_layer = tracing_subscriber::fmt::layer()
                    .compact()
                    .with_target(false)
                    .with_writer(io::stdout)
                    .with_filter(terminal_log_filter());
                let diagnostics_layer = tracing_subscriber::fmt::layer()
                    .compact()
                    .with_target(true)
                    .with_file(true)
                    .with_line_number(true)
                    .with_thread_names(cfg!(debug_assertions))
                    .with_writer(writer)
                    .with_filter(diagnostic_log_filter());
                let installed = tracing_subscriber::registry()
                    .with(terminal_layer)
                    .with(diagnostics_layer)
                    .try_init();
                if installed.is_ok() {
                    info!(
                        label = %config.label,
                        run_id = %config.run_id,
                        run_log = %config.run_log_path.display(),
                        latest_log = %config.latest_log_path.display(),
                        max_log_bytes = MAX_DIAGNOSTIC_LOG_BYTES,
                        retained_run_directories = MAX_DIAGNOSTIC_RUN_DIRECTORIES,
                        "diagnostic logging initialized"
                    );
                }
                return;
            }
            Err(error) => {
                eprintln!(
                    "  Diagnostics: could not open log files under {}: {error}",
                    config.run_dir.display()
                );
            }
        }
    }

    let mut builder = tracing_subscriber::fmt()
        .compact()
        .with_target(false)
        .with_env_filter(terminal_log_filter());
    if cfg!(debug_assertions) {
        builder = builder
            .with_thread_names(true)
            .with_file(true)
            .with_line_number(true);
    }
    // Embedded backend retries share the process-wide subscriber installed at first startup.
    let _ = builder.try_init();
}

fn diagnostic_log_filter() -> EnvFilter {
    if let Ok(value) = std::env::var("COMMS_APP_LOG_FILTER") {
        return EnvFilter::new(value);
    }
    EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new(DEFAULT_DIAGNOSTIC_LOG_FILTER))
}

fn terminal_log_filter() -> EnvFilter {
    std::env::var("COMMS_APP_TERMINAL_LOG_FILTER")
        .map(EnvFilter::new)
        .unwrap_or_else(|_| EnvFilter::new(DEFAULT_TERMINAL_LOG_FILTER))
}

pub(crate) fn start_health_writer(
    diagnostics: DiagnosticsConfig,
    state: AppState,
    bind_addr: SocketAddr,
) {
    tokio::spawn(async move {
        loop {
            if let Err(error) = write_health(&diagnostics, &state, bind_addr).await {
                warn!(error = %error, "failed to write diagnostics health file");
            }
            tokio::time::sleep(std::time::Duration::from_secs(HEALTH_INTERVAL_SECONDS)).await;
        }
    });
}

pub(crate) async fn write_manifest(
    diagnostics: &DiagnosticsConfig,
    state: &AppState,
    bind_addr: SocketAddr,
) -> io::Result<()> {
    let summary = state.boot_summary(bind_addr);
    let manifest = json!({
        "schema": "comms-app.diagnostics.manifest.v1",
        "latest": true,
        "generatedAt": format_time(OffsetDateTime::now_utc()),
        "label": diagnostics.label,
        "runId": diagnostics.run_id,
        "process": {
            "pid": process::id(),
        },
        "clientUrl": summary.client_url,
        "runDirectory": diagnostics.run_dir.display().to_string(),
        "latestDirectory": diagnostics.latest_dir.display().to_string(),
        "files": {
            "runLog": diagnostics.run_log_path.display().to_string(),
            "latestLog": diagnostics.latest_log_path.display().to_string(),
            "runHealth": diagnostics.run_health_path.display().to_string(),
            "latestHealth": diagnostics.latest_health_path.display().to_string(),
            "runManifest": diagnostics.run_manifest_path.display().to_string(),
            "latestManifest": diagnostics.latest_manifest_path.display().to_string(),
        }
    });
    write_json_file(&diagnostics.run_manifest_path, &manifest).await?;
    write_json_file(&diagnostics.latest_manifest_path, &manifest).await
}

pub(crate) async fn write_health(
    diagnostics: &DiagnosticsConfig,
    state: &AppState,
    bind_addr: SocketAddr,
) -> io::Result<()> {
    let diagnostics_snapshot = diagnostics.clone();
    let state_snapshot = state.clone();
    let snapshot = tokio::task::spawn_blocking(move || {
        health_snapshot(&diagnostics_snapshot, &state_snapshot, bind_addr)
    })
    .await
    .map_err(io::Error::other)?;
    write_json_file(&diagnostics.run_health_path, &snapshot).await?;
    write_json_file(&diagnostics.latest_health_path, &snapshot).await
}

pub(crate) fn print_sheet(diagnostics: &DiagnosticsConfig) {
    println!("  Diagnostics: redacted local support logs (info level by default)");
    println!(
        "  Diagnostics retention: up to {MAX_DIAGNOSTIC_RUN_DIRECTORIES} runs; each log is capped at {} MiB",
        MAX_DIAGNOSTIC_LOG_BYTES / (1024 * 1024)
    );
    println!("  Diagnostics label: {}", diagnostics.label);
    println!("  Latest log: {}", diagnostics.latest_log_path.display());
    println!(
        "  Latest health: {}",
        diagnostics.latest_health_path.display()
    );
    println!(
        "  Latest manifest: {}",
        diagnostics.latest_manifest_path.display()
    );
    println!("  Run folder: {}", diagnostics.run_dir.display());
}

fn health_snapshot(
    diagnostics: &DiagnosticsConfig,
    state: &AppState,
    bind_addr: SocketAddr,
) -> Value {
    let cache = state.read_inner().receive_cache_context();
    let resume_entries = file_settings(state, &cache).resumes.len();
    let inner = state.read_inner();
    let now = OffsetDateTime::now_utc();
    let total_messages = inner.peer_messages.values().map(Vec::len).sum::<usize>();
    let urls = server_urls(bind_addr);
    let instance_id_prefix = inner.instance_id.chars().take(12).collect::<String>();
    let pairing_id_prefix = inner
        .settings
        .peer
        .pairing_id
        .chars()
        .take(12)
        .collect::<String>();
    let capsule = state.capsule.settings();
    json!({
        "schema": "comms-app.instance.health.v1",
        "ok": true,
        "latest": true,
        "generatedAt": format_time(now),
        "label": diagnostics.label,
        "runId": diagnostics.run_id,
        "process": {
            "pid": process::id(),
        },
        "runtime": {
            "app": "secure-comms-backend",
            "backend": "rust",
            "bindAddress": bind_addr.to_string(),
            "clientUrl": format!("{}/app", urls[0]),
        },
        "instance": {
            "idPrefix": instance_id_prefix,
            "bootedAt": format_time(inner.booted_at),
            "uptimeSeconds": (now - inner.booted_at).whole_seconds().max(0),
        },
        "peer": {
            "configured": !inner.settings.peer.pairing_id.is_empty(),
            "capsuleConfigured": !inner.settings.peer.capsule_addr.is_empty(),
            "pairingIdPrefix": pairing_id_prefix,
        },
        "capsule": {
            "endpointIdPrefix": capsule.endpoint_id.chars().take(16).collect::<String>(),
            "relayCount": capsule.relay_urls.len(),
            "directAddrCount": capsule.direct_addr_count,
            "relayOnly": capsule.relay_only,
        },
        "sessions": {
            "active": inner.sessions.len(),
        },
        "relay": {
            "messagePairings": inner.peer_messages.len(),
            "messages": total_messages,
            "historyLimit": HISTORY_LIMIT,
        },
        "storage": {
            "mode": inner.settings.storage.mode,
            "gpgRecipientConfigured": !inner.settings.storage.gpg_recipient.is_empty(),
        },
        "files": {
            "saveDirConfigured": state.file_dir.is_some(),
            "resumeEntries": resume_entries,
        },
    })
}

async fn write_json_file(path: &FsPath, value: &Value) -> io::Result<()> {
    let path = path.to_path_buf();
    let body = format!(
        "{}\n",
        serde_json::to_string_pretty(value).map_err(io::Error::other)?
    );
    tokio::task::spawn_blocking(move || secure_write_file(&path, body.as_bytes()))
        .await
        .map_err(io::Error::other)?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn embedded_backend_retry_reuses_process_subscriber() {
        init_tracing(None);
        init_tracing(None);
    }

    fn make_owned_run(runs_dir: &FsPath, name: &str) -> PathBuf {
        let run_dir = runs_dir.join(name);
        std::fs::create_dir_all(&run_dir).unwrap();
        std::fs::write(run_dir.join(RUN_MARKER_FILE), format!("{name}\n")).unwrap();
        std::fs::write(run_dir.join("backend.log"), b"diagnostic").unwrap();
        run_dir
    }

    #[test]
    fn bounded_log_file_writes_one_cap_marker_and_suppresses_the_rest() {
        let root = std::env::temp_dir().join(random_id("bounded-diagnostic-log-test"));
        std::fs::create_dir_all(&root).unwrap();
        let path = root.join("backend.log");
        let file = OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&path)
            .unwrap();
        let mut writer = BoundedLogFile::new(file, 256).unwrap();

        writer.write_all(&[b'a'; 160]).unwrap();
        writer.write_all(&[b'b'; 160]).unwrap();
        writer.write_all(b"suppressed").unwrap();
        writer.flush().unwrap();

        let contents = std::fs::read(&path).unwrap();
        assert!(contents.len() <= 256);
        assert_eq!(&contents[..160], &[b'a'; 160]);
        assert_eq!(&contents[160..], LOG_CAP_MARKER);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn retention_removes_only_old_marked_flat_run_directories() {
        let root = std::env::temp_dir().join(random_id("diagnostic-retention-test"));
        let runs_dir = root.join("runs");
        std::fs::create_dir_all(&runs_dir).unwrap();
        let oldest = make_owned_run(&runs_dir, "2026-01-01-run");
        let middle = make_owned_run(&runs_dir, "2026-01-02-run");
        let newest = make_owned_run(&runs_dir, "2026-01-03-run");
        let unowned = runs_dir.join("user-files");
        std::fs::create_dir_all(&unowned).unwrap();
        std::fs::write(unowned.join("keep.txt"), b"not owned by diagnostics").unwrap();

        prune_owned_run_directories(&runs_dir, 2).unwrap();

        assert!(!oldest.exists());
        assert!(middle.exists());
        assert!(newest.exists());
        assert!(unowned.join("keep.txt").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn retention_does_not_follow_run_directory_symlinks() {
        let root = std::env::temp_dir().join(random_id("diagnostic-symlink-test"));
        let runs_dir = root.join("runs");
        let external = root.join("external");
        std::fs::create_dir_all(&runs_dir).unwrap();
        std::fs::create_dir_all(&external).unwrap();
        std::fs::write(external.join("keep.txt"), b"external").unwrap();
        std::os::unix::fs::symlink(&external, runs_dir.join("2025-01-01-link")).unwrap();
        make_owned_run(&runs_dir, "2026-01-01-run");

        prune_owned_run_directories(&runs_dir, 0).unwrap();

        assert!(runs_dir.join("2025-01-01-link").is_symlink());
        assert!(external.join("keep.txt").exists());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn diagnostic_log_rejects_symlink_without_truncating_target() {
        let root = std::env::temp_dir().join(random_id("diagnostic-log-symlink-test"));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("keep.txt");
        let link = root.join("latest.log");
        std::fs::write(&target, b"keep me").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(secure_open_log(&link, false).is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"keep me");

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn diagnostic_writer_reports_a_poisoned_sink_lock() {
        let files = Arc::new(Mutex::new(Vec::new()));
        let poisoned = files.clone();
        assert!(
            std::thread::spawn(move || {
                let _guard = poisoned.lock().unwrap();
                panic!("poison diagnostic writer");
            })
            .join()
            .is_err()
        );

        let mut writer = TeeWriter { files };
        assert!(writer.write_all(b"diagnostic").is_err());
        assert!(writer.flush().is_err());
    }
}
