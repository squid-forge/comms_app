use std::{collections::HashSet, sync::Mutex, time::Duration};

use axum::{
    Extension, Json,
    extract::{Path, State},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use time::OffsetDateTime;
use zeroize::Zeroizing;

use crate::{
    applets::crypto,
    domain::state::{AppState, SessionRecord},
    server::boot::AppError,
    support::util::token,
};

pub(crate) const QUERY: &str = "contact_status_query";
const LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_BYTES: usize = 1024 * 1024;
const MAX_ENCODED: usize = MAX_BYTES.div_ceil(3) * 4;
pub(crate) const MAX_JSON: usize = MAX_ENCODED + 16 * 1024;

#[derive(Default)]
pub(crate) struct StatusSlot(Mutex<Option<PublishedStatus>>);

struct PublishedStatus {
    media: Media,
    audience: HashSet<String>,
    expiry: tokio::task::AbortHandle,
}

impl Drop for PublishedStatus {
    fn drop(&mut self) {
        self.expiry.abort();
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Publish {
    mime_type: String,
    data: Zeroizing<String>,
    audience: Option<Vec<String>>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Media {
    id: String,
    mime_type: String,
    data: Zeroizing<String>,
    expires_at: i64,
}

fn valid_media(mime: &str, data: &str) -> bool {
    matches!(
        mime,
        "image/jpeg" | "image/png" | "image/webp" | "image/gif" | "video/mp4" | "video/webm"
    ) && data.len() <= MAX_ENCODED
        && STANDARD
            .decode(data)
            .is_ok_and(|bytes| (1..=MAX_BYTES).contains(&bytes.len()))
}

fn now() -> i64 {
    OffsetDateTime::now_utc().unix_timestamp()
}

fn unavailable() -> AppError {
    AppError::peer_unavailable(
        "This contact's status is unavailable. Their app may be offline or need an update.",
    )
}

fn lock(slot: &StatusSlot) -> Result<std::sync::MutexGuard<'_, Option<PublishedStatus>>, AppError> {
    slot.0
        .lock()
        .map_err(|_| AppError::internal("status storage is unavailable"))
}

pub(crate) async fn own(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
) -> Result<Json<Value>, AppError> {
    let status = lock(&state.contact_status)?;
    Ok(Json(
        json!({ "expiresAt": status.as_ref().map(|s| s.media.expires_at).filter(|expiry| *expiry > now()) }),
    ))
}

pub(crate) async fn publish(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
    Json(input): Json<Publish>,
) -> Result<Json<Value>, AppError> {
    if !valid_media(&input.mime_type, &input.data) {
        return Err(AppError::bad_request(
            "Choose a supported image or video up to 1 MiB.",
        ));
    }
    let audience = {
        let inner = state.read_inner();
        let contacts = inner
            .settings
            .contacts
            .iter()
            .filter_map(|contact| {
                let peer = inner.relationships.get(&contact.relationship_id)?;
                (peer.verified && inner.allowed_pairing_ids.contains(&peer.pairing_id))
                    .then_some((contact.relationship_id.as_str(), peer.pairing_id.as_str()))
            })
            .collect::<std::collections::HashMap<_, _>>();
        match input.audience {
            Some(selected) if !selected.is_empty() && selected.len() <= contacts.len() => selected
                .iter()
                .map(|id| {
                    contacts
                        .get(id.as_str())
                        .map(|pairing| pairing.to_string())
                        .ok_or_else(|| AppError::bad_request("Choose verified contacts only."))
                })
                .collect::<Result<HashSet<_>, _>>()?,
            Some(_) => {
                return Err(AppError::bad_request(
                    "Choose at least one verified contact.",
                ));
            }
            None => contacts
                .values()
                .map(|pairing| pairing.to_string())
                .collect(),
        }
    };
    if audience.is_empty() {
        return Err(AppError::bad_request(
            "Verify a contact before sharing a status.",
        ));
    }
    let expires_at = now() + LIFETIME.as_secs() as i64;
    let media = Media {
        id: token("status", 18),
        mime_type: input.mime_type,
        data: input.data,
        expires_at,
    };
    let weak = std::sync::Arc::downgrade(&state.contact_status);
    let id = media.id.clone();
    let mut slot = lock(&state.contact_status)?;
    let expiry = tokio::spawn(async move {
        tokio::time::sleep(LIFETIME).await;
        if let Some(slot) = weak.upgrade()
            && let Ok(mut status) = slot.0.lock()
            && status.as_ref().is_some_and(|s| s.media.id == id)
        {
            *status = None;
        }
    })
    .abort_handle();
    *slot = Some(PublishedStatus {
        media,
        audience,
        expiry,
    });
    Ok(Json(json!({ "expiresAt": expires_at })))
}

pub(crate) async fn remove(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
) -> Result<Json<Value>, AppError> {
    *lock(&state.contact_status)? = None;
    Ok(Json(json!({ "expiresAt": null })))
}

pub(crate) fn canonical_query(payload: &Value) -> Result<Value, AppError> {
    if !payload.as_object().is_some_and(|fields| fields.len() == 2) {
        return Err(AppError::bad_request("Invalid status request."));
    }
    let nonce = payload["nonce"]
        .as_str()
        .filter(|value| crate::applets::chat::valid_reference(value, 160))
        .ok_or_else(|| AppError::bad_request("Invalid status request."))?;
    Ok(json!({ "kind": QUERY, "nonce": nonce }))
}

pub(crate) fn reply(
    state: &AppState,
    pairing_id: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let nonce = payload["nonce"]
        .as_str()
        .ok_or_else(|| AppError::bad_request("Invalid status request."))?;
    let (secret, client, display) = {
        let inner = state.read_inner();
        if !inner.allowed_pairing_ids.contains(pairing_id)
            || !inner
                .relationships
                .values()
                .any(|peer| peer.pairing_id == pairing_id && peer.verified)
        {
            return Err(unavailable());
        }
        let pairing = inner.pairings.get(pairing_id).ok_or_else(unavailable)?;
        (
            pairing.secret_owned(),
            inner.client_identity.client_id.clone(),
            inner.client_identity.display_name.clone(),
        )
    };
    let body = {
        let status = lock(&state.contact_status)?;
        let visible = status
            .as_ref()
            .filter(|s| s.media.expires_at > now() && s.audience.contains(pairing_id));
        json!({ "nonce": nonce, "status": visible.map(|s| &s.media) })
    };
    let encrypted = crypto::encrypt_payload(pairing_id, &secret, &client, &display, body)
        .map_err(AppError::internal)?;
    Ok(json!({ "accepted": true, "statusReply": encrypted }))
}

pub(crate) async fn contact(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
    Path(relationship): Path<String>,
) -> Result<Json<Value>, AppError> {
    let (id, addr, secret, client, display) = {
        let inner = state.read_inner();
        let peer = inner
            .relationships
            .get(&relationship)
            .filter(|peer| peer.verified && inner.allowed_pairing_ids.contains(&peer.pairing_id))
            .ok_or_else(unavailable)?;
        let pairing = inner
            .pairings
            .get(&peer.pairing_id)
            .ok_or_else(unavailable)?;
        (
            peer.pairing_id.clone(),
            peer.capsule_addr.clone(),
            pairing.secret_owned(),
            inner.client_identity.client_id.clone(),
            inner.client_identity.display_name.clone(),
        )
    };
    let nonce = token("status", 18);
    let envelope = crypto::encrypt_payload(
        &id,
        &secret,
        &client,
        &display,
        json!({ "kind": QUERY, "nonce": nonce }),
    )
    .map_err(AppError::internal)?;
    let request = json!({ "pairingId": id, "envelope": envelope });
    let response = tokio::time::timeout(
        Duration::from_secs(12),
        state.capsule.send_json(&addr, &request),
    )
    .await
    .map_err(|_| unavailable())?
    .map_err(|_| unavailable())?;
    let reply = &response["statusReply"];
    if reply["pairingId"].as_str() != Some(id.as_str()) {
        return Err(unavailable());
    }
    let decoded = crypto::decrypt_payload(&secret, reply).map_err(|_| unavailable())?;
    if decoded["nonce"].as_str() != Some(nonce.as_str()) {
        return Err(unavailable());
    }
    let media: Option<Media> =
        serde_json::from_value(decoded["status"].clone()).map_err(|_| unavailable())?;
    let media = media.filter(|media| {
        media.expires_at > now()
            && media.expires_at <= now() + LIFETIME.as_secs() as i64 + 300
            && valid_media(&media.mime_type, &media.data)
    });
    let inner = state.read_inner();
    if !inner.allowed_pairing_ids.contains(&id)
        || !inner
            .relationships
            .get(&relationship)
            .is_some_and(|peer| peer.verified && peer.pairing_id == id)
    {
        return Err(unavailable());
    }
    Ok(Json(json!({ "status": media })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        domain::config::ContactSettings,
        transport::peer_ingress::start_capsule_accept_loop,
        web::outbound_consent::tests::{fixture, link},
    };

    #[tokio::test]
    async fn verified_contact_reads_only_a_shared_unexpired_status() {
        let root = tempfile::tempdir().unwrap();
        let (publisher, viewer) = tokio::join!(
            fixture(root.path(), "status-publisher"),
            fixture(root.path(), "status-viewer")
        );
        let publisher_session = link(&publisher, &viewer);
        let viewer_session = link(&viewer, &publisher);
        {
            let mut inner = publisher.write_inner();
            let pairing_id = inner.settings.peer.pairing_id.clone();
            inner.settings.contacts.push(ContactSettings {
                relationship_id: "contact".into(),
                pairing_id,
                nickname: "Viewer".into(),
                verified: true,
                last_seen_at: String::new(),
                label: String::new(),
            });
        }
        let ingress = start_capsule_accept_loop(publisher.clone());
        let read = || {
            contact(
                State(viewer.clone()),
                Extension(viewer_session.clone()),
                Path("contact".into()),
            )
        };
        let share = |audience| {
            publish(
                State(publisher.clone()),
                Extension(publisher_session.clone()),
                Json(Publish {
                    mime_type: "image/png".into(),
                    data: Zeroizing::new(STANDARD.encode(vec![12; MAX_BYTES])),
                    audience,
                }),
            )
        };
        assert!(read().await.unwrap().0["status"].is_null());
        assert!(share(Some(vec!["unknown".into()])).await.is_err());
        for audience in [Some(vec!["contact".into()]), None] {
            assert!(share(audience).await.unwrap().0["expiresAt"].is_number());
            let Json(value) = read().await.unwrap();
            assert_eq!(value["status"]["mimeType"], "image/png");
            assert_eq!(value["status"]["data"].as_str().unwrap().len(), MAX_ENCODED);
        }
        let audience = {
            let mut slot = lock(&publisher.contact_status).unwrap();
            let published = slot.as_mut().unwrap();
            std::mem::take(&mut published.audience)
        };
        assert!(read().await.unwrap().0["status"].is_null());
        {
            let mut slot = lock(&publisher.contact_status).unwrap();
            let published = slot.as_mut().unwrap();
            published.audience = audience;
            published.media.expires_at = now() - 1;
        }
        assert!(read().await.unwrap().0["status"].is_null());
        assert!(
            remove(State(publisher.clone()), Extension(publisher_session))
                .await
                .unwrap()
                .0["expiresAt"]
                .is_null()
        );
        assert!(lock(&publisher.contact_status).unwrap().is_none());
        publisher.capsule.close().await;
        viewer.capsule.close().await;
        ingress.await.unwrap();
    }
}
