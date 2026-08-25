//! Minimal, shell-free system-browser launching for desktop hosts.

use anyhow::{Context, Result, bail};
use std::process::Command;

pub(crate) fn open_default_browser(url: &str) -> Result<()> {
    if !valid_browser_bootstrap_url(url) {
        bail!("refusing to open an unexpected browser bootstrap URL");
    }

    for (program, arguments) in browser_commands(url) {
        match Command::new(program).args(&arguments).status() {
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
        vec![("open", vec![url])]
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

    #[test]
    fn browser_launcher_rejects_remote_and_non_bootstrap_urls() {
        assert!(open_default_browser("https://example.com/bootstrap#grant=x").is_err());
        assert!(open_default_browser("http://127.0.0.1:9311/app").is_err());
        assert!(
            open_default_browser(
                "http://127.0.0.1:9311@evil.test/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=browser"
            )
            .is_err()
        );
    }
}
