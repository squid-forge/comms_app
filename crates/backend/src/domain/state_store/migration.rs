//! One-shot authorization for legacy plaintext state migration.
//!
//! Native profiles store a durable migration marker in the operating-system
//! credential store. Android may authorize the first app-private migration;
//! desktop operators must authorize the exact SHA-256 digest. Profiles using
//! an explicit environment key reject plaintext because they have no separate
//! durable completion store. Once encrypted state has been committed, later
//! plaintext replacements are rejected.

use anyhow::{Context, Result, bail};
use keyring_core::{Entry, Error as KeyringError};
use sha2::{Digest, Sha256};
use std::sync::atomic::{AtomicBool, Ordering};

const MIGRATION_MARKER_SERVICE: &str = "app.securecomms.client.state-migration";
const MIGRATION_COMPLETE: &[u8] = b"complete:v1";
pub(super) const LEGACY_MIGRATION_DIGEST_ENV: &str = "COMMS_APP_LEGACY_STATE_SHA256";

pub(super) struct LegacyMigrationControl {
    account: String,
    native_store: bool,
    android_app_private_profile: bool,
    authorized_digest: Option<String>,
    completion_recorded: AtomicBool,
}

enum MigrationMarker {
    Missing,
    Pending(String),
    Complete,
}

impl LegacyMigrationControl {
    pub(super) fn new(
        account: String,
        native_store: bool,
        android_app_private_profile: bool,
    ) -> Self {
        Self {
            account,
            native_store,
            android_app_private_profile,
            authorized_digest: std::env::var(LEGACY_MIGRATION_DIGEST_ENV)
                .ok()
                .map(|value| value.trim().to_ascii_lowercase())
                .filter(|value| valid_sha256(value)),
            completion_recorded: AtomicBool::new(false),
        }
    }

    pub(super) async fn authorize_legacy(&self, bytes: &[u8]) -> Result<()> {
        let digest = sha256_hex(bytes);
        if !self.native_store {
            bail!(
                "legacy plaintext state migration is unavailable when COMMS_APP_STATE_KEY is configured"
            );
        }

        let account = self.account.clone();
        let marker = tokio::task::spawn_blocking(move || read_marker(&account))
            .await
            .context("legacy migration marker reader stopped")??;
        match marker {
            MigrationMarker::Complete => {
                bail!("legacy plaintext state was presented after migration was completed")
            }
            MigrationMarker::Pending(expected) if expected == digest => Ok(()),
            MigrationMarker::Pending(_) => {
                bail!("legacy plaintext state changed after migration was authorized")
            }
            MigrationMarker::Missing => {
                if !self.android_app_private_profile {
                    self.require_exact_authorization(&digest)?;
                }
                let account = self.account.clone();
                tokio::task::spawn_blocking(move || write_pending_marker(&account, &digest))
                    .await
                    .context("legacy migration marker writer stopped")??;
                Ok(())
            }
        }
    }

    pub(super) async fn record_encrypted(&self) -> Result<()> {
        if !self.native_store {
            return Ok(());
        }
        if self
            .completion_recorded
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return Ok(());
        }
        let account = self.account.clone();
        let result = tokio::task::spawn_blocking(move || ensure_complete_marker(&account))
            .await
            .context("state migration completion writer stopped")
            .and_then(|result| result);
        if result.is_err() {
            self.completion_recorded.store(false, Ordering::Release);
        }
        result
    }

    fn require_exact_authorization(&self, digest: &str) -> Result<()> {
        if self.authorized_digest.as_deref() == Some(digest) {
            return Ok(());
        }
        bail!(
            "legacy plaintext state migration requires {LEGACY_MIGRATION_DIGEST_ENV}={digest} for this exact file"
        )
    }

    #[cfg(test)]
    pub(super) fn authorize_digest_for_test(&mut self, digest: String) {
        self.authorized_digest = Some(digest);
    }
}

pub(super) fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn valid_sha256(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn marker_entry(account: &str) -> Result<Entry> {
    Entry::new(MIGRATION_MARKER_SERVICE, account)
        .context("failed to address state migration marker")
}

fn read_marker(account: &str) -> Result<MigrationMarker> {
    match marker_entry(account)?.get_secret() {
        Ok(secret) if secret == MIGRATION_COMPLETE => Ok(MigrationMarker::Complete),
        Ok(secret) => {
            let value = std::str::from_utf8(&secret)
                .context("state migration marker is not valid UTF-8")?;
            let Some(digest) = value.strip_prefix("pending:v1:") else {
                bail!("state migration marker has an unsupported format");
            };
            if !valid_sha256(digest) {
                bail!("state migration marker has an invalid digest");
            }
            Ok(MigrationMarker::Pending(digest.to_string()))
        }
        Err(KeyringError::NoEntry) => Ok(MigrationMarker::Missing),
        Err(error) => Err(error).context("failed to read state migration marker"),
    }
}

fn write_pending_marker(account: &str, digest: &str) -> Result<()> {
    marker_entry(account)?
        .set_secret(format!("pending:v1:{digest}").as_bytes())
        .context("failed to store pending state migration marker")
}

fn write_complete_marker(account: &str) -> Result<()> {
    marker_entry(account)?
        .set_secret(MIGRATION_COMPLETE)
        .context("failed to store completed state migration marker")
}

fn ensure_complete_marker(account: &str) -> Result<()> {
    match read_marker(account)? {
        MigrationMarker::Complete => Ok(()),
        MigrationMarker::Missing | MigrationMarker::Pending(_) => write_complete_marker(account),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digest_is_stable_lowercase_sha256() {
        assert_eq!(
            sha256_hex(b"legacy"),
            "c49fea7425fa7f8699897a97c159c6690267d9003bb78c53fafa8fc15c325d84"
        );
    }

    #[test]
    fn exact_digest_authorization_does_not_authorize_another_file() {
        let mut control = LegacyMigrationControl::new("test".to_string(), false, false);
        control.authorize_digest_for_test(sha256_hex(b"approved"));
        assert!(
            control
                .require_exact_authorization(&sha256_hex(b"approved"))
                .is_ok()
        );
        assert!(
            control
                .require_exact_authorization(&sha256_hex(b"changed"))
                .is_err()
        );
    }
}
