//! Minimal, shell-free system-browser launching for desktop hosts.

use anyhow::{Context, Result, bail, ensure};
use std::path::{Path, PathBuf};
use tokio::process::Command;

pub(crate) async fn open_browser(url: &str, executable: Option<&Path>) -> Result<()> {
    if !valid_browser_bootstrap_url(url) {
        bail!("refusing to open an unexpected browser bootstrap URL");
    }

    if let Some(executable) = executable {
        let status = Command::new(executable)
            .env_remove("COMMS_APP_RESTORE_PASSPHRASE")
            .arg(url)
            .status()
            .await
            .context("failed to launch the selected browser")?;
        ensure!(
            status.success(),
            "the selected browser exited with {status}"
        );
        return Ok(());
    }

    for (program, arguments) in browser_commands(url) {
        match Command::new(system_launcher(program)?)
            .env_remove("COMMS_APP_RESTORE_PASSPHRASE")
            .args(&arguments)
            .status()
            .await
        {
            Ok(status) if status.success() => return Ok(()),
            Ok(_) => continue,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(error).with_context(|| format!("failed to start {program}"));
            }
        }
    }
    bail!("no supported default-browser launcher was found")
}

fn system_launcher(program: &str) -> Result<PathBuf> {
    #[cfg(windows)]
    {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .context("Windows system directory is unavailable")?;
        Ok(root.join("System32").join(program))
    }
    #[cfg(not(windows))]
    {
        Ok(PathBuf::from(program))
    }
}

fn valid_browser_bootstrap_url(url: &str) -> bool {
    let Some(loopback) = url.strip_prefix("http://127.0.0.1:") else {
        return false;
    };
    let Some((port, fragment)) = loopback.split_once("/bootstrap#grant=") else {
        return false;
    };
    let Ok(parsed_port) = port.parse::<u16>() else {
        return false;
    };
    if parsed_port == 0 || parsed_port.to_string() != port {
        return false;
    }
    let Some(grant) = fragment.strip_suffix("&runtime=browser") else {
        return false;
    };
    grant.strip_prefix("bootstrap_").is_some_and(|random| {
        (32..=256).contains(&random.len())
            && random
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
    })
}

fn browser_commands(url: &str) -> Vec<(&'static str, Vec<&str>)> {
    #[cfg(target_os = "windows")]
    {
        vec![("rundll32.exe", vec!["url.dll,FileProtocolHandler", url])]
    }
    #[cfg(target_os = "macos")]
    {
        vec![("/usr/bin/open", vec![url])]
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        vec![("xdg-open", vec![url]), ("gio", vec!["open", url])]
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", unix)))]
    {
        let _ = url;
        Vec::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_command_passes_the_bootstrap_as_one_literal_argument() {
        let url = format!(
            "http://127.0.0.1:9311/bootstrap#grant=bootstrap_{}&runtime=browser",
            "a".repeat(40)
        );
        let commands = browser_commands(&url);
        assert!(!commands.is_empty());
        assert!(
            commands
                .iter()
                .all(|(_, args)| args.contains(&url.as_str()))
        );
    }

    #[tokio::test]
    async fn browser_launcher_rejects_remote_and_non_bootstrap_urls() {
        assert!(
            open_browser("https://example.com/bootstrap#grant=x", None)
                .await
                .is_err()
        );
        assert!(
            open_browser("http://127.0.0.1:9311/app", None)
                .await
                .is_err()
        );
        assert!(
            open_browser(
                "http://127.0.0.1:9311@evil.test/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=browser",
                None,
            )
            .await
            .is_err()
        );
    }
}
