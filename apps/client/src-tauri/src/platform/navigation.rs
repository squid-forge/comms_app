use secure_comms_backend::EmbeddedBackendController;
use std::sync::Arc;
use tauri::{Runtime, Url, plugin::TauriPlugin};

pub fn plugin<R: Runtime>(controller: Arc<EmbeddedBackendController>) -> TauriPlugin<R> {
    tauri::plugin::Builder::new("secure-navigation")
        .on_navigation(move |webview, url| {
            if webview.label() != "main" {
                return false;
            }
            let status = controller.status();
            navigation_allowed(
                url,
                status
                    .info
                    .as_ref()
                    .map(|backend| backend.base_url.as_str()),
            )
        })
        .build()
}

fn navigation_allowed(url: &Url, backend_base_url: Option<&str>) -> bool {
    if url.scheme() == "about" && url.path() == "blank" {
        return true;
    }
    if is_bundled_origin(url) {
        return true;
    }
    let Some(backend_base_url) = backend_base_url else {
        return false;
    };
    let Ok(backend) = Url::parse(backend_base_url) else {
        return false;
    };
    same_origin(url, &backend)
}

fn is_bundled_origin(url: &Url) -> bool {
    let host = url.host_str().unwrap_or("").to_ascii_lowercase();
    match url.scheme() {
        "tauri" | "asset" => host.is_empty() || matches!(host.as_str(), "localhost"),
        "http" => host == "tauri.localhost" && url.port_or_known_default() == Some(80),
        "https" => host == "tauri.localhost" && url.port_or_known_default() == Some(443),
        _ => false,
    }
}

pub(super) fn same_origin(left: &Url, right: &Url) -> bool {
    left.scheme() == right.scheme()
        && left.host_str() == right.host_str()
        && left.port_or_known_default() == right.port_or_known_default()
        && left.username().is_empty()
        && left.password().is_none()
}

#[cfg(test)]
mod tests {
    use super::navigation_allowed;
    use tauri::Url;

    fn url(value: &str) -> Url {
        Url::parse(value).expect("test URL should parse")
    }

    #[test]
    fn bundled_startup_and_exact_backend_origin_are_allowed() {
        let backend = "http://127.0.0.1:39111";
        assert!(navigation_allowed(
            &url("tauri://localhost/index.html"),
            None
        ));
        assert!(navigation_allowed(
            &url("http://tauri.localhost/index.html"),
            None
        ));
        assert!(navigation_allowed(
            &url("http://127.0.0.1:39111/bootstrap#grant=secret"),
            Some(backend)
        ));
        assert!(navigation_allowed(
            &url("http://127.0.0.1:39111/app"),
            Some(backend)
        ));
    }

    #[test]
    fn another_loopback_service_and_remote_origins_are_blocked() {
        let backend = "http://127.0.0.1:39111";
        assert!(!navigation_allowed(
            &url("http://127.0.0.1:39112/app"),
            Some(backend)
        ));
        assert!(!navigation_allowed(
            &url("http://localhost:39111/app"),
            Some(backend)
        ));
        assert!(!navigation_allowed(
            &url("http://tauri.localhost:39111/app"),
            Some(backend)
        ));
        assert!(!navigation_allowed(
            &url("https://example.test/app"),
            Some(backend)
        ));
        assert!(!navigation_allowed(
            &url("javascript:alert(1)"),
            Some(backend)
        ));
    }
}
