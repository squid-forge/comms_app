//! Authenticated loopback access to the saved session and its text history.

use std::{path::Path, sync::Arc};

use axum::{
    Extension, Json,
    extract::{Query, State},
};
use serde::{Deserialize, Serialize};

use crate::{
    domain::{
        identity::IdentityKeypair,
        state::{AppState, SessionRecord},
        state_store::checkpoint::{
            self, ArchivedMessage, Checkpoint, CheckpointSummary, HistorySelection,
            LoadedCheckpoint,
        },
    },
    server::boot::AppError,
    support::passphrase::Passphrase,
};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SaveInput {
    history: HistorySelection,
    pairing_id: Option<String>,
    expected_revision: String,
    /// Optional passphrase sealing the saved identity and history.
    passphrase: Option<Passphrase>,
    #[serde(default)]
    allow_protection_removal: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Summary {
    available: bool,
    replacement_revision: String,
    replacement_passphrase_protected: bool,
    history_available: bool,
    checkpoint: Option<CheckpointSummary>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct HistoryQuery {
    revision: String,
    contact: usize,
    before: Option<usize>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct HistoryPage {
    messages: Vec<ArchivedMessage>,
    next_before: Option<usize>,
}

pub(crate) async fn summary(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
) -> Result<Json<Summary>, AppError> {
    let Some(directory) = state.checkpoint_directory() else {
        return Ok(Json(Summary {
            available: false,
            replacement_revision: String::new(),
            replacement_passphrase_protected: false,
            history_available: false,
            checkpoint: None,
        }));
    };
    let _gate = state.checkpoint_lock.try_lock().map_err(|_| busy())?;
    let archived = load_current(&state, directory).await?;
    Ok(Json(archive_summary(
        archived.as_ref().map(|loaded| &loaded.checkpoint),
        &state.read_inner().identity_keypair,
    )))
}

pub(crate) async fn save(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
    Json(input): Json<SaveInput>,
) -> Result<Json<Summary>, AppError> {
    let directory = state.checkpoint_directory().ok_or_else(unavailable)?;
    let _gate = state.checkpoint_lock.try_lock().map_err(|_| busy())?;
    let checkpoint = {
        let inner = state.read_inner();
        if input
            .pairing_id
            .as_ref()
            .is_some_and(|expected| *expected != inner.settings.peer.pairing_id)
        {
            return Err(AppError::bad_request(
                "the active conversation changed before saving history",
            ));
        }
        if input.history == HistorySelection::Active && !inner.settings.peer.verified {
            return Err(AppError::bad_request(
                "select a verified contact before saving history",
            ));
        }
        Checkpoint::capture(&inner, input.history)
    }
    .ok_or_else(|| {
        AppError::bad_request(
            "the selected history is too large; choose a smaller history selection",
        )
    })?;
    let checkpoint = tokio::task::spawn_blocking(move || {
        checkpoint::protect_saved(
            checkpoint,
            input.passphrase.as_ref().map(Passphrase::as_str),
        )
    })
    .await
    .map_err(|_| AppError::internal("checkpoint protection stopped"))?
    .map_err(|error| AppError::bad_request(error.to_string()))?;
    let checkpoint = checkpoint::save(
        directory,
        checkpoint,
        input.expected_revision,
        input.allow_protection_removal,
    )
    .await
    .map_err(checkpoint_error)?;
    state
        .checkpoint_cache
        .lock()
        .unwrap_or_else(|guard| guard.into_inner())
        .take();
    Ok(Json(Summary {
        available: true,
        replacement_revision: checkpoint.revision.clone(),
        replacement_passphrase_protected: checkpoint.passphrase_protected,
        history_available: !checkpoint.passphrase_protected,
        checkpoint: Some(checkpoint),
    }))
}

pub(crate) async fn history(
    State(state): State<AppState>,
    Extension(_): Extension<SessionRecord>,
    Query(query): Query<HistoryQuery>,
) -> Result<Json<HistoryPage>, AppError> {
    let directory = state.checkpoint_directory().ok_or_else(unavailable)?;
    let _gate = state.checkpoint_lock.try_lock().map_err(|_| busy())?;
    let checkpoint = load_current(&state, directory)
        .await?
        .ok_or_else(|| AppError::bad_request("no saved session was found"))?;
    Ok(Json(archive_page(
        &checkpoint.checkpoint,
        &state.read_inner().identity_keypair,
        &query,
    )?))
}

async fn load_current(
    state: &AppState,
    directory: &Path,
) -> Result<Option<Arc<LoadedCheckpoint>>, AppError> {
    let cached = state
        .checkpoint_cache
        .lock()
        .unwrap_or_else(|guard| guard.into_inner())
        .clone();
    let checkpoint = checkpoint::load_for_history(directory, cached)
        .await
        .map_err(checkpoint_error)?;
    *state
        .checkpoint_cache
        .lock()
        .unwrap_or_else(|guard| guard.into_inner()) = checkpoint.clone();
    Ok(checkpoint)
}

fn archive_summary(archived: Option<&Checkpoint>, identity: &IdentityKeypair) -> Summary {
    let replacement_revision = archived.map_or_else(String::new, |checkpoint| {
        checkpoint.summary.revision.clone()
    });
    let replacement_passphrase_protected =
        archived.is_some_and(|checkpoint| checkpoint.summary.passphrase_protected);
    let owned = archived.filter(|checkpoint| checkpoint.belongs_to(identity));
    Summary {
        available: true,
        replacement_revision,
        replacement_passphrase_protected,
        history_available: owned.is_some_and(|checkpoint| !checkpoint.is_sealed()),
        checkpoint: owned.map(|checkpoint| checkpoint.summary.clone()),
    }
}

fn archive_page(
    checkpoint: &Checkpoint,
    identity: &IdentityKeypair,
    query: &HistoryQuery,
) -> Result<HistoryPage, AppError> {
    if !checkpoint.belongs_to(identity) {
        return Err(AppError::forbidden(
            "restore the saved session before viewing its history",
        ));
    }
    if checkpoint.is_sealed() {
        return Err(AppError::forbidden(
            "restore the saved session with its passphrase before viewing history",
        ));
    }
    let (messages, next_before) = checkpoint
        .page(&query.revision, query.contact, query.before)
        .ok_or_else(|| {
            AppError::bad_request("the saved session or history position has changed")
        })?;
    Ok(HistoryPage {
        messages: messages.to_vec(),
        next_before,
    })
}

fn busy() -> AppError {
    AppError::too_many_requests("a checkpoint operation is already in progress")
}

fn unavailable() -> AppError {
    AppError::bad_request("session checkpoints require a temporary session")
}

fn checkpoint_error(error: anyhow::Error) -> AppError {
    if error.is::<checkpoint::CheckpointChanged>()
        || error.is::<checkpoint::ProtectionRemovalRequired>()
    {
        return AppError::bad_request(error.to_string());
    }
    tracing::warn!(%error, "checkpoint operation failed");
    AppError::bad_request(
        "the checkpoint could not be opened or saved; check the OS credential store and available disk space",
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::state::InnerState;
    use axum::{http::StatusCode, response::IntoResponse};

    #[test]
    fn fresh_session_can_confirm_replacement_but_cannot_read_the_archive() {
        let owner = InnerState::new(Default::default());
        let fresh = InnerState::new(Default::default());
        let archived = Checkpoint::capture(&owner, HistorySelection::None).unwrap();
        let query = HistoryQuery {
            revision: archived.summary.revision.clone(),
            contact: 0,
            before: None,
        };
        let result = archive_page(&archived, &fresh.identity_keypair, &query);
        let Err(error) = result else {
            panic!("unrelated session received saved history");
        };
        assert_eq!(error.into_response().status(), StatusCode::FORBIDDEN);
        let summary = archive_summary(Some(&archived), &fresh.identity_keypair);
        assert!(summary.checkpoint.is_none());
        assert!(!summary.history_available);
        assert_eq!(summary.replacement_revision, query.revision);

        let archived = Checkpoint::capture(&owner, HistorySelection::None).unwrap();
        let mut restored = InnerState::new(Default::default());
        archived.restore_identity(&mut restored).unwrap();
        let summary = archive_summary(Some(&archived), &restored.identity_keypair);
        assert!(summary.checkpoint.is_some());
        assert!(summary.history_available);
    }

    #[test]
    fn restored_protected_history_is_readable_and_still_requires_protection_to_replace() {
        let owner = InnerState::new(Default::default());
        let passphrase = "test passphrase";
        let sealed = Checkpoint::capture(&owner, HistorySelection::None)
            .unwrap()
            .protect(passphrase)
            .unwrap();
        let summary = archive_summary(Some(&sealed), &owner.identity_keypair);
        assert!(!summary.history_available);
        assert!(summary.replacement_passphrase_protected);

        let unlocked = sealed.unlocked(Some(passphrase)).unwrap();
        let summary = archive_summary(Some(&unlocked), &owner.identity_keypair);
        assert!(summary.history_available);
        assert!(summary.replacement_passphrase_protected);
    }
}
