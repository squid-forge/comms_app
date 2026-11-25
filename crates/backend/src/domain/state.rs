use anyhow::{Context, Result};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    io,
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex as StdMutex, RwLock, RwLockReadGuard, RwLockWriteGuard,
        atomic::{AtomicI64, Ordering},
    },
};
use time::OffsetDateTime;
use tokio::sync::{Mutex as AsyncMutex, broadcast, watch};
use tracing::{error, warn};

use crate::applets;
use crate::applets::{
    crypto::PairingMaterial,
    file_transfer::{FileResumeEntry, ReceiveCacheContext, ReceiveCacheUsage},
};
use crate::domain::config::*;
use crate::domain::identity::IdentityKeypair;
use crate::domain::state_store::StateStore;
use crate::domain::storage::is_conversation_message;
use crate::server::runtime::*;
use crate::support::util::*;
use crate::transport::capsule::{self, CapsuleTransport};
use crate::transport::connection_policy::ConnectionPolicy;
use crate::transport::settings_protocol::apply_peer_settings_locked;
use zeroize::{Zeroize, Zeroizing};

#[path = "state_persisted.rs"]
mod persisted;
use persisted::PersistedAppState;
#[path = "state_ingress.rs"]
mod ingress;
#[path = "state_init.rs"]
mod init;
#[path = "state_sessions.rs"]
mod sessions;
use ingress::PeerIngressLimiter;
#[path = "state_files.rs"]
mod files;
pub(crate) use files::*;
#[path = "state_local_auth.rs"]
mod local_auth;
pub(crate) use local_auth::WsConnectionLease;
use local_auth::{BootstrapGrantStore, WsTicketStore, valid_bootstrap_runtime};
#[path = "state_media.rs"]
mod media;
#[path = "state_replay.rs"]
mod replay;
#[path = "state_types.rs"]
mod types;
pub(crate) use types::*;

const MAX_SEEN_PEER_ENVELOPES: usize = 32_768;
/// Minimum age of a tombstone before saturation may evict it. Keeps one
/// flooding relationship from failing every relationship's envelope
/// admissions closed while bounding how far replay protection can degrade
/// under that attack (see `state_replay`).
pub(crate) const REPLAY_EVUCTION_FLOOR_SECONDS: i64 = 2 * 60 * 60;
const MAX_ACTIVE_SESSIONS: usize = 128;
const MAX_BOOTSTRAP_GRANTS: usize = 8;
const MAX_PENDING_WS_TICKETS_PER_SESSION: usize = 4;
const MAX_WS_TICKET_ISSUES_PER_WINDOW: usize = 12;
const WS_TICKET_ISSUE_WINDOW_SECONDS: i64 = 60;
const MAX_CONCURRENT_WS_PER_SESSION: usize = 4;
const MAX_WS_TICKETS: usize = MAX_ACTIVE_SESSIONS * MAX_PENDING_WS_TICKETS_PER_SESSION;
const SESSION_REQUEST_REFRESH_INTERVAL_SECONDS: i64 = 60;
const SESSION_REFRESH_PERSIST_INTERVAL_SECONDS: i64 = 60;
pub(crate) const BOOTSTRAP_GRANT_TTL_SECONDS: i64 = 60;
pub(crate) const WS_TICKET_TTL_SECONDS: i64 = 15;
pub(crate) const MAX_OUTBOUND_FILE_TRANSFERS: usize = 128;
pub(crate) const OUTBOUND_FILE_TRANSFER_TTL_SECONDS: i64 = 60 * 60;
const PERSISTED_STATE_SCHEMA: u32 = 1;

/// Scope replay tombstones to the authenticated relationship. Envelope IDs
/// are random in conforming clients, but a compromised contact can choose
/// them; one relationship must not be able to poison another contact's replay
/// window by reusing the same public ID.
pub(crate) fn replay_tombstone_id(pairing_id: &str, envelope_id: &str) -> String {
    let mut input = Vec::with_capacity(pairing_id.len() + envelope_id.len() + 1);
    input.extend_from_slice(pairing_id.as_bytes());
    input.push(0);
    input.extend_from_slice(envelope_id.as_bytes());
    format!("replay_{}", URL_SAFE_NO_PAD.encode(Sha256::digest(input)))
}

#[derive(Clone)]
pub(crate) struct AppState {
    inner: Arc<RwLock<InnerState>>,
    pub(crate) events: broadcast::Sender<Arc<WsEvent>>,
    pub(crate) media_events: broadcast::Sender<Arc<WsEvent>>,
    pub(crate) session_ending: watch::Sender<SessionLifecycle>,
    pub(crate) public_dir: Arc<PathBuf>,
    public_assets: Arc<HashMap<PathBuf, Vec<u8>>>,
    pub(crate) file_dir: Option<Arc<PathBuf>>,
    pub(crate) history_export_dir: Option<Arc<PathBuf>>,
    pub(crate) checkpoint_lock: Arc<AsyncMutex<()>>,
    pub(crate) work_budget: super::work_budget::WorkBudget,
    _temporary_files: Option<Arc<tempfile::TempDir>>,
    pub(crate) capsule: CapsuleTransport,
    bootstrap_grants: Arc<StdMutex<BootstrapGrantStore>>,
    ws_tickets: Arc<StdMutex<WsTicketStore>>,
    peer_ingress_limiter: Arc<StdMutex<PeerIngressLimiter>>,
    pub(crate) inbound_file_lock: Arc<AsyncMutex<ReceiveCacheUsage>>,
    pub(crate) file_receive_consents: Arc<crate::transport::file_consent::FileReceiveConsents>,
    pub(crate) memory_receives: Arc<StdMutex<applets::file_transfer::MemoryReceives>>,
    pub(crate) outbound_file_lock: Arc<AsyncMutex<()>>,
    pub(crate) persistent_mutation_lock: Arc<AsyncMutex<()>>,
    pub(crate) media_control_lock: Arc<AsyncMutex<()>>,
    state_store: Option<Arc<StateStore>>,
    boot_credentials_path: Option<Arc<PathBuf>>,
    persist_lock: Arc<AsyncMutex<()>>,
    last_session_refresh_persisted_at_unix: Arc<AtomicI64>,
}

#[derive(Debug, Clone)]
pub(crate) struct BootstrapGrantIssuer {
    base_url: String,
    grants: Arc<StdMutex<BootstrapGrantStore>>,
    lifecycle: watch::Receiver<SessionLifecycle>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum SessionLifecycle {
    Running,
    Shutdown,
    EndedByUser,
}

impl BootstrapGrantIssuer {
    pub(crate) fn issue_url(&self, runtime: &str) -> Result<String, String> {
        if !valid_bootstrap_runtime(runtime) {
            return Err("unsupported bootstrap runtime".to_string());
        }
        let mut grants = self
            .grants
            .lock()
            .map_err(|_| "bootstrap grant store is unavailable".to_string())?;
        if *self.lifecycle.borrow() != SessionLifecycle::Running {
            return Err("the local session is ending".to_string());
        }
        let grant = grants.issue(runtime);
        Ok(format!(
            "{}/bootstrap#grant={grant}&runtime={runtime}",
            self.base_url
        ))
    }
}

impl AppState {
    pub(crate) async fn new(options: CliOptions) -> Result<Self> {
        let public_assets = Arc::new(build_public_asset_cache(
            &options.public_dir,
            options.public_asset_hashes.as_ref(),
        )?);
        let (events, _) = broadcast::channel(512);
        // A full media batch can exceed 1 MiB. Keep recent batches separate
        // from reliable state notifications so a slow tab cannot hold 512.
        let (media_events, _) = broadcast::channel(8);
        let requested_state_path = options
            .state_dir
            .as_ref()
            .map(|directory| directory.join(PERSISTED_STATE_FILE));
        let state_store = match requested_state_path {
            Some(path) => Some(Arc::new(
                StateStore::open(path, options.android_app_private_profile).await?,
            )),
            None => None,
        };
        let persisted = match state_store.as_deref() {
            Some(store) => store.load::<PersistedAppState>().await?,
            None => None,
        };
        let checkpoint = if options.restore_checkpoint {
            let directory = options
                .history_export_dir
                .as_deref()
                .context("checkpoint directory is not configured")?;
            Some(
                crate::domain::state_store::checkpoint::load(directory)
                    .await?
                    .context("no saved session was found")?,
            )
        } else {
            None
        };
        let temporary_files = options
            .temporary_file_root
            .as_ref()
            .map(|root| {
                tempfile::Builder::new()
                    .prefix("secure-comms-session-")
                    .tempdir_in(root)
                    .context("failed to create temporary session cache")
            })
            .transpose()?;

        if let Some(file_dir) = options.file_dir.as_ref() {
            secure_create_dir_all(file_dir)?;
            let removed = applets::file_transfer::clean_startup_residue(file_dir)?;
            if removed > 0 {
                warn!(
                    removed,
                    file_dir = %file_dir.display(),
                    "removed stale file-transfer startup residue"
                );
            }
            if persisted.is_none() {
                applets::file_transfer::clear_receive_cache(file_dir)?;
                applets::file_transfer::clear_outbound_cache(file_dir)?;
            }
        }

        let connection_policy = ConnectionPolicy::default();
        let capsule_secret = persisted
            .as_ref()
            .map(|state| capsule::decode_secret_key(&state.capsule_secret_key))
            .transpose()
            .context("failed to restore capsule identity")?;
        let capsule =
            CapsuleTransport::bind(connection_policy.capsule_relay_only, capsule_secret).await?;
        let mut inner = match persisted {
            Some(state) => InnerState::from_persisted(state)?,
            None => InnerState::new(options.storage.clone()),
        };
        if let Some(checkpoint) = checkpoint {
            checkpoint.restore_identity(&mut inner)?;
        }
        for spool in applets::file_transfer::list_outbound_spools(
            options.file_dir.as_deref(),
            &inner.receive_cache_context(),
        ) {
            restore_outbound_spool(&mut inner, spool);
        }
        let receive_cache_usage = applets::file_transfer::inspect_receive_cache_usage(
            options.file_dir.as_deref(),
            &inner.receive_cache_context(),
        )
        .await;

        let state = Self {
            inner: Arc::new(RwLock::new(inner)),
            events,
            media_events,
            session_ending: watch::Sender::new(SessionLifecycle::Running),
            checkpoint_lock: Arc::new(AsyncMutex::new(())),
            work_budget: Default::default(),
            public_dir: Arc::new(options.public_dir),
            public_assets,
            history_export_dir: options
                .history_export_dir
                .or_else(|| options.file_dir.clone())
                .map(Arc::new),
            file_dir: options
                .file_dir
                .or_else(|| temporary_files.as_ref().map(|dir| dir.path().to_path_buf()))
                .map(Arc::new),
            _temporary_files: temporary_files.map(Arc::new),
            capsule,
            bootstrap_grants: Arc::new(StdMutex::new(BootstrapGrantStore::new())),
            ws_tickets: Arc::new(StdMutex::new(WsTicketStore::new())),
            peer_ingress_limiter: Arc::new(StdMutex::new(PeerIngressLimiter::new())),
            inbound_file_lock: Arc::new(AsyncMutex::new(receive_cache_usage)),
            file_receive_consents: Arc::default(),
            memory_receives: Arc::default(),
            outbound_file_lock: Arc::new(AsyncMutex::new(())),
            persistent_mutation_lock: Arc::new(AsyncMutex::new(())),
            media_control_lock: Arc::new(AsyncMutex::new(())),
            state_store,
            boot_credentials_path: options
                .state_dir
                .filter(|_| !options.native_bootstrap)
                .map(|directory| Arc::new(directory.join("boot-credentials.json"))),
            persist_lock: Arc::new(AsyncMutex::new(())),
            last_session_refresh_persisted_at_unix: Arc::new(AtomicI64::new(
                OffsetDateTime::now_utc().unix_timestamp(),
            )),
        };
        state.persist().await?;
        Ok(state)
    }

    pub(crate) fn read_inner(&self) -> RwLockReadGuard<'_, InnerState> {
        read_state_lock(&self.inner)
    }

    pub(crate) fn write_inner(&self) -> RwLockWriteGuard<'_, InnerState> {
        write_state_lock(&self.inner)
    }

    pub(crate) async fn read_public_asset(&self, path: &Path) -> io::Result<Vec<u8>> {
        if let Some(bytes) = self.public_assets.get(path) {
            return Ok(bytes.clone());
        }
        let canonical = tokio::fs::canonicalize(path).await?;
        self.public_assets.get(&canonical).cloned().ok_or_else(|| {
            io::Error::new(
                io::ErrorKind::PermissionDenied,
                "public asset was not present in the verified startup cache",
            )
        })
    }

    pub(crate) fn boot_summary(&self, bind_addr: SocketAddr) -> BootSummary {
        let inner = self.read_inner();
        let urls = server_urls(bind_addr);
        let base_url = urls[0].clone();
        let client_url = format!("{base_url}/app");
        let settings = self.settings_snapshot(&inner);

        BootSummary {
            base_url: base_url.clone(),
            urls,
            bootstrap_url: None,
            client_url,
            instance_id: inner.instance_id.clone(),
            identity: inner.identity_keypair.public_identity(),
            capsule: self.capsule.settings(),
            storage: settings.storage.clone(),
            client: ClientBootSummary {
                display_name: inner.client_identity.display_name.clone(),
                invite_key: inner.client_invite_key.clone(),
            },
            file_dir: self
                .file_dir
                .as_ref()
                .map(|path| path.display().to_string()),
        }
    }

    pub(crate) fn broadcast(&self, event: WsEvent) {
        let channel = if event
            .message
            .as_ref()
            .is_some_and(|message| super::storage::is_media_packet_payload(&message.payload))
        {
            &self.media_events
        } else {
            &self.events
        };
        let _ = channel.send(Arc::new(event));
    }

    pub(crate) fn settings_snapshot(&self, inner: &InnerState) -> Settings {
        inner.settings.clone()
    }

    pub(crate) fn issue_bootstrap_url(
        &self,
        base_url: &str,
        runtime: &str,
    ) -> Result<String, String> {
        self.bootstrap_issuer(base_url.to_string())
            .issue_url(runtime)
    }

    pub(crate) fn bootstrap_issuer(&self, base_url: String) -> BootstrapGrantIssuer {
        BootstrapGrantIssuer {
            base_url,
            grants: self.bootstrap_grants.clone(),
            lifecycle: self.session_ending.subscribe(),
        }
    }

    pub(crate) fn session_is_ending(&self) -> bool {
        *self.session_ending.borrow() != SessionLifecycle::Running
    }

    pub(crate) fn stop_session(&self, reason: SessionLifecycle) -> bool {
        self.session_ending.send_if_modified(|current| {
            if *current != SessionLifecycle::Running {
                return false;
            }
            *current = reason;
            true
        })
    }

    pub(crate) fn consume_bootstrap_grant(&self, grant: &str, runtime: &str) -> bool {
        if !valid_bootstrap_runtime(runtime) {
            return false;
        }
        self.bootstrap_grants
            .lock()
            .map(|mut grants| grants.consume(grant, runtime))
            .unwrap_or(false)
    }

    pub(crate) fn issue_ws_ticket(&self, session: &SessionRecord) -> Result<String, String> {
        self.ws_tickets
            .lock()
            .map_err(|_| "WebSocket ticket store is unavailable".to_string())?
            .issue(session)
            .ok_or_else(|| "WebSocket ticket issuance rate limit exceeded".to_string())
    }

    pub(crate) fn consume_ws_ticket(&self, ticket: &str, session: &SessionRecord) -> bool {
        self.ws_tickets
            .lock()
            .map(|mut tickets| tickets.consume(ticket, session))
            .unwrap_or(false)
    }

    pub(crate) fn acquire_ws_connection(
        &self,
        session: &SessionRecord,
    ) -> Option<WsConnectionLease> {
        let mut tickets = self.ws_tickets.lock().ok()?;
        if !tickets.acquire_connection(session) {
            return None;
        }
        Some(WsConnectionLease {
            tickets: self.ws_tickets.clone(),
            session_id: session.session_id.clone(),
            auth_epoch: session.auth_epoch,
        })
    }

    pub(crate) fn allow_peer_ingress_request(&self, relationship_id: &str) -> bool {
        self.peer_ingress_limiter
            .lock()
            .map(|mut limiter| limiter.try_acquire_request(relationship_id))
            .unwrap_or(false)
    }

    pub(crate) fn allow_peer_ingress_bytes(&self, relationship_id: &str, bytes: usize) -> bool {
        self.peer_ingress_limiter
            .lock()
            .map(|mut limiter| limiter.try_acquire_bytes(relationship_id, bytes))
            .unwrap_or(false)
    }

    pub(crate) async fn retire_bootstrap_credentials(&self) -> Result<()> {
        let Some(path) = self
            .boot_credentials_path
            .as_ref()
            .map(|path| path.as_ref().clone())
        else {
            return Ok(());
        };
        match tokio::fs::remove_file(&path).await {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error).context("failed to delete retired boot credentials"),
        }
    }

    pub(crate) async fn persist(&self) -> Result<()> {
        if self.is_temporary_profile() {
            return Ok(());
        }
        let snapshot = self.read_inner().clone();
        self.persist_snapshot(&snapshot).await
    }

    pub(crate) fn is_temporary_profile(&self) -> bool {
        self.state_store.is_none()
    }

    pub(crate) fn checkpoint_directory(&self) -> Option<&Path> {
        self._temporary_files.as_ref()?;
        self.history_export_dir.as_deref().map(PathBuf::as_path)
    }

    pub(crate) fn allows_selected_receive_destination(&self) -> bool {
        self.is_temporary_profile() && self._temporary_files.is_some()
    }

    pub(crate) async fn persist_snapshot(&self, inner: &InnerState) -> Result<()> {
        let Some(store) = self.state_store.as_deref() else {
            return Ok(());
        };
        let _guard = self.persist_lock.lock().await;
        let state = PersistedAppState::from_inner(inner, self.capsule.secret_key_base64());
        store.save(&state).await
    }

    /// Authenticate a browser request without taking the global state write
    /// lock on the common path. The idle deadline is refreshed at most once a
    /// minute; WebSocket sessions also retain their independent durable tick.
    pub(crate) fn authenticate_session(
        &self,
        token: &str,
        request_proof: Option<&str>,
    ) -> Option<SessionRecord> {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        let session = self.read_inner().current_session_for_token_and_proof(
            token,
            request_proof,
            now_unix,
        )?;
        if !session_request_refresh_due(&session, now_unix) {
            return Some(session);
        }
        self.write_inner()
            .session_for_token_and_proof_at(token, request_proof, now_unix)
    }

    /// Refresh a WebSocket-owned session and periodically make the idle bump
    /// durable. The global throttle avoids one state rewrite per socket tick.
    pub(crate) async fn refresh_ws_session(&self, session_id: &str, auth_epoch: u64) -> bool {
        let _mutation = self.persistent_mutation_lock.lock().await;
        if !self
            .write_inner()
            .refresh_session_by_id(session_id, auth_epoch)
        {
            return false;
        }
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        let last_persisted = self
            .last_session_refresh_persisted_at_unix
            .load(Ordering::Relaxed);
        if now_unix.saturating_sub(last_persisted) < SESSION_REFRESH_PERSIST_INTERVAL_SECONDS {
            return true;
        }
        if self
            .last_session_refresh_persisted_at_unix
            .compare_exchange(
                last_persisted,
                now_unix,
                Ordering::AcqRel,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return true;
        }
        if let Err(error) = self.persist().await {
            let _ = self
                .last_session_refresh_persisted_at_unix
                .compare_exchange(
                    now_unix,
                    last_persisted,
                    Ordering::AcqRel,
                    Ordering::Relaxed,
                );
            warn!(error = %error, "failed to persist refreshed WebSocket session");
        }
        true
    }
}

fn build_public_asset_cache(
    public_dir: &Path,
    expected_hashes: Option<&HashMap<String, [u8; 32]>>,
) -> Result<HashMap<PathBuf, Vec<u8>>> {
    fn visit(
        directory: &Path,
        canonical_root: &Path,
        assets: &mut HashMap<PathBuf, Vec<u8>>,
    ) -> Result<()> {
        for entry in std::fs::read_dir(directory).with_context(|| {
            format!("failed to inspect public assets in {}", directory.display())
        })? {
            let entry = entry.context("failed to inspect a public asset entry")?;
            let path = entry.path();
            let metadata = std::fs::symlink_metadata(&path)
                .with_context(|| format!("failed to inspect public asset {}", path.display()))?;
            if metadata.file_type().is_symlink() {
                anyhow::bail!(
                    "public asset must not be a symbolic link: {}",
                    path.display()
                );
            }
            if metadata.is_dir() {
                visit(&path, canonical_root, assets)?;
                continue;
            }
            if !metadata.is_file() {
                anyhow::bail!("public asset is not a regular file: {}", path.display());
            }
            let canonical = std::fs::canonicalize(&path)
                .with_context(|| format!("failed to resolve public asset {}", path.display()))?;
            if !canonical.starts_with(canonical_root) {
                anyhow::bail!("public asset resolves outside its root: {}", path.display());
            }
            let bytes = std::fs::read(&canonical)
                .with_context(|| format!("failed to read public asset {}", path.display()))?;
            assets.insert(canonical, bytes);
        }
        Ok(())
    }

    let canonical_root = std::fs::canonicalize(public_dir).with_context(|| {
        format!(
            "failed to resolve public asset directory {}",
            public_dir.display()
        )
    })?;
    let mut assets = HashMap::new();
    if let Some(expected_hashes) = expected_hashes {
        for (relative, expected) in expected_hashes {
            let relative_path = Path::new(relative);
            if relative_path.as_os_str().is_empty()
                || !relative_path
                    .components()
                    .all(|component| matches!(component, std::path::Component::Normal(_)))
            {
                anyhow::bail!("embedded public asset path is unsafe: {relative}");
            }
            let path = canonical_root.join(relative_path);
            let metadata = std::fs::symlink_metadata(&path)
                .with_context(|| format!("failed to inspect public asset {}", path.display()))?;
            if metadata.file_type().is_symlink() || !metadata.is_file() {
                anyhow::bail!(
                    "embedded public asset is not a regular file: {}",
                    path.display()
                );
            }
            let canonical = std::fs::canonicalize(&path)
                .with_context(|| format!("failed to resolve public asset {}", path.display()))?;
            if !canonical.starts_with(&canonical_root) {
                anyhow::bail!(
                    "embedded public asset resolves outside its root: {}",
                    path.display()
                );
            }
            let bytes = std::fs::read(&canonical)?;
            let actual: [u8; 32] = Sha256::digest(&bytes).into();
            if !bool::from(subtle::ConstantTimeEq::ct_eq(
                expected.as_slice(),
                actual.as_slice(),
            )) {
                anyhow::bail!(
                    "embedded public asset failed its integrity check: {}",
                    path.display()
                );
            }
            assets.insert(canonical, bytes);
        }
    } else {
        visit(&canonical_root, &canonical_root, &mut assets)?;
    }
    Ok(assets)
}

fn read_state_lock<T>(lock: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    match lock.read() {
        Ok(guard) => guard,
        Err(poisoned) => {
            error!("recovering poisoned application state lock");
            lock.clear_poison();
            poisoned.into_inner()
        }
    }
}

fn write_state_lock<T>(lock: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    match lock.write() {
        Ok(guard) => guard,
        Err(poisoned) => {
            error!("recovering poisoned application state lock");
            lock.clear_poison();
            poisoned.into_inner()
        }
    }
}

#[derive(Debug, Clone)]
pub(crate) struct InnerState {
    pub(crate) instance_id: String,
    pub(crate) booted_at: OffsetDateTime,
    pub(crate) client_invite_key: String,
    pub(crate) client_identity: ClientIdentity,
    pub(crate) identity_keypair: IdentityKeypair,
    pub(crate) ephemeral_storage_key: Zeroizing<[u8; 32]>,
    pub(crate) receive_cache_generation: String,
    pub(crate) settings: Settings,
    pub(crate) pairing: Option<PairingMaterial>,
    /// Every retained relationship remains admissible while `pairing` is the
    /// conversation currently selected by the local UI.
    pub(crate) relationships: HashMap<String, PeerSettings>,
    pub(crate) pairings: HashMap<String, PairingMaterial>,
    pub(crate) sessions: HashMap<String, SessionRecord>,
    pub(crate) allowed_pairing_ids: HashSet<String>,
    pub(crate) seen_peer_envelope_ids: HashSet<String>,
    pub(crate) seen_peer_envelope_order: VecDeque<String>,
    pub(crate) seen_peer_envelope_recorded_at_unix: VecDeque<i64>,
    pub(crate) seen_file_envelope_transfers: HashMap<String, FileResumeEntry>,
    pub(crate) peer_messages: HashMap<String, Vec<PeerMessageEntry>>,
    pub(crate) history_trimmed: HashSet<String>,
    pub(crate) outbound_file_transfers: HashMap<String, OutboundFileTransfer>,
    pub(crate) active_media_session: Option<ActiveMediaSession>,
    session_hash_key: Zeroizing<[u8; 32]>,
    pub(crate) auth_epoch: u64,
}

impl InnerState {
    pub(crate) fn rotate_receive_cache_scope(&mut self) {
        self.ephemeral_storage_key.zeroize();
        self.ephemeral_storage_key = Zeroizing::new(random_key_32());
        self.receive_cache_generation = token("cache", 18);
    }

    /// Remove content owned by the active conversation while retaining the
    /// authenticated peer relationship and local browser sessions.
    ///
    /// Replay envelope IDs deliberately survive the wipe so a captured old
    /// message cannot repopulate cleared history. File-resume metadata can be
    /// discarded because the opaque envelope IDs still deduplicate replays.
    pub(crate) fn clear_conversation_data(&mut self, pairing_id: &str) -> bool {
        if pairing_id.is_empty() || self.settings.peer.pairing_id != pairing_id {
            return false;
        }
        self.peer_messages.remove(pairing_id);
        self.history_trimmed.remove(pairing_id);
        self.outbound_file_transfers
            .retain(|_, transfer| transfer.pairing_id != pairing_id);
        self.active_media_session = None;
        self.seen_file_envelope_transfers.clear();
        self.rotate_receive_cache_scope();
        true
    }

    pub(crate) fn receive_cache_context(&self) -> ReceiveCacheContext {
        ReceiveCacheContext {
            key: self.ephemeral_storage_key.clone(),
            pairing_id: self.settings.peer.pairing_id.clone(),
            generation: self.receive_cache_generation.clone(),
        }
    }
}

fn evict_oldest_session(sessions: &mut HashMap<String, SessionRecord>) -> bool {
    let Some(oldest) = sessions
        .iter()
        .min_by_key(|(_, session)| (session.last_seen_at_unix, session.issued_at_unix))
        .map(|(token_hash, _)| token_hash.clone())
    else {
        return false;
    };
    sessions.remove(&oldest);
    true
}

fn session_request_refresh_due(session: &SessionRecord, now_unix: i64) -> bool {
    now_unix.saturating_sub(session.last_seen_at_unix) >= SESSION_REQUEST_REFRESH_INTERVAL_SECONDS
}

fn decode_key_32(value: &str, label: &str) -> Result<Zeroizing<[u8; 32]>> {
    let bytes = Zeroizing::new(
        URL_SAFE_NO_PAD
            .decode(value.as_bytes())
            .with_context(|| format!("persistent {label} is not valid base64url"))?,
    );
    let key = bytes
        .as_slice()
        .try_into()
        .map_err(|_| anyhow::anyhow!("persistent {label} must be 32 bytes"))?;
    Ok(Zeroizing::new(key))
}

fn valid_cache_generation(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 96
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn keyed_token_hash(key: &[u8; 32], domain: &str, value: &str) -> String {
    let mut digest = Sha256::new();
    digest.update(b"secure-comms-local-token-v1\0");
    digest.update((domain.len() as u64).to_be_bytes());
    digest.update(domain.as_bytes());
    digest.update(key);
    digest.update((value.len() as u64).to_be_bytes());
    digest.update(value.as_bytes());
    digest.update(key);
    URL_SAFE_NO_PAD.encode(digest.finalize())
}

#[cfg(test)]
#[path = "state_session_tests.rs"]
mod state_session_tests;

#[cfg(test)]
#[path = "state_compatibility_tests.rs"]
mod compatibility_tests;

#[cfg(test)]
#[path = "state_persistence_tests.rs"]
mod persistence_tests;

#[cfg(test)]
#[path = "state_asset_tests.rs"]
mod asset_tests;
