//! Cooperative profile ownership for persistent state.
//!
//! The file lock prevents two cooperating processes from mutating one profile.
//! Android also uses an in-process guard because its app-private main process is
//! the authoritative owner when a device filesystem does not implement file
//! locking. The Android-only fallback is never enabled for caller-selected
//! desktop paths.

use anyhow::{Context, Result, bail};
use std::{
    collections::HashSet,
    fs::{File, OpenOptions},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};
use tracing::warn;

static PROCESS_PROFILES: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

pub(super) struct ProfileOwnership {
    _file_lock: Option<File>,
    _process_guard: Option<ProcessProfileGuard>,
}

struct ProcessProfileGuard {
    path: PathBuf,
}

pub(super) fn resolve_state_path(path: &Path) -> Result<PathBuf> {
    let file_name = path
        .file_name()
        .ok_or_else(|| anyhow::anyhow!("persistent state path has no file name"))?;
    let parent = path
        .parent()
        .filter(|parent| !parent.as_os_str().is_empty());
    let parent = match parent {
        Some(parent) => parent.to_path_buf(),
        None => std::env::current_dir().context("failed to resolve persistent state directory")?,
    };
    let canonical_parent = std::fs::canonicalize(&parent).with_context(|| {
        format!(
            "failed to resolve persistent state directory {}",
            parent.display()
        )
    })?;
    Ok(canonical_parent.join(file_name))
}

pub(super) fn acquire_profile_ownership(
    state_path: &Path,
    android_app_private_profile: bool,
) -> Result<ProfileOwnership> {
    #[cfg(target_os = "android")]
    let process_guard = Some(acquire_process_profile(state_path)?);
    #[cfg(not(target_os = "android"))]
    let process_guard = None;

    let lock_path = state_path.with_extension("lock");
    reject_unsafe_existing_lock(&lock_path)?;
    let mut options = OpenOptions::new();
    options.create(true).read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    let file = options
        .open(&lock_path)
        .with_context(|| format!("failed to open profile lock {}", lock_path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(std::fs::Permissions::from_mode(0o600))
            .with_context(|| {
                format!(
                    "failed to secure profile lock permissions {}",
                    lock_path.display()
                )
            })?;
    }
    if !file
        .metadata()
        .with_context(|| format!("failed to inspect profile lock {}", lock_path.display()))?
        .is_file()
    {
        bail!(
            "profile lock is not a regular file ({})",
            lock_path.display()
        );
    }
    match file.try_lock() {
        Ok(()) => Ok(ProfileOwnership {
            _file_lock: Some(file),
            _process_guard: process_guard,
        }),
        Err(std::fs::TryLockError::WouldBlock) => bail!(
            "persistent profile is already owned by another process ({})",
            lock_path.display()
        ),
        Err(std::fs::TryLockError::Error(error))
            if cfg!(target_os = "android")
                && android_app_private_profile
                && error.kind() == std::io::ErrorKind::Unsupported =>
        {
            warn!(
                error = %error,
                lock_path = %lock_path.display(),
                "Android filesystem locking is unsupported; enforcing app-private process ownership"
            );
            Ok(ProfileOwnership {
                _file_lock: None,
                _process_guard: process_guard,
            })
        }
        Err(std::fs::TryLockError::Error(error)) => Err(error).with_context(|| {
            format!(
                "profile ownership locking is unavailable ({})",
                lock_path.display()
            )
        }),
    }
}

fn reject_unsafe_existing_lock(lock_path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(lock_path) {
        Ok(metadata) if metadata.file_type().is_symlink() => {
            bail!(
                "profile lock must not be a symbolic link ({})",
                lock_path.display()
            )
        }
        Ok(metadata) if !metadata.is_file() => {
            bail!(
                "profile lock is not a regular file ({})",
                lock_path.display()
            )
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error)
            .with_context(|| format!("failed to inspect profile lock {}", lock_path.display())),
    }
}

#[cfg(any(target_os = "android", test))]
fn acquire_process_profile(state_path: &Path) -> Result<ProcessProfileGuard> {
    let profiles = PROCESS_PROFILES.get_or_init(|| Mutex::new(HashSet::new()));
    let mut profiles = profiles
        .lock()
        .map_err(|_| anyhow::anyhow!("process profile ownership registry is unavailable"))?;
    if !profiles.insert(state_path.to_path_buf()) {
        bail!(
            "persistent profile is already owned by this process ({})",
            state_path.display()
        );
    }
    Ok(ProcessProfileGuard {
        path: state_path.to_path_buf(),
    })
}

impl Drop for ProcessProfileGuard {
    fn drop(&mut self) {
        if let Some(profiles) = PROCESS_PROFILES.get()
            && let Ok(mut profiles) = profiles.lock()
        {
            profiles.remove(&self.path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn test_profile() -> (PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(crate::support::util::random_id("state-lock-test"));
        std::fs::create_dir_all(&root).unwrap();
        let state_path = root.join("app-state.json");
        (root, state_path)
    }

    #[test]
    fn file_lock_prevents_concurrent_state_ownership() {
        let (root, state_path) = test_profile();
        let first = acquire_profile_ownership(&state_path, false)
            .expect("first owner should acquire profile");
        assert!(acquire_profile_ownership(&state_path, false).is_err());
        drop(first);
        assert!(acquire_profile_ownership(&state_path, false).is_ok());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn stale_regular_lock_file_does_not_claim_ownership() {
        let (root, state_path) = test_profile();
        std::fs::write(state_path.with_extension("lock"), b"").unwrap();
        let ownership = acquire_profile_ownership(&state_path, false)
            .expect("stale file should become the new coordination handle");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(state_path.with_extension("lock"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600);
        }
        drop(ownership);
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn symbolic_link_lock_is_rejected() {
        use std::os::unix::fs::symlink;

        let (root, state_path) = test_profile();
        let target = root.join("unrelated");
        std::fs::write(&target, b"").unwrap();
        symlink(&target, state_path.with_extension("lock")).unwrap();
        assert!(acquire_profile_ownership(&state_path, false).is_err());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn process_guard_rejects_duplicates_and_releases_on_drop() {
        let (root, state_path) = test_profile();
        let first =
            acquire_process_profile(&state_path).expect("first owner should acquire profile");
        assert!(acquire_process_profile(&state_path).is_err());
        drop(first);
        assert!(acquire_process_profile(&state_path).is_ok());
        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn path_identity_normalizes_relative_parent_components() {
        let (root, _) = test_profile();
        let nested = root.join("nested");
        std::fs::create_dir_all(&nested).unwrap();
        assert_eq!(
            resolve_state_path(&nested.join("..").join("app-state.json")).unwrap(),
            root.canonicalize().unwrap().join("app-state.json")
        );
        std::fs::remove_dir_all(root).unwrap();
    }
}
