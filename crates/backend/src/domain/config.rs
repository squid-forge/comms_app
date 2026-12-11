use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

use crate::support::passphrase::Passphrase;
use crate::support::util::capped;
const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 9311;

pub(crate) const STORAGE_MODE_EPHEMERAL: &str = "ephemeralEncrypted";
pub(crate) const STORAGE_MODE_GPG: &str = "permanentGpg";
pub(crate) const MAX_CONTACTS: usize = 64;
pub(crate) const PERSISTED_STATE_FILE: &str = "app-state.json";

#[derive(Debug, Clone)]
pub(crate) struct CliOptions {
    pub(crate) host: String,
    pub(crate) port: u16,
    pub(crate) public_dir: PathBuf,
    pub(crate) public_asset_hashes: Option<HashMap<String, [u8; 32]>>,
    pub(crate) state_dir: Option<PathBuf>,
    pub(crate) file_dir: Option<PathBuf>,
    pub(crate) temporary_file_root: Option<PathBuf>,
    pub(crate) history_export_dir: Option<PathBuf>,
    pub(crate) restore_checkpoint: bool,
    /// Optional passphrase for restoring a protected checkpoint; the embedded
    /// app passes it in memory, while the desktop CLI reads
    /// `COMMS_APP_RESTORE_PASSPHRASE` from its own process environment.
    pub(crate) restore_passphrase: Option<Passphrase>,
    pub(crate) storage: StorageSettings,
    pub(crate) diagnostics_dir: Option<PathBuf>,
    pub(crate) instance_label: String,
    pub(crate) native_bootstrap: bool,
    pub(crate) android_app_private_profile: bool,
    pub(crate) launch_browser: bool,
    pub(crate) browser_executable: Option<PathBuf>,
}

impl CliOptions {
    pub(crate) fn from_env() -> Result<Self> {
        let args = std::env::args().skip(1).collect::<Vec<_>>();
        let packaged = cfg!(feature = "desktop-release");
        let host = arg_value(&args, "--host")
            .or_else(|| std::env::var("COMMS_APP_SECURE_HOST").ok())
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| DEFAULT_HOST.to_string());
        let port = arg_value(&args, "--port")
            .or_else(|| std::env::var("COMMS_APP_SECURE_PORT").ok())
            .and_then(|value| value.parse::<u16>().ok())
            .unwrap_or(if packaged { 0 } else { DEFAULT_PORT });
        let mut state_dir = arg_value(&args, "--state-dir")
            .or_else(|| std::env::var("COMMS_APP_SECURE_STATE_DIR").ok())
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from);
        if args.iter().any(|arg| arg == "--open-previous-profile") {
            ensure!(
                state_dir.is_none(),
                "use either --open-previous-profile or --state-dir"
            );
            state_dir = Some(default_desktop_state_dir()?);
            ensure!(
                state_dir
                    .as_ref()
                    .is_some_and(|path| path.join(PERSISTED_STATE_FILE).is_file()),
                "no previous default profile was found; use --state-dir for a different profile"
            );
        }
        let file_dir = arg_value(&args, "--file-dir")
            .or_else(|| std::env::var("COMMS_APP_SECURE_FILE_DIR").ok())
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from)
            .or_else(|| state_dir.as_ref().map(|path| path.join("file-chunks")));
        let temporary_file_root = (packaged && file_dir.is_none()).then(std::env::temp_dir);
        let history_export_dir = if temporary_file_root.is_some() {
            desktop_data_root().ok().map(|path| path.join("exports"))
        } else {
            None
        };
        let restore_checkpoint = args.iter().any(|arg| arg == "--restore-session");
        ensure!(
            !restore_checkpoint || history_export_dir.is_some(),
            "--restore-session requires a temporary desktop session in the OS user profile"
        );
        let restore_passphrase = restore_checkpoint
            .then(|| std::env::var("COMMS_APP_RESTORE_PASSPHRASE").ok())
            .flatten()
            .filter(|value| !value.is_empty())
            .map(Passphrase::new);
        let public_dir = arg_value(&args, "--public-dir")
            .or_else(|| std::env::var("COMMS_APP_SECURE_PUBLIC_DIR").ok())
            .filter(|value| !value.trim().is_empty())
            .map(PathBuf::from);
        let public_dir = match public_dir {
            Some(path) => path,
            None if packaged => std::env::current_exe()
                .context("could not locate the Secure Comms executable")?
                .with_file_name("web"),
            None => PathBuf::from("apps/client/dist"),
        };
        if packaged {
            ensure!(
                public_dir.join("app.html").is_file() && public_dir.join("index.html").is_file(),
                "Secure Comms web files are missing from {}. Extract the complete release archive.",
                public_dir.display()
            );
        }
        let storage = StorageSettings::from_env_args(&args).map_err(anyhow::Error::msg)?;
        let diagnostics_dir = if args.iter().any(|arg| arg == "--no-diagnostics")
            || std::env::var("COMMS_APP_DIAGNOSTICS_DIR")
                .map(|value| diagnostics_disabled(&value))
                .unwrap_or(false)
        {
            None
        } else {
            arg_value(&args, "--diagnostics-dir")
                .or_else(|| std::env::var("COMMS_APP_DIAGNOSTICS_DIR").ok())
                .filter(|value| !value.trim().is_empty())
                .map(PathBuf::from)
        };
        let instance_label = arg_value(&args, "--instance-label")
            .or_else(|| std::env::var("COMMS_APP_INSTANCE_LABEL").ok())
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| {
                if packaged {
                    "desktop-default".to_string()
                } else {
                    default_instance_label(port)
                }
            });
        let no_browser = args.iter().any(|arg| arg == "--no-browser");
        let browser_executable = if args.iter().any(|arg| arg == "--browser-executable") {
            ensure!(
                !no_browser,
                "--browser-executable conflicts with --no-browser"
            );
            let path = arg_value(&args, "--browser-executable")
                .map(PathBuf::from)
                .context("--browser-executable requires an absolute path")?;
            ensure!(
                path.is_absolute() && path.is_file(),
                "--browser-executable requires an existing absolute file path"
            );
            #[cfg(windows)]
            ensure!(
                path.extension()
                    .and_then(std::ffi::OsStr::to_str)
                    .is_some_and(|extension| extension.eq_ignore_ascii_case("exe")),
                "--browser-executable requires an .exe file on Windows"
            );
            Some(path)
        } else {
            None
        };
        let launch_browser = !no_browser
            && (packaged
                || browser_executable.is_some()
                || args.iter().any(|arg| arg == "--launch-browser"));
        Ok(Self {
            host,
            port,
            public_dir,
            public_asset_hashes: None,
            state_dir,
            file_dir,
            temporary_file_root,
            history_export_dir,
            restore_checkpoint,
            restore_passphrase,
            storage,
            diagnostics_dir,
            instance_label,
            native_bootstrap: false,
            android_app_private_profile: false,
            launch_browser,
            browser_executable,
        })
    }
}

fn default_desktop_state_dir() -> Result<PathBuf> {
    Ok(desktop_data_root()?.join("profiles/desktop-default"))
}

fn desktop_data_root() -> Result<PathBuf> {
    let environment_path = |name| {
        std::env::var_os(name)
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
    };
    let root = if cfg!(target_os = "windows") {
        environment_path("LOCALAPPDATA").map(|path| path.join("CommsApp"))
    } else if cfg!(target_os = "macos") {
        environment_path("HOME").map(|path| path.join("Library/Application Support/CommsApp"))
    } else {
        environment_path("XDG_STATE_HOME")
            .or_else(|| environment_path("HOME").map(|path| path.join(".local/state")))
            .map(|path| path.join("comms-app"))
    };
    root.context("could not locate the user profile directory; provide an absolute --state-dir")
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Settings {
    pub(crate) display_name: String,
    pub(crate) identity_configured: bool,
    pub(crate) storage: StorageSettings,
    pub(crate) peer: PeerSettings,
    pub(crate) contacts: Vec<ContactSettings>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContactSettings {
    #[serde(default)]
    pub(crate) relationship_id: String,
    pub(crate) pairing_id: String,
    pub(crate) nickname: String,
    pub(crate) verified: bool,
    pub(crate) last_seen_at: String,
    /// Local contact-management label; empty means unlabeled. The earlier
    /// `group` key stays readable so existing profiles keep loading.
    #[serde(default, alias = "group")]
    pub(crate) label: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StorageSettings {
    #[serde(default = "default_storage_mode")]
    pub(crate) mode: String,
    #[serde(default)]
    pub(crate) gpg_recipient: String,
}

impl Default for StorageSettings {
    fn default() -> Self {
        Self {
            mode: default_storage_mode(),
            gpg_recipient: String::new(),
        }
    }
}

impl StorageSettings {
    fn from_env_args(args: &[String]) -> Result<Self, String> {
        normalize_storage_settings(Self {
            mode: arg_value(args, "--storage-mode")
                .or_else(|| std::env::var("COMMS_APP_STORAGE_MODE").ok())
                .unwrap_or_else(default_storage_mode),
            gpg_recipient: arg_value(args, "--gpg-recipient")
                .or_else(|| std::env::var("COMMS_APP_GPG_RECIPIENT").ok())
                .unwrap_or_default(),
        })
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerSettings {
    #[serde(default = "default_peer_label")]
    pub(crate) label: String,
    #[serde(default)]
    pub(crate) capsule_addr: String,
    #[serde(default, skip_serializing)]
    pub(crate) peer_invite_key: String,
    #[serde(default, skip_serializing)]
    pub(crate) peer_identity_public_key: String,
    #[serde(default, skip_serializing)]
    pub(crate) peer_identity_fingerprint: String,
    /// The local half of this relationship's invitation exchange. This is
    /// retained only in encrypted application state so rotating the public
    /// one-use invitation does not invalidate existing contacts.
    #[serde(default, skip_serializing)]
    pub(crate) local_invite_key: String,
    #[serde(default)]
    pub(crate) relationship_id: String,
    #[serde(default)]
    pub(crate) pairing_id: String,
    #[serde(default)]
    pub(crate) verified: bool,
    /// Protocol capabilities this peer advertised at pairing or through
    /// in-band feedback. `None` means no advertisement exists (handshake
    /// profile v5): the legacy capability set applies until feedback arrives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) peer_capabilities: Option<Vec<String>>,
    /// Hybrid envelope key produced by the post-quantum upgrade, retained
    /// only in encrypted application state. `pairing_hybrid_pairing_id`
    /// scopes it to one pairing epoch so a re-pair never reuses stale key
    /// material.
    #[serde(default, skip_serializing)]
    pub(crate) pairing_hybrid_secret: String,
    #[serde(default, skip_serializing)]
    pub(crate) pairing_hybrid_pairing_id: String,
    /// Whether outbound envelopes may already use the hybrid key. A
    /// responder flips this only after the peer proves possession, so a
    /// restart never starts sending unreadable envelopes.
    #[serde(default, skip_serializing)]
    pub(crate) pairing_hybrid_ready: bool,
    #[serde(default, skip_serializing)]
    pub(crate) pairing_hybrid_confirm: Option<HybridConfirm>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HybridConfirm {
    pub(crate) offer_id: String,
    pub(crate) kem_ciphertext: String,
}

pub(crate) fn normalize_storage_settings(
    mut settings: StorageSettings,
) -> Result<StorageSettings, String> {
    settings.mode = normalize_storage_mode(&settings.mode)?;
    settings.gpg_recipient = trim_limited(&settings.gpg_recipient, 256);
    if settings.mode == STORAGE_MODE_GPG && settings.gpg_recipient.is_empty() {
        return Err("GPG recipient is required for permanent encrypted storage".to_string());
    }
    Ok(settings)
}

pub(crate) fn normalize_gpg_fingerprint(value: &str) -> Result<String, String> {
    if value.len() > 256 {
        return Err("GPG fingerprint is too large".to_string());
    }
    let fingerprint = value
        .chars()
        .filter(|character| character.is_ascii_hexdigit())
        .collect::<String>();
    let separators_are_safe = value
        .chars()
        .all(|character| character.is_ascii_hexdigit() || character.is_ascii_whitespace());
    if !separators_are_safe
        || !matches!(fingerprint.len(), 40 | 64)
        || !fingerprint.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err("enter a full 40- or 64-character hexadecimal GPG fingerprint".to_string());
    }
    Ok(fingerprint.to_ascii_uppercase())
}

pub(crate) fn normalize_contacts(
    contacts: Vec<ContactSettings>,
) -> Result<Vec<ContactSettings>, String> {
    if contacts.len() > MAX_CONTACTS {
        return Err(format!("contacts are limited to {MAX_CONTACTS} entries"));
    }
    let mut relationship_ids = HashSet::new();
    let mut pairing_ids = HashSet::new();
    let mut normalized = Vec::with_capacity(contacts.len());
    for mut contact in contacts {
        contact.relationship_id = contact.relationship_id.trim().to_string();
        contact.pairing_id = contact.pairing_id.trim().to_string();
        contact.nickname = contact.nickname.trim().to_string();
        contact.label = contact.label.trim().to_string();
        if contact.label.chars().count() > 40 || contact.label.chars().any(char::is_control) {
            return Err("contact label is invalid".to_string());
        }
        // Schema-v1 contacts predate relationship IDs. Their pairing ID is a
        // safe compatibility scope until that peer is paired again, when the
        // stable identity-derived relationship ID replaces it.
        if contact.relationship_id.is_empty() {
            contact.relationship_id = contact.pairing_id.clone();
        }
        if !valid_contact_identifier(&contact.relationship_id) {
            return Err("contact relationship id is invalid".to_string());
        }
        if !valid_contact_identifier(&contact.pairing_id) {
            return Err("contact pairing id is invalid".to_string());
        }
        if contact.nickname.is_empty()
            || contact.nickname.chars().count() > 80
            || contact.nickname.chars().any(char::is_control)
        {
            return Err("contact nickname is invalid".to_string());
        }
        if !relationship_ids.insert(contact.relationship_id.clone()) {
            return Err("contact relationship ids must be unique".to_string());
        }
        if !pairing_ids.insert(contact.pairing_id.clone()) {
            return Err("contact pairing ids must be unique".to_string());
        }
        let timestamp = OffsetDateTime::parse(&contact.last_seen_at, &Rfc3339)
            .map_err(|_| "contact last-seen timestamp is invalid".to_string())?;
        contact.last_seen_at = timestamp
            .format(&Rfc3339)
            .map_err(|_| "contact last-seen timestamp is invalid".to_string())?;
        normalized.push((timestamp, contact));
    }
    normalized.sort_by_key(|contact| std::cmp::Reverse(contact.0));
    Ok(normalized.into_iter().map(|(_, contact)| contact).collect())
}

fn valid_contact_identifier(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 160
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

pub(crate) fn normalize_storage_mode(value: &str) -> Result<String, String> {
    let value = value.trim();
    let value = if value.is_empty() {
        STORAGE_MODE_EPHEMERAL
    } else {
        value
    };
    if matches!(value, STORAGE_MODE_EPHEMERAL | STORAGE_MODE_GPG) {
        Ok(value.to_string())
    } else {
        Err("storage mode must be ephemeralEncrypted or permanentGpg".to_string())
    }
}

pub(crate) fn trim_limited(value: &str, max_len: usize) -> String {
    capped(value, max_len)
}

fn diagnostics_disabled(value: &str) -> bool {
    matches!(
        value.trim().to_ascii_lowercase().as_str(),
        "0" | "false" | "off" | "none" | "disabled"
    )
}

fn default_instance_label(port: u16) -> String {
    format!("local-{port}")
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.windows(2)
        .find(|window| window[0] == name)
        .map(|window| window[1].clone())
}

fn default_storage_mode() -> String {
    STORAGE_MODE_EPHEMERAL.to_string()
}

fn default_peer_label() -> String {
    "Peer".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contacts_are_validated_deduplicated_and_sorted() {
        let contacts = normalize_contacts(vec![
            ContactSettings {
                relationship_id: "rel_old".to_string(),
                pairing_id: "pair_old".to_string(),
                nickname: " Old ".to_string(),
                verified: false,
                last_seen_at: "2026-07-26T10:00:00Z".to_string(),
                label: String::new(),
            },
            ContactSettings {
                relationship_id: "rel_new".to_string(),
                pairing_id: "pair_new".to_string(),
                nickname: "New".to_string(),
                verified: true,
                last_seen_at: "2026-07-27T10:00:00Z".to_string(),
                label: String::new(),
            },
        ])
        .expect("valid contacts");
        assert_eq!(contacts[0].pairing_id, "pair_new");
        assert_eq!(contacts[1].nickname, "Old");

        let mut duplicate = contacts;
        duplicate[1].relationship_id = duplicate[0].relationship_id.clone();
        assert!(normalize_contacts(duplicate).is_err());
    }

    #[test]
    fn legacy_contact_uses_pairing_id_as_migration_scope() {
        let contacts = normalize_contacts(vec![ContactSettings {
            relationship_id: String::new(),
            pairing_id: "legacy_pair".to_string(),
            nickname: "Legacy".to_string(),
            verified: false,
            last_seen_at: "2026-07-27T10:00:00Z".to_string(),
            label: String::new(),
        }])
        .expect("legacy contact should migrate");

        assert_eq!(contacts[0].relationship_id, "legacy_pair");
    }

    #[test]
    fn contact_labels_are_trimmed_and_bounded() {
        let contact = |label: &str| ContactSettings {
            relationship_id: "peer_a".to_string(),
            pairing_id: "pair_a".to_string(),
            nickname: "Peer".to_string(),
            verified: true,
            last_seen_at: "2026-07-27T10:00:00Z".to_string(),
            label: label.to_string(),
        };
        let contacts =
            normalize_contacts(vec![contact("  Work  ")]).expect("label should normalize");
        assert_eq!(contacts[0].label, "Work");
        assert!(normalize_contacts(vec![contact("x".repeat(41).as_str())]).is_err());
        assert!(normalize_contacts(vec![contact("bad\u{7}name")]).is_err());
    }

    #[test]
    fn profiles_written_before_the_label_rename_still_load() {
        let contact: ContactSettings = serde_json::from_str(
            r#"{"pairingId":"pair_a","nickname":"Peer","verified":true,
                 "lastSeenAt":"2026-07-27T10:00:00Z","group":"Work"}"#,
        )
        .expect("the retired group key stays readable");
        assert_eq!(contact.label, "Work");
    }

    #[test]
    fn gpg_fingerprint_requires_a_full_hexadecimal_identifier() {
        let fingerprint = "0123 4567 89ab cdef 0123 4567 89ab cdef 0123 4567";
        assert_eq!(
            normalize_gpg_fingerprint(fingerprint).unwrap(),
            "0123456789ABCDEF0123456789ABCDEF01234567"
        );
        assert!(normalize_gpg_fingerprint("recipient@example.test").is_err());
        assert!(normalize_gpg_fingerprint("0123456789ABCDEF").is_err());
    }
}
