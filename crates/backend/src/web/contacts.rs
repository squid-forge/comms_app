//! Authenticated local contact-roster persistence.
//!
//! Contacts contain presentation metadata only. They live inside the encrypted
//! application state so an embedded backend's changing loopback port does not
//! strand them in origin-scoped browser storage.

use axum::{Extension, Json, extract::State};
use serde::{Deserialize, Serialize};

use crate::domain::config::{ContactSettings, normalize_contacts};
use crate::domain::state::{AppState, SessionRecord};
use crate::server::boot::AppError;
use crate::transport::settings_protocol::settings_event;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct ContactsUpdate {
    contacts: Vec<ContactSettings>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ContactsResponse {
    contacts: Vec<ContactSettings>,
}

pub(crate) async fn client_contacts(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<ContactsUpdate>,
) -> Result<Json<ContactsResponse>, AppError> {
    let contacts = normalize_contacts(input.contacts).map_err(AppError::bad_request)?;
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, event) = {
        let mut candidate = state.read_inner().clone();
        candidate.settings.contacts = contacts.clone();
        let event = settings_event(&state, &candidate);
        (candidate, event)
    };
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    state.write_inner().settings.contacts = contacts.clone();
    state.broadcast(event);
    Ok(Json(ContactsResponse { contacts }))
}
