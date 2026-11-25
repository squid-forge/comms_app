use secure_comms_backend::EmbeddedBackendController;
use std::sync::{Arc, Mutex};
use tauri::{
    Runtime, Url,
    plugin::TauriPlugin,
    webview::{PermissionKind, PermissionResponse},
};

pub fn plugin<R: Runtime>(
    controller: Arc<EmbeddedBackendController>,
    permission_page: Arc<Mutex<Option<Url>>>,
) -> TauriPlugin<R> {
    tauri::plugin::Builder::new("secure-navigation")
        .on_navigation(move |webview, url| {
            if webview.label() != "main" {
                return false;
            }
            let status = controller.status();
            let allowed = navigation_allowed(
                url,
                status
                    .info
                    .as_ref()
                    .map(|backend| backend.base_url.as_str()),
            );
            if allowed && let Ok(mut page) = permission_page.lock() {
                *page = Some(url.clone());
            }
            allowed
        })
        .build()
}

// Keep OS consent for capture; deny unrelated and future WebView capabilities.
// Navigation and CSP separately restrict the content able to make requests.
pub(crate) fn permission_response(
    label: &str,
    page: Option<&Url>,
    backend_base_url: Option<&str>,
    kind: PermissionKind,
) -> PermissionResponse {
    let trusted = label == "main"
        && page
            .zip(backend_base_url)
            .and_then(|(page, backend)| {
                Url::parse(backend)
                    .ok()
                    .map(|backend| same_origin(page, &backend))
            })
            .unwrap_or(false);
    if trusted
        && matches!(
            kind,
            PermissionKind::Camera | PermissionKind::Microphone | PermissionKind::DisplayCapture
        )
    {
        PermissionResponse::Default
    } else {
        PermissionResponse::Deny
    }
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

pub(super) fn is_bundled_origin(url: &Url) -> bool {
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
    use super::{navigation_allowed, permission_response};
    use tauri::Url;
    use tauri::webview::{PermissionKind, PermissionResponse};

    fn url(value: &str) -> Url {
        Url::parse(value).expect("test URL should parse")
    }

    #[test]
    fn capture_keeps_os_consent_only_for_the_bound_main_backend() {
        let backend = "http://127.0.0.1:39111";
        for kind in [
            PermissionKind::Camera,
            PermissionKind::Microphone,
            PermissionKind::DisplayCapture,
        ] {
            assert!(matches!(
                permission_response(
                    "main",
                    Some(&url("http://127.0.0.1:39111/app")),
                    Some(backend),
                    kind
                ),
                PermissionResponse::Default
            ));
            for page in [
                "http://127.0.0.1:39112/app",
                "https://example.test",
                "tauri://localhost",
                "http://user@127.0.0.1:39111/app",
            ] {
                assert!(matches!(
                    permission_response("main", Some(&url(page)), Some(backend), kind),
                    PermissionResponse::Deny
                ));
            }
            assert!(matches!(
                permission_response("other", Some(&url(backend)), Some(backend), kind),
                PermissionResponse::Deny
            ));
            assert!(matches!(
                permission_response("main", None, Some(backend), kind),
                PermissionResponse::Deny
            ));
            assert!(matches!(
                permission_response("main", Some(&url(backend)), None, kind),
                PermissionResponse::Deny
            ));
        }
        for kind in [
            PermissionKind::Midi,
            PermissionKind::MediaKeySystemAccess,
            PermissionKind::Geolocation,
            PermissionKind::ClipboardRead,
            PermissionKind::Other,
        ] {
            assert!(matches!(
                permission_response("main", Some(&url(backend)), Some(backend), kind),
                PermissionResponse::Deny
            ));
        }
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
