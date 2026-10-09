use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use std::{
    fs::OpenOptions,
    io::{self, Write as IoWrite},
    net::{Ipv4Addr, SocketAddr},
    path::Path as FsPath,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

#[cfg(unix)]
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;

#[cfg(windows)]
const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;

pub(crate) fn safe_file_label(value: &str) -> String {
    let mut label = String::new();
    let mut last_dash = false;
    for character in value.trim().chars() {
        let next = if character.is_ascii_alphanumeric() {
            character.to_ascii_lowercase()
        } else if matches!(character, '-' | '_' | '.') {
            character
        } else {
            '-'
        };
        if next == '-' {
            if last_dash {
                continue;
            }
            last_dash = true;
        } else {
            last_dash = false;
        }
        label.push(next);
        if label.len() >= 96 {
            break;
        }
    }

    let label = label.trim_matches(['-', '.', '_']).to_string();
    if label.is_empty() {
        "instance".to_string()
    } else {
        label
    }
}

pub(crate) fn token(prefix: &str, approx_bytes: usize) -> String {
    let mut raw = vec![0u8; approx_bytes];
    fill_random(&mut raw);
    format!("{prefix}_{}", URL_SAFE_NO_PAD.encode(&raw))
}

pub(crate) fn scoped_cookie_name(prefix: &str, instance_id: &str) -> String {
    let suffix = instance_id
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(12)
        .collect::<String>();
    format!(
        "{prefix}_{}",
        if suffix.is_empty() {
            "instance"
        } else {
            &suffix
        }
    )
}

pub(crate) fn secure_create_dir_all(path: &FsPath) -> io::Result<()> {
    #[cfg(unix)]
    {
        let mut builder = std::fs::DirBuilder::new();
        // Create with 0o700 from the start so the directory is never briefly
        // world-readable between create and chmod (no chmod-after-create window).
        builder.recursive(true).mode(0o700);
        builder.create(path)?;
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(path)?;
    }
    secure_dir_permissions(path)
}

pub(crate) fn secure_write_file(path: &FsPath, body: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        secure_create_dir_all(parent)?;
    }
    reject_non_regular_destination(path)?;
    let mut options = OpenOptions::new();
    options.create(true).truncate(true).write(true);
    #[cfg(unix)]
    {
        options.mode(0o600).custom_flags(libc::O_NOFOLLOW);
    }
    #[cfg(windows)]
    {
        // Open the reparse point itself instead of following it. The descriptor
        // metadata check below then rejects symbolic links and other non-files.
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(path)?;
    let metadata = file.metadata()?;
    if metadata.file_type().is_symlink() || !metadata.is_file() {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "secure output destination is not a regular file",
        ));
    }
    #[cfg(unix)]
    file.set_permissions(std::fs::Permissions::from_mode(0o600))?;
    file.write_all(body)?;
    file.sync_all()?;
    #[cfg(not(unix))]
    secure_file_permissions(path)?;
    Ok(())
}

fn reject_non_regular_destination(path: &FsPath) -> io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() || !metadata.is_file() => {
            Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "secure output destination is not a regular file",
            ))
        }
        Ok(_) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

pub(crate) fn secure_write_file_atomic(path: &FsPath, body: &[u8]) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no parent"))?;
    secure_create_dir_all(parent)?;
    let file_name = path
        .file_name()
        .and_then(|value| value.to_str())
        .unwrap_or("secure-state");
    let temporary = parent.join(format!(".{file_name}.{}.tmp", random_id("write")));
    let write_result = secure_write_file(&temporary, body);
    if let Err(error) = write_result {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    if let Err(error) = secure_commit_file_atomic(&temporary, path) {
        let _ = std::fs::remove_file(&temporary);
        return Err(error);
    }
    Ok(())
}

pub(crate) fn secure_commit_file_atomic(temporary: &FsPath, path: &FsPath) -> io::Result<()> {
    let parent = path
        .parent()
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "file path has no parent"))?;
    if temporary.parent() != Some(parent) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "temporary file must be beside its destination",
        ));
    }
    // Replace the existing destination directly on Unix and Windows. Moving
    // it aside first creates a crash window that hides an encrypted profile.
    std::fs::rename(temporary, path)?;
    secure_file_permissions(path)?;
    if let Ok(directory) = std::fs::File::open(parent) {
        let _ = directory.sync_all();
    }
    Ok(())
}

#[cfg(unix)]
fn secure_dir_permissions(path: &FsPath) -> io::Result<()> {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))
}

#[cfg(not(unix))]
fn secure_dir_permissions(_path: &FsPath) -> io::Result<()> {
    Ok(())
}

#[cfg(unix)]
fn secure_file_permissions(path: &FsPath) -> io::Result<()> {
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
}

#[cfg(not(unix))]
fn secure_file_permissions(_path: &FsPath) -> io::Result<()> {
    Ok(())
}

pub(crate) fn random_key_32() -> [u8; 32] {
    let mut output = [0u8; 32];
    fill_random(&mut output);
    output
}

pub(crate) fn now() -> String {
    format_time(OffsetDateTime::now_utc())
}

pub(crate) fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

pub(crate) fn unb64(value: &str) -> Result<Vec<u8>, String> {
    URL_SAFE_NO_PAD
        .decode(value.as_bytes())
        .map_err(|_| "invalid base64url value".to_string())
}

pub(crate) fn random_nonce() -> [u8; 12] {
    let mut nonce = [0u8; 12];
    fill_random(&mut nonce);
    nonce
}

pub(crate) fn random_id(prefix: &str) -> String {
    let mut bytes = [0u8; 16];
    fill_random(&mut bytes);
    format!("{prefix}-{}", URL_SAFE_NO_PAD.encode(bytes))
}

fn fill_random(bytes: &mut [u8]) {
    if getrandom::fill(bytes).is_err() {
        // Continuing without operating-system randomness would compromise every
        // generated session, pairing, nonce, and storage key. This is a fatal
        // process invariant, so terminate without attempting a weak fallback.
        tracing::error!("operating-system randomness is unavailable");
        std::process::abort();
    }
}

pub(crate) fn capped(value: &str, max_chars: usize) -> String {
    value.trim().chars().take(max_chars).collect()
}

pub(crate) fn random_display_name(instance_id: &str) -> String {
    let adjectives = [
        "North", "Bright", "Quiet", "Local", "Rapid", "Clear", "Signal", "Private",
    ];
    let nouns = [
        "Node", "Share", "Client", "Desk", "Relay", "Screen", "Stream", "Peer",
    ];
    let seed = instance_id
        .bytes()
        .fold(0usize, |total, byte| total + byte as usize);
    let suffix = instance_id
        .rsplit('_')
        .next()
        .unwrap_or(instance_id)
        .chars()
        .take(4)
        .collect::<String>();
    format!(
        "{} {} {}",
        adjectives[seed % adjectives.len()],
        nouns[(seed >> 3) % nouns.len()],
        suffix
    )
}

pub(crate) fn format_time(value: OffsetDateTime) -> String {
    value
        .format(&Rfc3339)
        .unwrap_or_else(|_| value.unix_timestamp().to_string())
}

pub(crate) fn server_urls(bind_addr: SocketAddr) -> Vec<String> {
    if !bind_addr.ip().is_unspecified() {
        return vec![format!("http://{}", bind_addr)];
    }

    vec![format!(
        "http://{}:{}",
        Ipv4Addr::LOCALHOST,
        bind_addr.port()
    )]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn atomic_commit_replaces_existing_state_and_preserves_it_on_failure() {
        let root = std::env::temp_dir().join(random_id("atomic-replace-test"));
        secure_create_dir_all(&root).unwrap();
        let state = root.join("state.bin");
        let temporary = root.join("state.tmp");
        secure_write_file(&state, b"previous encrypted state").unwrap();
        secure_write_file(&temporary, b"next encrypted state").unwrap();
        secure_commit_file_atomic(&temporary, &state).unwrap();
        assert_eq!(std::fs::read(&state).unwrap(), b"next encrypted state");
        assert!(!temporary.exists());
        assert!(secure_commit_file_atomic(&temporary, &state).is_err());
        assert_eq!(std::fs::read(&state).unwrap(), b"next encrypted state");
        let foreign_temporary = root.join("elsewhere/state.tmp");
        assert!(secure_commit_file_atomic(&foreign_temporary, &state).is_err());
        assert_eq!(std::fs::read(&state).unwrap(), b"next encrypted state");
        std::fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn secure_write_file_rejects_symlink_without_touching_target() {
        let root = std::env::temp_dir().join(random_id("secure-write-symlink-test"));
        std::fs::create_dir_all(&root).unwrap();
        let target = root.join("keep.txt");
        let link = root.join("diagnostic.json");
        std::fs::write(&target, b"keep me").unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();

        assert!(secure_write_file(&link, b"replace me").is_err());
        assert_eq!(std::fs::read(&target).unwrap(), b"keep me");

        std::fs::remove_dir_all(root).unwrap();
    }
}
