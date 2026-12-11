//! Reclaim interrupted temporary caches after their process lease is released.

use std::{
    fs::{self, File, Metadata, OpenOptions},
    io,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

const PREFIX: &str = "secure-comms-session-";
const LEASE: &str = ".secure-comms-cache-lease";
const READY: &str = ".secure-comms-cache-ready";
const SUFFIX_LEN: usize = 12;

pub(super) struct TemporaryCache {
    // On Windows the lease must close before TempDir removes the directory.
    _lease: Option<File>,
    _directory: TempDir,
    contents: PathBuf,
}

impl TemporaryCache {
    pub(super) fn create(root: &Path) -> io::Result<Self> {
        let mut builder = tempfile::Builder::new();
        builder.prefix(PREFIX).rand_bytes(SUFFIX_LEN);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            builder.permissions(fs::Permissions::from_mode(0o700));
        }
        let directory = builder.tempdir_in(root)?;
        let contents = directory.path().join("files");
        fs::create_dir(&contents)?;
        let lease = lease_options()
            .create_new(true)
            .open(directory.path().join(LEASE))?;
        match lease.try_lock() {
            Ok(()) => {}
            Err(std::fs::TryLockError::Error(error))
                if error.kind() == io::ErrorKind::Unsupported =>
            {
                // Filesystems without locking can still use a fresh cache.
                // Without a lease, this directory is never eligible for scavenging.
                drop(lease);
                return Ok(Self {
                    _lease: None,
                    _directory: directory,
                    contents,
                });
            }
            Err(error) => return Err(error.into()),
        }
        File::create_new(directory.path().join(READY))?;
        let owner = directory.path().symlink_metadata()?;
        reclaim_abandoned(root, &owner);
        Ok(Self {
            _lease: Some(lease),
            _directory: directory,
            contents,
        })
    }

    pub(super) fn path(&self) -> &Path {
        &self.contents
    }
}

fn lease_options() -> OpenOptions {
    let mut options = OpenOptions::new();
    options.read(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    options
}

fn reclaim_abandoned(root: &Path, owner: &Metadata) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.flatten() {
        let valid_name = entry
            .file_name()
            .to_str()
            .and_then(|name| name.strip_prefix(PREFIX))
            .is_some_and(|suffix| {
                suffix.len() == SUFFIX_LEN
                    && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric())
            });
        if !valid_name
            || !entry
                .metadata()
                .is_ok_and(|metadata| private_directory(&metadata, owner))
        {
            continue;
        }
        let directory = entry.path();
        if !directory
            .join(READY)
            .symlink_metadata()
            .is_ok_and(|metadata| metadata.is_file() && ordinary(&metadata))
        {
            continue;
        }
        let Ok(lease) = lease_options().open(directory.join(LEASE)) else {
            continue;
        };
        if lease
            .metadata()
            .is_ok_and(|metadata| metadata.is_file() && ordinary(&metadata))
            && lease.try_lock().is_ok()
        {
            drop(lease);
            if let Err(error) = fs::remove_dir_all(&directory)
                && error.kind() != io::ErrorKind::NotFound
            {
                tracing::warn!(%error, "could not remove an abandoned session cache");
            }
        }
    }
}

fn ordinary(metadata: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0
    }
    #[cfg(not(windows))]
    {
        !metadata.file_type().is_symlink()
    }
}

fn private_directory(metadata: &Metadata, _owner: &Metadata) -> bool {
    let private = metadata.is_dir() && ordinary(metadata);
    #[cfg(unix)]
    let private = {
        use std::os::unix::fs::MetadataExt;
        private && metadata.uid() == _owner.uid() && metadata.mode() & 0o077 == 0
    };
    private
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_reclaims_abandoned_caches_and_preserves_active_and_unmarked_directories() {
        let root = tempfile::tempdir().unwrap();
        let cache = TemporaryCache::create(root.path()).unwrap();
        let active = TemporaryCache::create(root.path()).unwrap();
        assert!(cache.path().is_dir());
        let TemporaryCache {
            _lease, _directory, ..
        } = cache;
        let abandoned = _directory.keep();
        drop(_lease);

        let unmarked = root.path().join("secure-comms-session-unmarked0000");
        fs::create_dir(&unmarked).unwrap();
        let new_cache = TemporaryCache::create(root.path()).unwrap();
        assert!(!abandoned.exists());
        assert!(active.path().is_dir());
        assert!(new_cache.path().is_dir());
        assert!(unmarked.is_dir());
    }
}
