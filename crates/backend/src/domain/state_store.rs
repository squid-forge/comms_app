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
        let account = state_key_account(&path);
        let path = resolve_state_path(&path)?;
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
                        "persistent state authentication failed; the encrypted profile does not match this credential-store key or is damaged; restore the original profile/key or select a separate profile (automatic reset is refused)"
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
