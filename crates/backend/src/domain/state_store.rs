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
    path::{Path, PathBuf},
    sync::OnceLock,
};
use tracing::warn;
use zeroize::{Zeroize, Zeroizing};

use crate::support::util::{random_nonce, secure_write_file_atomic};

mod migration;
mod ownership;

use migration::LegacyMigrationControl;
use ownership::{ProfileOwnership, acquire_profile_ownership, resolve_state_path};

const ENCRYPTED_STATE_SCHEMA: u32 = 1;
const ENCRYPTED_STATE_ALGORITHM: &str = "A256GCM";
const ENCRYPTED_STATE_AAD_DOMAIN: &[u8] = b"secure-comms.app-state.v1";
const MAX_STATE_FILE_BYTES: u64 = 16 * 1024 * 1024;
const STATE_KEY_ENV: &str = "COMMS_APP_STATE_KEY";
const STATE_KEY_SERVICE: &str = "app.securecomms.client";
const STATE_ACCOUNT_SUFFIX: &str = "account";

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
        let metadata = match tokio::fs::metadata(&self.path).await {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(error) => {
                return Err(error)
                    .with_context(|| format!("failed to inspect state {}", self.path.display()));
            }
        };
        if metadata.len() > MAX_STATE_FILE_BYTES {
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
                self.migration.record_encrypted().await?;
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
        let plaintext = Zeroizing::new(
            serde_json::to_vec(value).context("failed to serialize persistent app state")?,
        );
        let envelope = self.encrypt(&plaintext)?;
        let body = format!(
            "{}\n",
            serde_json::to_string_pretty(&envelope)
                .context("failed to serialize encrypted state envelope")?
        );
        if body.len() as u64 > MAX_STATE_FILE_BYTES {
            bail!("encrypted persistent state exceeds the size limit");
        }
        let path = self.path.clone();
        tokio::task::spawn_blocking(move || secure_write_file_atomic(&path, body.as_bytes()))
            .await
            .context("encrypted state writer stopped")?
            .with_context(|| {
                format!("failed to persist encrypted state {}", self.path.display())
            })?;
        self.migration.record_encrypted().await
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
    initialize_native_store().map_err(anyhow::Error::msg)?;
    let entry = Entry::new(STATE_KEY_SERVICE, account)
        .context("failed to address native state-key entry")?;
    match entry.get_secret() {
        Ok(secret) => decode_stored_state_key(secret).map(|bytes| StateKey {
            bytes,
            native_store: true,
        }),
        Err(KeyringError::NoEntry) => {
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

fn initialize_native_store() -> std::result::Result<(), String> {
    NATIVE_STORE
        .get_or_init(|| {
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
        })
        .clone()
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
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn stored_state_keys_accept_portable_base64url_encoding() {
        let key = [42u8; 32];
        let encoded = URL_SAFE_NO_PAD.encode(key).into_bytes();
        assert_eq!(decode_stored_state_key(encoded).unwrap(), key);
    }

    #[test]
    fn derived_state_accounts_are_well_formed() {
        assert!(is_well_formed_state_account(&state_key_account(Path::new(
            "/tmp/profile/app-state.json"
        ))));
        assert!(!is_well_formed_state_account("state-short"));
        assert!(!is_well_formed_state_account("other-account-value"));
    }

    #[test]
    fn state_account_sidecar_pins_the_account_across_relocation() {
        let root = std::env::temp_dir().join(crate::support::util::random_id("state-account"));
        std::fs::create_dir_all(&root).unwrap();
        let state_path = root.join("app-state.json");
        let original_account = state_key_account(&state_path);

        persist_state_account_sidecar(&state_path, &original_account).unwrap();
        assert_eq!(
            std::fs::read_to_string(state_path.with_extension("account"))
                .unwrap()
                .trim(),
            original_account
        );

        // Relocating the profile keeps the recorded account while the path
        // derivation alone would have produced a different one.
        let moved =
            std::env::temp_dir().join(crate::support::util::random_id("state-account-moved"));
        std::fs::create_dir_all(&moved).unwrap();
        let moved_path = moved.join("app-state.json");
        std::fs::copy(
            state_path.with_extension("account"),
            moved_path.with_extension("account"),
        )
        .unwrap();
        assert_ne!(state_key_account(&moved_path), original_account);
        assert_eq!(
            resolve_state_account(&moved_path, &state_key_account(&moved_path)).unwrap(),
            original_account
        );

        // Persisting the same account is idempotent; a different value is refused.
        persist_state_account_sidecar(&moved_path, &original_account).unwrap();
        let unrelated = state_key_account(Path::new("/tmp/unrelated-profile/app-state.json"));
        assert!(persist_state_account_sidecar(&moved_path, &unrelated).is_err());
        std::fs::remove_dir_all(root).unwrap();
        std::fs::remove_dir_all(moved).unwrap();
    }

    #[test]
    fn missing_sidecar_falls_back_to_the_path_account() {
        let root =
            std::env::temp_dir().join(crate::support::util::random_id("state-account-legacy"));
        std::fs::create_dir_all(&root).unwrap();
        let state_path = root.join("app-state.json");
        assert_eq!(
            resolve_state_account(&state_path, &state_key_account(&state_path)).unwrap(),
            state_key_account(&state_path)
        );
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn malformed_sidecar_fails_closed() {
        let root = std::env::temp_dir().join(crate::support::util::random_id("state-account-bad"));
        std::fs::create_dir_all(&root).unwrap();
        let state_path = root.join("app-state.json");
        std::fs::write(state_path.with_extension("account"), b"not-an-account\n").unwrap();
        assert!(resolve_state_account(&state_path, "state-fallback").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn linked_sidecar_is_rejected() {
        use std::os::unix::fs::symlink;

        let root = std::env::temp_dir().join(crate::support::util::random_id("state-account-link"));
        std::fs::create_dir_all(&root).unwrap();
        let state_path = root.join("app-state.json");
        let target = root.join("elsewhere");
        std::fs::write(&target, b"state-abc\n").unwrap();
        symlink(&target, state_path.with_extension("account")).unwrap();
        assert!(resolve_state_account(&state_path, "state-fallback").is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn credential_store_failure_never_falls_back_to_ephemeral_state() {
        let path = PathBuf::from("missing-credential-store-state.json");
        let error = StateStore::from_key_result(
            path.clone(),
            state_key_account(&path),
            false,
            Err(anyhow::anyhow!("credential store unavailable")),
        )
        .err()
        .expect("opening persistent state must fail closed");

        assert!(
            error
                .to_string()
                .contains("persistent state cannot be secured")
        );
    }

    #[tokio::test]
    async fn encrypted_state_round_trip_hides_and_authenticates_plaintext() {
        let root = std::env::temp_dir().join(crate::support::util::random_id("state-store-test"));
        let path = root.join("app-state.json");
        tokio::fs::create_dir_all(&root).await.unwrap();
        let store = StateStore::with_key(path.clone(), [7u8; 32]);
        let value = json!({
            "identitySecretKey": "must-not-appear",
            "capsuleSecretKey": "also-secret",
        });

        store.save(&value).await.unwrap();
        let persisted = tokio::fs::read_to_string(&path).await.unwrap();
        assert!(!persisted.contains("must-not-appear"));
        assert_eq!(store.load::<Value>().await.unwrap(), Some(value));

        let mut tampered: EncryptedStateFile = serde_json::from_str(&persisted).unwrap();
        tampered.ciphertext.push('A');
        tokio::fs::write(&path, serde_json::to_vec(&tampered).unwrap())
            .await
            .unwrap();
        let error = store.load::<Value>().await.unwrap_err().to_string();
        assert!(error.contains("automatic reset is refused"));
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    #[tokio::test]
    async fn environment_key_profiles_reject_legacy_replay_across_restart() {
        let root = std::env::temp_dir().join(crate::support::util::random_id("state-store-test"));
        let path = root.join("app-state.json");
        tokio::fs::create_dir_all(&root).await.unwrap();
        let mut store = StateStore::with_key(path.clone(), [8u8; 32]);
        let legacy = json!({
            "identitySecretKey": "legacy-identity",
            "capsuleSecretKey": "legacy-capsule",
        });
        let legacy_bytes = serde_json::to_vec(&legacy).unwrap();
        tokio::fs::write(&path, &legacy_bytes).await.unwrap();

        store
            .migration
            .authorize_digest_for_test(migration::sha256_hex(&legacy_bytes));
        let error = store.load::<Value>().await.unwrap_err().to_string();
        assert!(error.contains("COMMS_APP_STATE_KEY"));

        drop(store);
        let restarted_store = StateStore::with_key(path.clone(), [8u8; 32]);
        let replay_error = restarted_store
            .load::<Value>()
            .await
            .unwrap_err()
            .to_string();
        assert!(replay_error.contains("COMMS_APP_STATE_KEY"));
        assert_eq!(tokio::fs::read(&path).await.unwrap(), legacy_bytes);
        tokio::fs::remove_dir_all(root).await.unwrap();
    }
}
