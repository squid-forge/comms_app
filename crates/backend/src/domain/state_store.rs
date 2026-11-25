//! Authenticated persistence backed by a native operating-system credential store.

use aes_gcm::{
    Aes256Gcm,
    aead::{Aead, KeyInit, Payload},
};
use anyhow::{Context, Result, bail};
use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use keyring_core::{Entry, Error as KeyringError};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    io,
    path::{Path, PathBuf},
    sync::OnceLock,
    time::Duration,
};
use tracing::warn;
use zeroize::{Zeroize, Zeroizing};

use crate::support::util::{random_nonce, secure_write_file_atomic};

pub(crate) mod checkpoint;
mod migration;
mod ownership;

use migration::LegacyMigrationControl;
use ownership::{ProfileOwnership, acquire_profile_ownership, resolve_state_path};

const ENCRYPTED_STATE_SCHEMA: u32 = 1;
const ENCRYPTED_STATE_ALGORITHM: &str = "A256GCM";
const ENCRYPTED_STATE_AAD_DOMAIN: &[u8] = b"secure-comms.app-state.v1";
const MAX_STATE_FILE_BYTES: u64 = 16 * 1024 * 1024;
// Base64 expands ciphertext by at least 4/3, before the envelope fields.
const MAX_STATE_PLAINTEXT_BYTES: usize = (MAX_STATE_FILE_BYTES as usize / 4) * 3;
const STATE_KEY_ENV: &str = "COMMS_APP_STATE_KEY";
const STATE_KEY_SERVICE: &str = "app.securecomms.client";
const STATE_ACCOUNT_SUFFIX: &str = "account";
const STATE_KEY_ATTEMPTS: usize = 4;
const STATE_KEY_RETRY_DELAY: Duration = Duration::from_millis(200);
const STATE_KEY_RETRY_MAX_DELAY: Duration = Duration::from_millis(800);

struct StateJson {
    bytes: Zeroizing<Vec<u8>>,
    limit: usize,
}

impl io::Write for StateJson {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        if bytes.len() > self.limit.saturating_sub(self.bytes.len()) {
            return Err(io::Error::other("persistent state exceeds its size limit"));
        }
        let len = self.bytes.len();
        let required = len + bytes.len();
        if required > self.bytes.capacity() {
            let capacity = self
                .bytes
                .capacity()
                .saturating_mul(2)
                .max(required)
                .min(self.limit);
            self.bytes
                .try_reserve_exact(capacity - len)
                .map_err(io::Error::other)?;
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

static NATIVE_STORE: OnceLock<std::result::Result<(), String>> = OnceLock::new();

pub(crate) struct StateStore {
    path: PathBuf,
    account: String,
    key: [u8; 32],
    migration: LegacyMigrationControl,
    _profile_ownership: Option<ProfileOwnership>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct EncryptedStateFile {
    schema: u32,
    algorithm: String,
    nonce: String,
    ciphertext: String,
}

impl StateStore {
    pub(crate) async fn open(path: PathBuf, android_app_private_profile: bool) -> Result<Self> {
        // Preserve the established credential-store account derivation for
        // existing profiles. The separately resolved path makes aliases share
        // one filesystem lock without silently moving their stored key.
        let path_account = state_key_account(&path);
        let path = resolve_state_path(&path)?;
        // The account sidecar keeps the credential-store key identity stable
        // when the whole profile directory moves; without it the keyring
        // account would silently follow the absolute path and a relocated
        // repository would mint a fresh key that cannot decrypt the profile.
        let account = resolve_state_account(&path, &path_account)?;
        let profile_ownership = acquire_profile_ownership(&path, android_app_private_profile)?;
        let account_for_key = account.clone();
        let key_result = tokio::task::spawn_blocking(move || {
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                load_or_create_state_key(&account_for_key)
            }))
            .map_err(|payload| {
                anyhow::anyhow!(
                    "native credential-store task panicked: {}",
                    credential_store_panic_message(&payload)
                )
            })
            .and_then(|inner| inner)
        })
        .await
        .context("native credential-store task stopped")?;
        let mut store =
            Self::from_key_result(path, account, android_app_private_profile, key_result)?;
        store._profile_ownership = Some(profile_ownership);
        store.persist_state_account();
        Ok(store)
    }

    fn from_key_result(
        path: PathBuf,
        account: String,
        android_app_private_profile: bool,
        key_result: Result<StateKey>,
    ) -> Result<Self> {
        let state_key = key_result.context(
            "native credential store is unavailable; persistent state cannot be secured",
        )?;
        let migration = LegacyMigrationControl::new(
            account.clone(),
            state_key.native_store,
            android_app_private_profile,
        );
        Ok(Self {
            path,
            account,
            key: state_key.bytes,
            migration,
            _profile_ownership: None,
        })
    }

    pub(crate) async fn load<T>(&self) -> Result<Option<T>>
    where
        T: DeserializeOwned + Serialize,
    {
        // Refuse anything but a plain regular file: a symlinked or special
        // state path could redirect the encrypted read or hang startup. The
        // write path replaces the file by atomic rename, so legitimate state
        // is always a regular file.
        let attributes = match tokio::fs::symlink_metadata(&self.path).await {
            Ok(attributes) => attributes,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                // Older Windows writers moved state to this backup before
                // replacement. An interrupted write is not a new profile.
                let file_name = self
                    .path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .unwrap_or("secure-state");
                let backup = self.path.with_file_name(format!(".{file_name}.backup"));
                match tokio::fs::symlink_metadata(&backup).await {
                    Ok(_) => bail!(
                        "persistent state replacement was interrupted; restore the existing backup with its matching credential-store key before restarting"
                    ),
                    Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
                    Err(error) => {
                        return Err(error).context("failed to inspect interrupted state backup");
                    }
                }
            }
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to inspect state {}", self.path.display()));
            }
        };
        if !attributes.file_type().is_file() {
            bail!(
                "persistent state {} is not a regular file",
                self.path.display()
            );
        }
        if attributes.len() > MAX_STATE_FILE_BYTES {
            bail!(
                "persistent state exceeds the {} byte limit",
                MAX_STATE_FILE_BYTES
            );
        }
        let bytes = tokio::fs::read(&self.path)
            .await
            .with_context(|| format!("failed to read state {}", self.path.display()))?;
        match serde_json::from_slice::<EncryptedStateFile>(&bytes) {
            Ok(envelope) => {
                let value = self.decrypt(envelope)?;
                // The state itself decrypted and authenticated; a failed
                // completion marker must not fail the whole load. It only
                // authorizes legacy plaintext-backup cleanup, which retries
                // on the next start.
                if let Err(error) = self.migration.record_encrypted().await {
                    warn!(
                        error = %error,
                        "state migration completion marker could not be recorded"
                    );
                }
                Ok(Some(value))
            }
            Err(_envelope_error) if is_legacy_plaintext_state(&bytes) => {
                let value = serde_json::from_slice(&bytes)
                    .context("failed to parse legacy persistent state")?;
                self.migration.authorize_legacy(&bytes).await?;
                self.save(&value)
                    .await
                    .context("failed to encrypt migrated legacy persistent state")?;
                Ok(Some(value))
            }
            Err(error) => {
                Err(error).context("persistent state is not a supported encrypted envelope")
            }
        }
    }

    pub(crate) async fn save<T>(&self, value: &T) -> Result<()>
    where
        T: Serialize,
    {
        self.write_authenticated(value).await?;
        // The migration marker is independent of an already committed write.
        if let Err(error) = self.migration.record_encrypted().await {
            warn!(
                error = %error,
                "state migration completion marker could not be recorded after a successful state write"
            );
        }
        Ok(())
    }

    async fn write_authenticated<T: Serialize>(&self, value: &T) -> Result<()> {
        let body = self.authenticated_body(value)?;
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || secure_write_file_atomic(&path, body.as_bytes()))
            .await
            .context("encrypted state writer stopped")?
            .with_context(|| format!("failed to persist encrypted state {}", self.path.display()))
    }

    fn authenticated_body<T: Serialize>(&self, value: &T) -> Result<String> {
        let mut plaintext = StateJson {
            bytes: Zeroizing::new(Vec::new()),
            limit: MAX_STATE_PLAINTEXT_BYTES,
        };
        serde_json::to_writer(&mut plaintext, value)
            .context("failed to serialize persistent app state")?;
        let envelope = self.encrypt(&plaintext.bytes)?;
        drop(plaintext);
        let body = format!(
            "{}\n",
            serde_json::to_string_pretty(&envelope)
                .context("failed to serialize encrypted state envelope")?
        );
        if body.len() as u64 > MAX_STATE_FILE_BYTES {
            bail!("encrypted persistent state exceeds the size limit");
        }
        Ok(body)
    }

    fn encrypt(&self, plaintext: &[u8]) -> Result<EncryptedStateFile> {
        let nonce = random_nonce();
        let cipher =
            Aes256Gcm::new_from_slice(&self.key).context("persistent state key is invalid")?;
        let aad = state_aad(&self.account);
        let ciphertext = cipher
            .encrypt(
                (&nonce).into(),
                Payload {
                    msg: plaintext,
                    aad: &aad,
                },
            )
            .map_err(|_| anyhow::anyhow!("failed to encrypt persistent app state"))?;
        Ok(EncryptedStateFile {
            schema: ENCRYPTED_STATE_SCHEMA,
            algorithm: ENCRYPTED_STATE_ALGORITHM.to_string(),
            nonce: URL_SAFE_NO_PAD.encode(nonce),
            ciphertext: URL_SAFE_NO_PAD.encode(ciphertext),
        })
    }

    fn decrypt<T>(&self, envelope: EncryptedStateFile) -> Result<T>
    where
        T: DeserializeOwned,
    {
        if envelope.schema != ENCRYPTED_STATE_SCHEMA
            || envelope.algorithm != ENCRYPTED_STATE_ALGORITHM
        {
            bail!("persistent state uses an unsupported encryption format");
        }
        let nonce = URL_SAFE_NO_PAD
            .decode(envelope.nonce)
            .context("persistent state nonce is not valid base64url")?;
        let nonce: [u8; 12] = nonce
            .try_into()
            .map_err(|_| anyhow::anyhow!("persistent state nonce must be 12 bytes"))?;
        let ciphertext = URL_SAFE_NO_PAD
            .decode(envelope.ciphertext)
            .context("persistent state ciphertext is not valid base64url")?;
        let cipher =
            Aes256Gcm::new_from_slice(&self.key).context("persistent state key is invalid")?;
        let aad = state_aad(&self.account);
        let plaintext = Zeroizing::new(
            cipher
                .decrypt(
                    (&nonce).into(),
                    Payload {
                        msg: &ciphertext,
                        aad: &aad,
                    },
                )
                .map_err(|_| {
                    anyhow::anyhow!(
                        "persistent state authentication failed; the encrypted profile does not match this credential-store key or is damaged; restore the original profile/key or select a separate profile; if this profile directory was moved or renamed, returning it to its previous location re-links the stored key (automatic reset is refused)"
                    )
                })?,
        );
        serde_json::from_slice(&plaintext).context("decrypted persistent state is invalid")
    }

    #[cfg(test)]
    fn with_key(path: PathBuf, key: [u8; 32]) -> Self {
        let account = state_key_account(&path);
        Self {
            migration: LegacyMigrationControl::new(account.clone(), false, false),
            account,
            path,
            key,
            _profile_ownership: None,
        }
    }

    /// Record the resolved account beside the state file so a later relocation
    /// of the profile directory keeps its credential-store key identity.
    fn persist_state_account(&self) {
        if let Err(error) = persist_state_account_sidecar(&self.path, &self.account) {
            warn!(
                error = %error,
                "state account could not be recorded; moving this profile directory will require its original credential-store key"
            );
        }
    }
}

impl Drop for StateStore {
    fn drop(&mut self) {
        self.key.zeroize();
    }
}

struct StateKey {
    bytes: [u8; 32],
    native_store: bool,
}

fn load_or_create_state_key(account: &str) -> Result<StateKey> {
    if let Some(key) = state_key_from_environment()? {
        return Ok(StateKey {
            bytes: key,
            native_store: false,
        });
    }
    // The secret service can drop its D-Bus connection while a reply is
    // pending (activation races, keyring restarts, two peers booting at
    // once). Those failures are transient: retry with backoff, rebuilding
    // the store each time because a disconnected zbus connection never
    // recovers on its own.
    retry_transient_credential_failure(STATE_KEY_ATTEMPTS, STATE_KEY_RETRY_DELAY, |rebuild| {
        load_or_create_state_key_once(account, rebuild)
    })
}

fn retry_transient_credential_failure<T>(
    attempts: usize,
    base_delay: Duration,
    mut operation: impl FnMut(bool) -> Result<T>,
) -> Result<T> {
    let mut attempt = 1;
    loop {
        match operation(attempt > 1) {
            Ok(value) => return Ok(value),
            Err(error)
                if attempt < attempts && is_transient_credential_failure(&format!("{error:#}")) =>
            {
                let delay = base_delay
                    .saturating_mul(1_u32 << (attempt - 1))
                    .min(STATE_KEY_RETRY_MAX_DELAY);
                warn!(
                    attempt,
                    attempts,
                    delay_ms = delay.as_millis() as u64,
                    error = %error,
                    "transient native credential-store failure; retrying"
                );
                std::thread::sleep(delay);
                attempt += 1;
            }
            Err(error) => return Err(error),
        }
    }
}

fn load_or_create_state_key_once(account: &str, rebuild_store: bool) -> Result<StateKey> {
    native_state_key_once(account, rebuild_store, true)
}

fn native_state_key_once(account: &str, rebuild_store: bool, create: bool) -> Result<StateKey> {
    initialize_native_store(rebuild_store).map_err(anyhow::Error::msg)?;
    let entry = Entry::new(STATE_KEY_SERVICE, account)
        .context("failed to address native state-key entry")?;
    match entry.get_secret() {
        Ok(secret) => decode_stored_state_key(secret).map(|bytes| StateKey {
            bytes,
            native_store: true,
        }),
        Err(KeyringError::NoEntry) if create => {
            let key = crate::support::util::random_key_32();
            let encoded = Zeroizing::new(URL_SAFE_NO_PAD.encode(key));
            entry
                .set_secret(encoded.as_bytes())
                .context("failed to store state key in native credential store")?;
            Ok(StateKey {
                bytes: key,
                native_store: true,
            })
        }
        Err(error) => Err(error).context("failed to read state key from native credential store"),
    }
}

/// Transient secret-service failures worth retrying. The D-Bus error names
/// surface through the keyring error display (for example
/// `org.freedesktop.DBus.Error.NoReply: Remote peer disconnected`).
fn is_transient_credential_failure(message: &str) -> bool {
    let lowered = message.to_ascii_lowercase();
    [
        "noreply",
        "no reply",
        "disconnected",
        "timed out",
        "timeout",
    ]
    .iter()
    .any(|marker| lowered.contains(marker))
}

fn state_key_from_environment() -> Result<Option<[u8; 32]>> {
    let Some(value) = std::env::var_os(STATE_KEY_ENV) else {
        return Ok(None);
    };
    let value = Zeroizing::new(
        value
            .into_string()
            .map_err(|_| anyhow::anyhow!("{STATE_KEY_ENV} must be UTF-8 base64url"))?,
    );
    let bytes = URL_SAFE_NO_PAD
        .decode(value.trim())
        .with_context(|| format!("{STATE_KEY_ENV} must be unpadded base64url"))?;
    decode_state_key(bytes).map(Some)
}

fn decode_state_key(mut bytes: Vec<u8>) -> Result<[u8; 32]> {
    let result = <[u8; 32]>::try_from(bytes.as_slice())
        .map_err(|_| anyhow::anyhow!("persistent state key must contain exactly 32 bytes"));
    bytes.zeroize();
    result
}

fn decode_stored_state_key(mut bytes: Vec<u8>) -> Result<[u8; 32]> {
    if bytes.len() == 32 {
        return decode_state_key(bytes);
    }
    let result = (|| {
        let encoded = std::str::from_utf8(&bytes)
            .context("native credential-store state key is not UTF-8 base64url")?;
        let decoded = URL_SAFE_NO_PAD
            .decode(encoded)
            .context("native credential-store state key is not valid base64url")?;
        decode_state_key(decoded)
    })();
    bytes.zeroize();
    result
}

fn initialize_native_store(rebuild: bool) -> std::result::Result<(), String> {
    if !rebuild && let Some(result) = NATIVE_STORE.get() {
        return result.clone();
    }
    let attempt = initialize_native_store_once();
    match &attempt {
        // A transient failure must not latch into the cache: the next call
        // rebuilds the store and reconnects. Definitive outcomes are cached.
        Err(error) if is_transient_credential_failure(error) => {}
        result => {
            let _ = NATIVE_STORE.set(result.clone());
        }
    }
    attempt
}

fn initialize_native_store_once() -> std::result::Result<(), String> {
    #[cfg(target_os = "android")]
    let store = android_native_keyring_store::Store::new();
    #[cfg(target_os = "linux")]
    let store = zbus_secret_service_keyring_store::Store::new();
    #[cfg(target_os = "macos")]
    let store = apple_native_keyring_store::keychain::Store::new();
    #[cfg(target_os = "windows")]
    let store = windows_native_keyring_store::Store::new();
    #[cfg(not(any(
        target_os = "android",
        target_os = "linux",
        target_os = "macos",
        target_os = "windows",
    )))]
    return Err("this platform has no configured native credential store".to_string());

    #[cfg(any(
        target_os = "android",
        target_os = "linux",
        target_os = "macos",
        target_os = "windows",
    ))]
    {
        let store = store.map_err(|error| error.to_string())?;
        keyring_core::set_default_store(store);
        Ok(())
    }
}

fn state_key_account(path: &Path) -> String {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map(|directory| directory.join(path))
            .unwrap_or_else(|_| path.to_path_buf())
    };
    let mut digest = Sha256::new();
    digest.update(b"secure-comms.state-key-account.v1\0");
    digest.update(absolute.as_os_str().as_encoded_bytes());
    format!("state-{}", URL_SAFE_NO_PAD.encode(digest.finalize()))
}

/// Resolve the credential-store account for an opened profile.
///
/// A well-formed sidecar beside the state file pins the account so the stored
/// key remains reachable after the profile directory moves. A missing sidecar
/// falls back to the historical path-derived account (legacy profiles), while
/// a malformed or linked sidecar fails closed as a tamper signal.
fn resolve_state_account(state_path: &Path, path_account: &str) -> Result<String> {
    let sidecar = state_account_path(state_path);
    let metadata = match std::fs::symlink_metadata(&sidecar) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(path_account.to_string());
        }
        Err(error) => {
            return Err(error)
                .with_context(|| format!("failed to inspect state account {}", sidecar.display()));
        }
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        bail!(
            "state account must be a regular file ({})",
            sidecar.display()
        );
    }
    let account = std::fs::read_to_string(&sidecar)
        .with_context(|| format!("failed to read state account {}", sidecar.display()))?
        .trim()
        .to_string();
    if !is_well_formed_state_account(&account) {
        bail!("state account is malformed ({})", sidecar.display());
    }
    Ok(account)
}

/// Best-effort persistence of the account sidecar for future relocations.
fn persist_state_account_sidecar(state_path: &Path, account: &str) -> Result<()> {
    let sidecar = state_account_path(state_path);
    let existing = std::fs::read_to_string(&sidecar)
        .map(|value| value.trim().to_string())
        .unwrap_or_default();
    if existing == account {
        return Ok(());
    }
    if !existing.is_empty() {
        bail!(
            "refusing to replace an existing state account ({})",
            sidecar.display()
        );
    }
    secure_write_file_atomic(&sidecar, format!("{account}\n").as_bytes())
        .with_context(|| format!("failed to persist state account {}", sidecar.display()))
}

fn state_account_path(state_path: &Path) -> PathBuf {
    state_path.with_extension(STATE_ACCOUNT_SUFFIX)
}

fn is_well_formed_state_account(account: &str) -> bool {
    let Some(digest) = account.strip_prefix("state-") else {
        return false;
    };
    digest.len() == 43
        && digest.bytes().all(|byte| {
            matches!(
                byte,
                b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'_'
            )
        })
}

fn state_aad(account: &str) -> Vec<u8> {
    let mut aad = Vec::with_capacity(ENCRYPTED_STATE_AAD_DOMAIN.len() + account.len() + 8);
    aad.extend_from_slice(ENCRYPTED_STATE_AAD_DOMAIN);
    aad.extend_from_slice(&(account.len() as u64).to_be_bytes());
    aad.extend_from_slice(account.as_bytes());
    aad
}

fn is_legacy_plaintext_state(bytes: &[u8]) -> bool {
    serde_json::from_slice::<Value>(bytes).is_ok_and(|value| {
        value.get("identitySecretKey").is_some() && value.get("capsuleSecretKey").is_some()
    })
}

fn credential_store_panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    if let Some(message) = payload.downcast_ref::<&'static str>() {
        return (*message).to_string();
    }
    if let Some(message) = payload.downcast_ref::<String>() {
        return message.clone();
    }
    "an unknown panic payload was returned".to_string()
}

#[cfg(test)]
#[path = "state_store_tests.rs"]
mod tests;
