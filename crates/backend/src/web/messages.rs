//! Client messaging HTTP handlers: outbound chat, reply-to, delete-for-both,
//! file-delete-for-both, and file-note attachment.
//!
//! Extracted from `web/handlers.rs` so the web layer has room for the delete
//! flow without growing the handlers module past its size ceiling.

use axum::{
    Extension, Json,
    extract::{Path, State},
};
use serde_json::{Value, json};
use time::OffsetDateTime;
use tracing::{debug, warn};

use crate::applets;
use crate::applets::chat::ChatInput;
use crate::domain::durable_commit::persist_before_commit;
use crate::domain::state::*;
use crate::domain::storage::*;
use crate::server::boot::AppError;
use crate::support::util::*;
use crate::transport::peer::{send_payload_to_expected_peer, send_payload_to_peer};
use crate::transport::settings_protocol::push_peer_message_locked;
use crate::web::responses::*;

pub(crate) async fn client_message(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Json(input): Json<ChatInput>,
) -> Result<Json<MessageSendResponse>, AppError> {
    let body = clean_text(&input.body, 20_000)?;
    let reply_to = input.reply_to.trim().to_string();
    if !reply_to.is_empty()
        && !applets::chat::valid_reference(&reply_to, applets::chat::REPLY_TO_MAX_CHARS)
    {
        return Err(AppError::bad_request("invalid chat reply target"));
    }
    let client_message_id = input.client_message_id.trim().to_string();
    if !client_message_id.is_empty()
        && !applets::chat::valid_reference(&client_message_id, applets::chat::REPLY_TO_MAX_CHARS)
    {
        return Err(AppError::bad_request("invalid client message id"));
    }
    debug!(message_bytes = body.len(), "client chat send requested");
    let payload_value = applets::chat::payload_with_reply_and_client_id(
        body.clone(),
        if reply_to.is_empty() {
            None
        } else {
            Some(reply_to.as_str())
        },
        if client_message_id.is_empty() {
            None
        } else {
            Some(client_message_id.as_str())
        },
    );
    let delivery = send_payload_to_peer(&state, payload_value.clone()).await?;
    let delivered_pairing_id = delivery.pairing_id.clone();
    let mut response = MessageSendResponse {
        delivery,
        message: None,
        persisted: None,
        persistence_warning: None,
    };
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, message_entry) = {
        let inner = state.read_inner();
        let Some(pairing) = inner.pairings.get(&delivered_pairing_id) else {
            warn!(pairing_id = %delivered_pairing_id, "peer accepted chat message after the relationship was removed; skipping local history entry");
            response.persistence_warning =
                Some("The message was delivered before the contact was removed.".to_string());
            return Ok(Json(response));
        };
        // Use the envelope id the peer assigned as the local message id so a
        // later delete-for-both-parties addresses the same message on both
        // devices. A defensive local token is kept for the (impossible in
        // practice) case the send response lacks an envelope id.
        let message_id = response
            .delivery
            .envelope_id
            .clone()
            .filter(|value| !value.is_empty())
            .unwrap_or_else(|| token("msg", 18));
        let entry = PeerMessageEntry {
            message_id,
            direction: "sent".to_string(),
            received_at: format_time(OffsetDateTime::now_utc()),
            pairing_id: pairing.pairing_id.clone(),
            from_peer_id: inner.client_identity.client_id.clone(),
            from_display_name: inner.client_identity.display_name.clone(),
            payload: payload_value,
        };
        let candidate = (!state.is_temporary_profile()).then(|| inner.clone());
        (candidate, entry)
    };
    let persisted = if let Some(mut candidate) = candidate {
        push_peer_message_locked(&mut candidate, message_entry.clone());
        match persist_before_commit(state.persist_snapshot(&candidate), || {
            if let Some(messages) = candidate.peer_messages.get(&delivered_pairing_id) {
                let mut inner = state.write_inner();
                inner
                    .peer_messages
                    .insert(delivered_pairing_id.clone(), messages.clone());
                if candidate.history_trimmed.contains(&delivered_pairing_id) {
                    inner.history_trimmed.insert(delivered_pairing_id.clone());
                }
            }
        })
        .await
        {
            Ok(()) => true,
            Err(error) => {
                warn!(error = %error, message_id = %message_entry.message_id, "peer accepted chat message but local history persistence failed");
                response.persistence_warning = Some(
                "The message was delivered, but it could not be saved in this device’s history."
                    .to_string(),
            );
                false
            }
        }
    } else {
        push_peer_message_locked(&mut state.write_inner(), message_entry.clone());
        true
    };
    if persisted {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            direction: None,
            pairing_id: Some(message_entry.pairing_id.clone()),
            settings: None,
            message: Some(message_entry.clone()),
            transfer: None,
        });
    }
    response.message = Some(message_entry);
    response.persisted = Some(persisted);
    Ok(Json(response))
}

pub(crate) async fn client_delete_message(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(message_id): Path<String>,
) -> Result<Json<DeleteForBothResponse>, AppError> {
    let message_id = message_id.trim().to_string();
    if !applets::chat::valid_reference(&message_id, 160) {
        return Err(AppError::bad_request("invalid message id"));
    }
    let pairing_id = {
        let inner = state.read_inner();
        let Some(pairing) = inner.pairing.as_ref() else {
            return Err(AppError::bad_request(
                "configure a peer handshake link in Settings first",
            ));
        };
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before deleting peer data",
            ));
        }
        let chat_exists = inner
            .peer_messages
            .get(&pairing.pairing_id)
            .is_some_and(|messages| {
                messages.iter().any(|message| {
                    message.message_id == message_id
                        && message.payload.get("kind").and_then(Value::as_str) == Some("chat")
                })
            });
        if !chat_exists {
            return Err(AppError::bad_request("chat message was not found"));
        }
        pairing.pairing_id.clone()
    };
    debug!(message_id = %message_id, "client chat delete requested");
    // Notify the peer first. On failure the local copy is left intact so the
    // user can retry; the peer removes its matching copy by the shared id and
    // the inbound handler is idempotent if the message is already gone.
    let _delivered = send_payload_to_expected_peer(
        &state,
        applets::chat::delete_payload(message_id.clone()),
        &pairing_id,
    )
    .await?;
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, removed) = {
        let mut candidate = state.read_inner().clone();
        let mut removed = None;
        if let Some(messages) = candidate.peer_messages.get_mut(&pairing_id) {
            messages.retain(|message| {
                if message.message_id == message_id {
                    removed = Some(message.clone());
                    false
                } else {
                    true
                }
            });
        }
        (candidate, removed)
    };
    let Some(entry) = removed else {
        return Ok(Json(DeleteForBothResponse {
            deleted: false,
            peer_deleted: true,
            persistence_warning: Some("The contact deleted the message, but you switched conversations. The local copy was kept.".to_string()),
        }));
    };
    let persisted = match persist_before_commit(state.persist_snapshot(&candidate), || {
        let messages = candidate
            .peer_messages
            .get(&pairing_id)
            .cloned()
            .unwrap_or_default();
        state
            .write_inner()
            .peer_messages
            .insert(pairing_id.clone(), messages);
    })
    .await
    {
        Ok(()) => true,
        Err(error) => {
            warn!(
                error = %error,
                "chat delete accepted but local history persistence failed"
            );
            false
        }
    };
    if persisted {
        state.broadcast(WsEvent {
            event_type: "message_deleted".to_string(),
            direction: None,
            pairing_id: Some(pairing_id.clone()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(Json(DeleteForBothResponse {
        deleted: persisted,
        peer_deleted: true,
        persistence_warning: (!persisted).then(|| "The contact deleted the message, but this device could not save the deletion. The local copy was kept for retry.".to_string()),
    }))
}

/// Delete a file message for both parties. Sends an authenticated
/// `file_delete` envelope first (so a send failure leaves the local copy intact
/// for retry), then removes the local `file_offer` message and the receive-cache
/// copy. The peer applies the same removal on receipt.
pub(crate) async fn client_delete_file(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(transfer_id): Path<String>,
) -> Result<Json<DeleteForBothResponse>, AppError> {
    let transfer_id = transfer_id.trim().to_string();
    if !applets::chat::valid_reference(&transfer_id, applets::chat::FILE_TRANSFER_ID_MAX_CHARS) {
        return Err(AppError::bad_request("invalid transfer id"));
    }
    let pairing_id = {
        let inner = state.read_inner();
        let Some(pairing) = inner.pairing.as_ref() else {
            return Err(AppError::bad_request(
                "configure a peer handshake link in Settings first",
            ));
        };
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before deleting peer data",
            ));
        }
        let file_offer_exists =
            inner
                .peer_messages
                .get(&pairing.pairing_id)
                .is_some_and(|messages| {
                    messages.iter().any(|message| {
                        message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
                            && message.payload.get("transferId").and_then(Value::as_str)
                                == Some(transfer_id.as_str())
                    })
                });
        if !file_offer_exists {
            return Err(AppError::bad_request("file offer was not found"));
        }
        pairing.pairing_id.clone()
    };
    debug!(transfer_id = %transfer_id, "client file delete requested");
    let _delivered = send_payload_to_expected_peer(
        &state,
        applets::chat::file_delete_payload(transfer_id.clone()),
        &pairing_id,
    )
    .await?;
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, cache, removed) = {
        let inner = state.read_inner();
        if inner
            .pairing
            .as_ref()
            .is_none_or(|pairing| pairing.pairing_id != pairing_id)
        {
            return Err(AppError::bad_request(
                "active peer changed during file delete",
            ));
        }
        let cache = inner.receive_cache_context();
        let mut candidate = inner.clone();
        candidate.outbound_file_transfers.remove(&transfer_id);
        let mut removed = None;
        if let Some(messages) = candidate.peer_messages.get_mut(&pairing_id) {
            messages.retain(|message| {
                let matches = message.payload.get("kind").and_then(Value::as_str)
                    == Some("file_offer")
                    && message.payload.get("transferId").and_then(Value::as_str)
                        == Some(transfer_id.as_str());
                if matches {
                    removed = Some(message.clone());
                    false
                } else {
                    true
                }
            });
        }
        (candidate, cache, removed)
    };
    let Some(entry) = removed else {
        return Ok(Json(DeleteForBothResponse {
            deleted: false,
            peer_deleted: true,
            persistence_warning: Some("The contact deleted the file, but you switched conversations. The local copy was kept.".to_string()),
        }));
    };
    let mut receive_guard = state.inbound_file_lock.lock().await;
    let _spool_guard = state.outbound_file_lock.lock().await;
    let persisted = match persist_before_commit(state.persist_snapshot(&candidate), || {
        let messages = candidate
            .peer_messages
            .get(&pairing_id)
            .cloned()
            .unwrap_or_default();
        let mut inner = state.write_inner();
        inner.outbound_file_transfers.remove(&transfer_id);
        inner.peer_messages.insert(pairing_id.clone(), messages);
    })
    .await
    {
        Ok(()) => true,
        Err(error) => {
            warn!(
                error = %error,
                "file delete accepted but local history persistence failed"
            );
            false
        }
    };
    if !persisted {
        return Ok(Json(DeleteForBothResponse {
            deleted: false,
            peer_deleted: true,
            persistence_warning: Some("The contact deleted the file, but this device could not save the deletion. The encrypted local copy was kept for retry.".to_string()),
        }));
    }

    let mut cache_cleanup_failed = false;
    if let Ok(mut memory) = state.memory_receives.lock() {
        memory.remove(&cache, &transfer_id);
    }
    if let Some(file_dir) = state.file_dir.as_ref().map(|path| path.as_path()) {
        // Both removals are idempotent. A cleanup failure is reported without
        // rolling back the already durable, peer-accepted history mutation.
        if let Err(error) = applets::file_transfer::remove_receive_cache_transfer(
            Some(file_dir),
            &transfer_id,
            &cache,
        )
        .await
        {
            warn!(error = ?error, transfer_id = %transfer_id, "deleted file receive-cache cleanup failed");
            cache_cleanup_failed = true;
        } else {
            receive_guard.remove(&transfer_id);
        }
        if let Err(error) =
            applets::file_transfer::remove_outbound_spool(Some(file_dir), &cache, &transfer_id)
                .await
        {
            warn!(error = ?error, transfer_id = %transfer_id, "deleted file outbound-spool cleanup failed");
            cache_cleanup_failed = true;
        }
    } else {
        receive_guard.remove(&transfer_id);
    }
    drop(receive_guard);
    state.broadcast(WsEvent {
        event_type: "message_deleted".to_string(),
        direction: None,
        pairing_id: Some(pairing_id.clone()),
        settings: None,
        message: Some(entry),
        transfer: None,
    });
    Ok(Json(DeleteForBothResponse {
        deleted: true,
        peer_deleted: true,
        persistence_warning: cache_cleanup_failed.then(|| "File history was deleted on both devices, but this device could not remove its encrypted cached copy.".to_string()),
    }))
}

/// Clear only this device's app-owned content for the active conversation.
/// Pairing material, verification, contacts, and local browser sessions remain.
pub(crate) async fn client_clear_local_conversation(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<ConversationClearResponse>, AppError> {
    let pairing_id = state
        .read_inner()
        .pairing
        .as_ref()
        .map(|pairing| pairing.pairing_id.clone())
        .ok_or_else(|| AppError::bad_request("no active conversation to clear"))?;
    crate::transport::payload::clear_active_conversation(&state, &pairing_id, None, false).await?;
    Ok(Json(ConversationClearResponse {
        cleared: true,
        scope: "local",
        pairing_retained: true,
        peer_cleared: None,
        persistence_warning: None,
    }))
}

/// Send an authenticated clear control first, then apply the same wipe locally.
/// A transport failure leaves the local copy intact so the user can retry and
/// know that "both devices" was not falsely reported.
pub(crate) async fn client_clear_conversation_both(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
) -> Result<Json<ConversationClearResponse>, AppError> {
    let pairing_id = {
        let inner = state.read_inner();
        let pairing = inner
            .pairing
            .as_ref()
            .ok_or_else(|| AppError::bad_request("no active conversation to clear"))?;
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before clearing peer data",
            ));
        }
        pairing.pairing_id.clone()
    };
    let _delivered = send_payload_to_expected_peer(
        &state,
        applets::chat::conversation_clear_payload(),
        &pairing_id,
    )
    .await?;
    let persistence_warning = match crate::transport::payload::clear_active_conversation(
        &state,
        &pairing_id,
        None,
        true,
    )
    .await
    {
        Ok(_) => None,
        Err(error) => {
            warn!(error = %error.message, "peer cleared conversation but local durable clear failed");
            Some(
                "The contact cleared the conversation, but this device could not save the deletion.",
            )
        }
    };
    Ok(Json(ConversationClearResponse {
        cleared: persistence_warning.is_none(),
        scope: "both",
        pairing_retained: true,
        peer_cleared: Some(true),
        persistence_warning: persistence_warning.map(str::to_string),
    }))
}

/// Attach or update a note on a sent file. Sends an authenticated
/// `file_note` envelope first, then updates the local `file_offer` payload's
/// `caption` field so the note renders inline under the file bubble for both
/// users.
pub(crate) async fn client_attach_file_note(
    State(state): State<AppState>,
    Extension(_session): Extension<SessionRecord>,
    Path(transfer_id): Path<String>,
    Json(input): Json<FileNoteRequest>,
) -> Result<Json<FileNoteResponse>, AppError> {
    let transfer_id = transfer_id.trim().to_string();
    if !applets::chat::valid_reference(&transfer_id, applets::chat::FILE_TRANSFER_ID_MAX_CHARS) {
        return Err(AppError::bad_request("invalid transfer id"));
    }
    let note = clean_text(&input.note, applets::chat::FILE_NOTE_MAX_CHARS)?;
    let pairing_id = {
        let inner = state.read_inner();
        let Some(pairing) = inner.pairing.as_ref() else {
            return Err(AppError::bad_request(
                "configure a peer handshake link in Settings first",
            ));
        };
        if !inner.settings.peer.verified {
            return Err(AppError::forbidden(
                "verify the active peer identity before attaching a peer note",
            ));
        }
        let sent_offer_exists =
            inner
                .peer_messages
                .get(&pairing.pairing_id)
                .is_some_and(|messages| {
                    messages.iter().any(|message| {
                        message.direction == "sent"
                            && message.payload.get("kind").and_then(Value::as_str)
                                == Some("file_offer")
                            && message.payload.get("transferId").and_then(Value::as_str)
                                == Some(transfer_id.as_str())
                    })
                });
        if !sent_offer_exists {
            return Err(AppError::bad_request("sent file offer was not found"));
        }
        pairing.pairing_id.clone()
    };
    debug!(transfer_id = %transfer_id, note_bytes = note.len(), "client file note requested");
    let _delivered = send_payload_to_expected_peer(
        &state,
        applets::chat::file_note_payload(transfer_id.clone(), note.clone()),
        &pairing_id,
    )
    .await?;
    let _mutation_guard = state.persistent_mutation_lock.lock().await;
    let (candidate, updated) = {
        let mut candidate = state.read_inner().clone();
        let mut updated = None;
        if let Some(messages) = candidate.peer_messages.get_mut(&pairing_id) {
            for message in messages.iter_mut() {
                let matches = message.payload.get("kind").and_then(Value::as_str)
                    == Some("file_offer")
                    && message.direction == "sent"
                    && message.payload.get("transferId").and_then(Value::as_str)
                        == Some(transfer_id.as_str());
                if matches {
                    message.payload["caption"] = json!(note.clone());
                    updated = Some(message.clone());
                    break;
                }
            }
        }
        (candidate, updated)
    };
    let Some(entry) = updated else {
        return Ok(Json(FileNoteResponse {
            attached: false,
            peer_attached: true,
            persistence_warning: Some("The contact updated the note, but you switched conversations. The local note was kept.".to_string()),
        }));
    };
    let persisted = match persist_before_commit(state.persist_snapshot(&candidate), || {
        let messages = candidate
            .peer_messages
            .get(&pairing_id)
            .cloned()
            .unwrap_or_default();
        state
            .write_inner()
            .peer_messages
            .insert(pairing_id.clone(), messages);
    })
    .await
    {
        Ok(()) => true,
        Err(error) => {
            warn!(
                error = %error,
                "file note accepted but local history persistence failed"
            );
            false
        }
    };
    if persisted {
        state.broadcast(WsEvent {
            event_type: "peer_message".to_string(),
            direction: None,
            pairing_id: Some(pairing_id.clone()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
    }
    Ok(Json(FileNoteResponse {
        attached: persisted,
        peer_attached: true,
        persistence_warning: (!persisted).then(|| "The contact updated the file note, but this device could not save it. The local note was kept for retry.".to_string()),
    }))
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileNoteRequest {
    pub note: String,
}
