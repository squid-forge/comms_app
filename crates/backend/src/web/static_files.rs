use axum::{
    body::Body,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use std::{
    io,
    path::{Component, Path as FsPath, PathBuf},
};
use tokio::fs;

use crate::domain::state::AppState;

pub(crate) async fn static_file(
    State(state): State<AppState>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return (StatusCode::METHOD_NOT_ALLOWED, "method not allowed").into_response();
    }

    if let Some(location) = loopback_redirect_location(&headers, &uri) {
        return (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, location)],
            Body::empty(),
        )
            .into_response();
    }

    let path = uri.path();
    if path == "/" {
        return (
            StatusCode::FOUND,
            [(header::LOCATION, "/app")],
            Body::empty(),
        )
            .into_response();
    }
    let relative = public_relative_path(path);
    // Defence in depth: reject any path component that is not a normal file
    // name (rejects `.`, `..`, root, prefix, and any OS-specific separators
    // the URI parser might pass through). This is stricter than the previous
    // substring `..` check and works uniformly across platforms.
    if relative.is_empty() || !is_safe_relative_path(relative) {
        return (StatusCode::FORBIDDEN, "forbidden").into_response();
    }

    let requested_path = state.public_dir.join(relative);
    // Resolve the complete path, including a symlink in the final component,
    // and read the resolved file. This both enforces containment and avoids a
    // second traversal of the attacker-influenced path after validation.
    let file_path = match canonical_public_file(&state.public_dir, &requested_path).await {
        Ok(path) => path,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return (StatusCode::NOT_FOUND, "not found").into_response();
        }
        Err(_) => return (StatusCode::FORBIDDEN, "forbidden").into_response(),
    };
    match state.read_public_asset(&file_path).await {
        Ok(bytes) => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, content_type(&file_path))],
            bytes,
        )
            .into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "not found").into_response(),
    }
}

fn public_relative_path(path: &str) -> &str {
    let relative = path.trim_start_matches('/');

    if relative.is_empty() {
        "index.html"
    } else {
        relative
    }
}

fn is_safe_relative_path(relative: &str) -> bool {
    !relative
        .split(['/', '\\'])
        .any(|component| component.is_empty() || matches!(component, "." | ".."))
        && FsPath::new(relative)
            .components()
            .all(|component| matches!(component, Component::Normal(_)))
}

async fn canonical_public_file(public_dir: &FsPath, candidate: &FsPath) -> io::Result<PathBuf> {
    let public_canonical = fs::canonicalize(public_dir).await?;
    let candidate_canonical = fs::canonicalize(candidate).await?;
    if !candidate_canonical.starts_with(&public_canonical) {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "static file resolves outside the public directory",
        ));
    }
    Ok(candidate_canonical)
}

fn content_type(path: &FsPath) -> &'static str {
    match path
        .extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
    {
        "html" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "png" => "image/png",
        "svg" => "image/svg+xml",
        _ => "application/octet-stream",
    }
}

// Defence-in-depth for a wildcard Host header. The current connection policy
// refuses wildcard listener addresses and browser middleware requires a
// loopback Host, so normal requests never rely on this redirect. If either
// boundary changes, keep the destination fixed to literal 127.0.0.1 and accept
// only the exact wildcard forms matched below so this cannot become an open
// redirect.
fn loopback_redirect_location(headers: &HeaderMap, uri: &Uri) -> Option<String> {
    let host = headers.get(header::HOST)?.to_str().ok()?.trim();
    let port = wildcard_host_port(host)?;
    let path_and_query = uri
        .path_and_query()
        .map(|value| value.as_str())
        .unwrap_or("/");
    Some(format!("http://127.0.0.1{port}{path_and_query}"))
}

fn wildcard_host_port(host: &str) -> Option<&str> {
    if let Some(rest) = host.strip_prefix("0.0.0.0") {
        return valid_optional_port(rest);
    }
    if let Some(rest) = host.strip_prefix("[::]") {
        return valid_optional_port(rest);
    }
    (host == "::").then_some("")
}

fn valid_optional_port(value: &str) -> Option<&str> {
    if value.is_empty() {
        return Some(value);
    }
    let port = value.strip_prefix(':')?;
    (!port.is_empty() && port.parse::<u16>().is_ok_and(|port| port > 0)).then_some(value)
}

#[cfg(test)]
mod tests {
    use super::{FsPath, content_type, is_safe_relative_path, wildcard_host_port};

    #[test]
    fn png_assets_use_image_content_type() {
        assert_eq!(content_type(FsPath::new("icon.png")), "image/png");
    }

    #[test]
    fn static_paths_require_normal_relative_components() {
        assert!(is_safe_relative_path("assets/app.js"));
        assert!(is_safe_relative_path("third..party.txt"));
        assert!(!is_safe_relative_path("../secret"));
        assert!(!is_safe_relative_path("assets/./app.js"));
        assert!(!is_safe_relative_path("/absolute/app.js"));
    }

    #[test]
    fn wildcard_redirect_ports_are_numeric_and_bounded() {
        assert_eq!(wildcard_host_port("0.0.0.0"), Some(""));
        assert_eq!(wildcard_host_port("0.0.0.0:9311"), Some(":9311"));
        assert_eq!(wildcard_host_port("[::]:9311"), Some(":9311"));
        assert_eq!(wildcard_host_port("0.0.0.0:"), None);
        assert_eq!(wildcard_host_port("0.0.0.0:0"), None);
        assert_eq!(wildcard_host_port("0.0.0.0:invalid"), None);
        assert_eq!(wildcard_host_port("0.0.0.0:65536"), None);
        assert_eq!(wildcard_host_port("0.0.0.0.example"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn final_component_symlinks_cannot_escape_the_public_directory() {
        use super::canonical_public_file;
        use std::{fs as std_fs, os::unix::fs::symlink};

        let root = std::env::temp_dir().join(format!(
            "comms-static-path-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .expect("system clock")
                .as_nanos()
        ));
        let public = root.join("public");
        let outside = root.join("outside.txt");
        std_fs::create_dir_all(&public).expect("create public directory");
        std_fs::write(public.join("inside.txt"), b"inside").expect("write public file");
        std_fs::write(&outside, b"outside").expect("write outside file");
        symlink(&outside, public.join("escape.txt")).expect("create escape symlink");

        assert!(
            canonical_public_file(&public, &public.join("inside.txt"))
                .await
                .is_ok()
        );
        assert!(
            canonical_public_file(&public, &public.join("escape.txt"))
                .await
                .is_err()
        );

        std_fs::remove_dir_all(root).expect("remove test directory");
    }
}
