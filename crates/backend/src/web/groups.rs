use axum::{Extension, Json, extract::State};
use serde::{Deserialize, Serialize};

use crate::{
    domain::{
        groups::Group,
        state::{AppState, SessionRecord},
    },
    server::boot::AppError,
    support::util::token,
};

const MAX_GROUPS: usize = 128;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateGroup {
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroupSummary {
    group_id: String,
    name: String,
    channels: Vec<String>,
}

impl From<&Group> for GroupSummary {
    fn from(group: &Group) -> Self {
        Self {
            group_id: group.group_id.clone(),
            name: group.name.clone(),
            channels: group
                .channels
                .iter()
                .map(|channel| channel.name.clone())
                .collect(),
        }
    }
}

pub(crate) async fn list(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Json<Vec<GroupSummary>> {
    Json(
        state
            .read_inner()
            .groups
            .iter()
            .filter(|group| !group.dissolved)
            .map(GroupSummary::from)
            .collect(),
    )
}

pub(crate) async fn create(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<CreateGroup>,
) -> Result<Json<GroupSummary>, AppError> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 || name.chars().any(char::is_control) {
        return Err(AppError::bad_request(
            "Enter a group name of 1 to 80 characters.",
        ));
    }

    let _mutation = state.persistent_mutation_lock.lock().await;
    let mut candidate = state.read_inner().clone();
    if let Some(group) = candidate
        .groups
        .iter()
        .find(|group| !group.dissolved && group.name == name)
    {
        return Ok(Json(GroupSummary::from(group)));
    }
    if candidate.groups.len() >= MAX_GROUPS {
        return Err(AppError::bad_request(
            "This profile has reached the group limit.",
        ));
    }

    let group = Group::create(
        token("group", 24),
        name,
        candidate.identity_keypair.public_identity().fingerprint,
        &candidate.client_identity.display_name,
    );
    let response = GroupSummary::from(&group);
    candidate.groups.push(group);
    state
        .persist_snapshot(&candidate)
        .await
        .map_err(|error| AppError::internal(error.to_string()))?;
    state.write_inner().groups = candidate.groups;
    Ok(Json(response))
}
