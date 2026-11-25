//! Explicit device-bound checkpoints, separate from live profile persistence.

use super::*;
use crate::domain::{identity::IdentityKeypair, state::InnerState};
use crate::support::util::{format_time, secure_create_dir_all, token};
use std::io::Read;
use subtle::ConstantTimeEq;
use time::OffsetDateTime;

const CHECKPOINT_FILE: &str = "session-checkpoint.json";
pub(crate) fn exists_in(directory: &Path) -> bool {
    directory.join(CHECKPOINT_FILE).is_file()
}
const CHECKPOINT_SCHEMA: u32 = 1;
const MAX_CAPTURED_HISTORY_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug)]
pub(crate) struct CheckpointChanged;

impl std::fmt::Display for CheckpointChanged {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str("saved session changed before replacement")
    }
}

impl std::error::Error for CheckpointChanged {}

#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum HistorySelection {
    None,
    Active,
    All,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Checkpoint {
    schema: u32,
    pub(crate) summary: CheckpointSummary,
    identity_key: Zeroizing<String>,
    histories: Vec<Vec<ArchivedMessage>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct CheckpointSummary {
    pub(crate) revision: String,
    pub(crate) saved_at: String,
    pub(crate) display_name: String,
    identity_configured: bool,
    contacts: Vec<ArchivedContact>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArchivedContact {
    nickname: String,
    fingerprint: String,
    message_count: usize,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ArchivedMessage {
    direction: String,
    timestamp: String,
    author: String,
    text: String,
}

impl Checkpoint {
    pub(crate) fn capture(inner: &InnerState, selection: HistorySelection) -> Option<Self> {
        let mut contacts = Vec::new();
        let mut histories = Vec::new();
        let mut remaining = MAX_CAPTURED_HISTORY_BYTES;
        for contact in &inner.settings.contacts {
            let Some(peer) = inner.relationships.get(&contact.relationship_id) else {
                continue;
            };
            if !peer.verified || !inner.allowed_pairing_ids.contains(&peer.pairing_id) {
                continue;
            }
            let selected = match selection {
                HistorySelection::None => false,
                HistorySelection::Active => peer.pairing_id == inner.settings.peer.pairing_id,
                HistorySelection::All => true,
            };
            let mut messages = Vec::new();
            for entry in inner
                .peer_messages
                .get(&peer.pairing_id)
                .into_iter()
                .flatten()
                .filter(|entry| selected && entry.payload["kind"] == "chat")
            {
                let Some(text) = entry.payload["body"].as_str() else {
                    continue;
                };
                remaining = remaining.checked_sub(
                    128 + entry.direction.len()
                        + entry.received_at.len()
                        + entry.from_display_name.len()
                        + text.len(),
                )?;
                messages.push(ArchivedMessage {
                    direction: entry.direction.clone(),
                    timestamp: entry.received_at.clone(),
                    author: entry.from_display_name.clone(),
                    text: text.to_owned(),
                });
            }
            contacts.push(ArchivedContact {
                nickname: contact.nickname.clone(),
                fingerprint: peer.peer_identity_fingerprint.clone(),
                message_count: messages.len(),
            });
            histories.push(messages);
        }
        Some(Self {
            schema: CHECKPOINT_SCHEMA,
            summary: CheckpointSummary {
                revision: token("checkpoint", 18),
                saved_at: format_time(OffsetDateTime::now_utc()),
                display_name: inner.client_identity.display_name.clone(),
                identity_configured: inner.settings.identity_configured,
                contacts,
            },
            identity_key: inner.identity_keypair.secret_key_base64(),
            histories,
        })
    }

    pub(crate) fn restore_identity(&self, inner: &mut InnerState) -> Result<()> {
        inner.identity_keypair = IdentityKeypair::from_secret_key_base64(&self.identity_key)
            .map_err(anyhow::Error::msg)?;
        inner
            .client_identity
            .display_name
            .clone_from(&self.summary.display_name);
        inner
            .settings
            .display_name
            .clone_from(&self.summary.display_name);
        inner.settings.identity_configured = self.summary.identity_configured;
        Ok(())
    }

    pub(crate) fn belongs_to(&self, identity: &IdentityKeypair) -> bool {
        let current = identity.secret_key_base64();
        bool::from(self.identity_key.as_bytes().ct_eq(current.as_bytes()))
    }

    pub(crate) fn page(
        &self,
        revision: &str,
        contact: usize,
        before: Option<usize>,
    ) -> Option<(&[ArchivedMessage], Option<usize>)> {
        if self.summary.revision != revision {
            return None;
        }
        let messages = self.histories.get(contact)?;
        let end = before.unwrap_or(messages.len());
        if end > messages.len() {
            return None;
        }
        let start = end.saturating_sub(50);
        Some((&messages[start..end], (start > 0).then_some(start)))
    }
}

pub(crate) async fn load(directory: &Path) -> Result<Option<Checkpoint>> {
    let path = directory.join(CHECKPOINT_FILE);
    tokio::task::spawn_blocking(move || {
        if !exists(&path)? {
            return Ok(None);
        }
        let store = open(&path, false)?;
        store.read_checkpoint().map(Some)
    })
    .await
    .context("checkpoint reader stopped")?
}

pub(crate) async fn save(
    directory: &Path,
    checkpoint: Checkpoint,
    expected_revision: String,
) -> Result<CheckpointSummary> {
    let path = directory.join(CHECKPOINT_FILE);
    tokio::task::spawn_blocking(move || {
        secure_create_dir_all(path.parent().context("checkpoint directory is missing")?)?;
        let store = open(&path, true)?;
        store.write_checkpoint(&checkpoint, &expected_revision)?;
        Ok(checkpoint.summary)
    })
    .await
    .context("checkpoint writer stopped")?
}

fn exists(path: &Path) -> Result<bool> {
    match std::fs::symlink_metadata(path) {
        Ok(info) if info.is_file() && info.len() <= MAX_STATE_FILE_BYTES => Ok(true),
        Ok(_) => bail!("checkpoint is not a bounded regular file"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error).context("could not inspect checkpoint"),
    }
}

fn open(path: &Path, writing: bool) -> Result<StateStore> {
    let path = resolve_state_path(path)?;
    let ownership = acquire_profile_ownership(&path, cfg!(target_os = "android"))?;
    let create = writing && !exists(&path)?;
    let account = format!("checkpoint-v1-{}", state_key_account(&path));
    let key =
        retry_transient_credential_failure(STATE_KEY_ATTEMPTS, STATE_KEY_RETRY_DELAY, |rebuild| {
            native_state_key_once(&account, rebuild, create)
        });
    let mut store = StateStore::from_key_result(path, account, false, key)?;
    store._profile_ownership = Some(ownership);
    Ok(store)
}

impl StateStore {
    fn write_checkpoint(&self, checkpoint: &Checkpoint, expected_revision: &str) -> Result<()> {
        let previous_revision = if exists(&self.path)? {
            // A missing key or invalid prior checkpoint must never become an overwrite.
            self.read_checkpoint()?.summary.revision
        } else {
            String::new()
        };
        if expected_revision != previous_revision {
            return Err(CheckpointChanged.into());
        }
        let body = self.authenticated_body(checkpoint)?;
        secure_write_file_atomic(&self.path, body.as_bytes()).context("could not commit checkpoint")
    }

    fn read_checkpoint(&self) -> Result<Checkpoint> {
        exists(&self.path)?;
        let mut bytes = Vec::new();
        let mut options = std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::OpenOptionsExt;
            options.custom_flags(0x0020_0000); // FILE_FLAG_OPEN_REPARSE_POINT
        }
        let file = options.open(&self.path)?;
        let metadata = file.metadata()?;
        anyhow::ensure!(metadata.is_file(), "checkpoint is not a regular file");
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            anyhow::ensure!(
                metadata.file_attributes() & 0x400 == 0,
                "checkpoint is a reparse point"
            );
        }
        file.take(MAX_STATE_FILE_BYTES + 1)
            .read_to_end(&mut bytes)?;
        anyhow::ensure!(
            bytes.len() as u64 <= MAX_STATE_FILE_BYTES,
            "checkpoint exceeds its size limit"
        );
        let envelope = serde_json::from_slice(&bytes)
            .context("checkpoint is not a supported encrypted envelope")?;
        drop(bytes);
        let checkpoint: Checkpoint = self.decrypt(envelope)?;
        anyhow::ensure!(
            checkpoint.schema == CHECKPOINT_SCHEMA,
            "unsupported checkpoint schema"
        );
        Ok(checkpoint)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::state::{PeerMessageEntry, Role};
    use serde_json::json;

    #[test]
    fn checkpoint_is_encrypted_restores_fresh_identity_state_and_refuses_damage() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join(CHECKPOINT_FILE);
        let store = StateStore::with_key(path.clone(), [42; 32]);
        let mut source = InnerState::new(Default::default());
        source.create_session(Role::Client);
        let checkpoint = Checkpoint::capture(&source, HistorySelection::None).unwrap();
        let plaintext = serde_json::to_string(&checkpoint).unwrap();
        for secret in [&source.instance_id, &source.client_invite_key] {
            assert!(!plaintext.contains(secret));
        }
        assert!(!plaintext.contains("sessionHashKey"));
        store.write_checkpoint(&checkpoint, "").unwrap();
        let saved = std::fs::read(&path).unwrap();
        assert!(store.write_checkpoint(&checkpoint, "").is_err());
        assert!(store.write_checkpoint(&checkpoint, "stale").is_err());
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        assert!(!String::from_utf8_lossy(&saved).contains(&source.client_identity.display_name));
        assert!(
            StateStore::with_key(path.clone(), [5; 32])
                .read_checkpoint()
                .is_err()
        );
        let mut target = InnerState::new(Default::default());
        let fresh_invite = target.client_invite_key.clone();
        let archived = store.read_checkpoint().unwrap();
        assert!(archived.belongs_to(&source.identity_keypair));
        assert!(!archived.belongs_to(&target.identity_keypair));
        store
            .read_checkpoint()
            .unwrap()
            .restore_identity(&mut target)
            .unwrap();
        assert_eq!(
            source.identity_keypair.public_identity().fingerprint,
            target.identity_keypair.public_identity().fingerprint
        );
        assert_ne!(target.instance_id, source.instance_id);
        assert_eq!(target.client_invite_key, fresh_invite);
        assert!(target.sessions.is_empty());
        assert!(target.allowed_pairing_ids.is_empty());
        assert!(archived.belongs_to(&target.identity_keypair));
        let mut oversized = Checkpoint::capture(&source, HistorySelection::None).unwrap();
        oversized.summary.display_name = "x".repeat(MAX_STATE_PLAINTEXT_BYTES + 1);
        assert!(
            store
                .write_checkpoint(&oversized, &archived.summary.revision)
                .is_err()
        );
        assert_eq!(std::fs::read(&path).unwrap(), saved);
        let unsupported = br#"{"schema":1,"displayName":"not encrypted"}"#;
        std::fs::write(&path, unsupported).unwrap();
        assert!(
            store
                .write_checkpoint(&checkpoint, &archived.summary.revision)
                .is_err()
        );
        assert_eq!(std::fs::read(&path).unwrap(), unsupported);
    }

    #[test]
    fn archive_pages_selected_text_without_file_or_peer_credentials() {
        use crate::domain::config::{ContactSettings, PeerSettings};
        let mut source = InnerState::new(Default::default());
        source.settings.contacts.push(ContactSettings {
            relationship_id: "contact".into(),
            pairing_id: "pair".into(),
            nickname: "Verified friend".into(),
            verified: true,
            last_seen_at: String::new(),
        });
        source.settings.peer.pairing_id = "pair".into();
        source.relationships.insert(
            "contact".into(),
            PeerSettings {
                pairing_id: "pair".into(),
                verified: true,
                peer_invite_key: "never-archive".into(),
                ..PeerSettings::default()
            },
        );
        source.allowed_pairing_ids.insert("pair".into());
        let entries = (0..=60)
            .map(|i| PeerMessageEntry {
                message_id: i.to_string(),
                direction: "received".into(),
                received_at: "timestamp".into(),
                pairing_id: "pair".into(),
                from_peer_id: "peer".into(),
                from_display_name: "Peer".into(),
                payload: if i == 0 {
                    json!({"kind":"file_offer","caption":"never-archive"})
                } else {
                    json!({"kind":"chat","body":format!("message {i}")})
                },
            })
            .collect();
        source.peer_messages.insert("pair".into(), entries);
        let checkpoint = Checkpoint::capture(&source, HistorySelection::Active).unwrap();
        let json = serde_json::to_string(&checkpoint).unwrap();
        assert!(!json.contains("never-archive"));
        let revision = &checkpoint.summary.revision;
        let (page, before) = checkpoint.page(revision, 0, None).unwrap();
        assert_eq!(page.len(), 50);
        assert_eq!(page[0].text, "message 11");
        assert_eq!(checkpoint.page(revision, 0, before).unwrap().0.len(), 10);
        assert!(checkpoint.page("replaced", 0, None).is_none());
        assert!(
            Checkpoint::capture(&source, HistorySelection::None)
                .unwrap()
                .histories[0]
                .is_empty()
        );
    }
}
