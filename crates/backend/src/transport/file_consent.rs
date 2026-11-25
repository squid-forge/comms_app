//! Per-session authority for receiving a file whose offer requires consent.

use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::applets::file_transfer::{
    self, CONSENT_TRANSFER_PREFIX, FileResumeEntry, MAX_FILE_CHUNK_BYTES, MAX_FILE_TRANSFER_BYTES,
    ReceiveCacheUsage, ValidatedChunkBatch, chunk_matches_offer, valid_content_sha256,
    valid_transfer_id,
};
use crate::domain::state::{AppState, InnerState, PeerMessageEntry};
use crate::server::boot::AppError;
use crate::transport::payload::decode_payload_body;

pub(crate) const FILE_CONSENT_QUERY: &str = "file_consent_query";
const MAX_DECISIONS: usize = 128;
const DECISION_LIFETIME: Duration = Duration::from_secs(15 * 60);

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct FileCommitment {
    pub(crate) transfer_id: String,
    pub(crate) content_sha256: String,
    pub(crate) size: u64,
}

impl FileCommitment {
    fn validate(&self) -> Result<(), AppError> {
        if !valid_transfer_id(&self.transfer_id)
            || !self.transfer_id.starts_with(CONSENT_TRANSFER_PREFIX)
            || !valid_content_sha256(&self.content_sha256)
            || !(1..=MAX_FILE_TRANSFER_BYTES).contains(&self.size)
        {
            return Err(AppError::bad_request("invalid file consent commitment"));
        }
        Ok(())
    }

    fn matches_offer(&self, offer: &Value) -> bool {
        offer.get("transferId").and_then(Value::as_str) == Some(self.transfer_id.as_str())
            && offer.get("contentSha256").and_then(Value::as_str)
                == Some(self.content_sha256.as_str())
            && offer.get("size").and_then(Value::as_u64) == Some(self.size)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FileConsentStatus {
    Pending,
    Accepted,
    Declined,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ReceiveChoice {
    SessionMemory,
    EncryptedCache,
    SelectedDestination,
    Decline,
}

struct Decision {
    commitment: FileCommitment,
    status: FileConsentStatus,
    choice: ReceiveChoice,
    expires_at: Instant,
}

#[derive(Default)]
pub(crate) struct FileReceiveConsents {
    // Pairing, receive-cache generation, and the original offer envelope ID.
    decisions: Mutex<HashMap<(String, String, String), Decision>>,
}

impl FileReceiveConsents {
    fn status(
        &self,
        pairing: &str,
        generation: &str,
        offer_id: &str,
        commitment: &FileCommitment,
        now: Instant,
    ) -> Result<FileConsentStatus, AppError> {
        let decisions = self.decisions.lock().map_err(|_| consent_unavailable())?;
        let key = decision_key(pairing, generation, offer_id);
        Ok(decisions
            .get(&key)
            .filter(|decision| decision.expires_at > now && decision.commitment == *commitment)
            .map_or(FileConsentStatus::Pending, |decision| decision.status))
    }

    fn decide(
        &self,
        pairing: &str,
        generation: &str,
        offer_id: &str,
        commitment: FileCommitment,
        choice: ReceiveChoice,
        now: Instant,
    ) -> Result<FileConsentStatus, AppError> {
        let mut decisions = self.decisions.lock().map_err(|_| consent_unavailable())?;
        decisions.retain(|_, decision| decision.expires_at > now);
        let key = decision_key(pairing, generation, offer_id);
        if decisions.len() >= MAX_DECISIONS && !decisions.contains_key(&key) {
            return Err(AppError::too_many_requests("too many open file offers"));
        }
        let status = if choice == ReceiveChoice::Decline {
            FileConsentStatus::Declined
        } else {
            FileConsentStatus::Accepted
        };
        decisions.insert(
            key,
            Decision {
                commitment,
                status,
                choice,
                expires_at: now + DECISION_LIFETIME,
            },
        );
        Ok(status)
    }

    fn authorize(
        &self,
        pairing: &str,
        generation: &str,
        offer_id: &str,
        commitment: &FileCommitment,
        now: Instant,
    ) -> Result<ReceiveChoice, AppError> {
        let mut decisions = self.decisions.lock().map_err(|_| consent_unavailable())?;
        let key = decision_key(pairing, generation, offer_id);
        let Some(decision) = decisions.get_mut(&key).filter(|decision| {
            decision.expires_at > now
                && decision.commitment == *commitment
                && decision.status == FileConsentStatus::Accepted
        }) else {
            return Err(AppError::forbidden(
                "the recipient has not approved this file",
            ));
        };
        decision.expires_at = now + DECISION_LIFETIME;
        Ok(decision.choice)
    }
}

fn decision_key(pairing: &str, generation: &str, offer_id: &str) -> (String, String, String) {
    (
        pairing.to_owned(),
        generation.to_owned(),
        offer_id.to_owned(),
    )
}

fn consent_unavailable() -> AppError {
    AppError::internal("file consent is unavailable")
}

fn received_offer<'a>(
    inner: &'a InnerState,
    pairing: &str,
    transfer_id: &str,
) -> Option<&'a PeerMessageEntry> {
    inner.peer_messages.get(pairing)?.iter().find(|message| {
        message.direction == "received"
            && message.payload.get("kind").and_then(Value::as_str) == Some("file_offer")
            && message.payload.get("transferId").and_then(Value::as_str) == Some(transfer_id)
    })
}

pub(crate) fn is_duplicate_offer(
    state: &AppState,
    inner: &InnerState,
    pairing: &str,
    offer: &Value,
) -> Result<bool, AppError> {
    let Some(transfer_id) = offer.get("transferId").and_then(Value::as_str) else {
        return Ok(false);
    };
    if !transfer_id.starts_with(CONSENT_TRANSFER_PREFIX) {
        return Ok(false);
    }
    let Some(existing) = received_offer(inner, pairing, transfer_id) else {
        let mut cache = inner.receive_cache_context();
        cache.pairing_id = pairing.to_owned();
        if state
            .memory_receives
            .lock()
            .map_err(|_| consent_unavailable())?
            .contains(&cache, transfer_id)
        {
            return Err(AppError::bad_request(
                "this transfer id already belongs to a session file",
            ));
        }
        return Ok(false);
    };
    for field in [
        "size",
        "fileName",
        "mimeType",
        "contentSha256",
        "totalChunks",
        "clientTransferId",
    ] {
        if offer.get(field) != existing.payload.get(field) {
            return Err(AppError::bad_request("file offer commitment changed"));
        }
    }
    Ok(true)
}

fn check_offer<'a>(
    inner: &'a InnerState,
    pairing: &str,
    commitment: &FileCommitment,
) -> Result<&'a PeerMessageEntry, AppError> {
    received_offer(inner, pairing, &commitment.transfer_id)
        .filter(|message| commitment.matches_offer(&message.payload))
        .ok_or_else(|| AppError::bad_request("file offer is no longer active"))
}

pub(crate) async fn decide_incoming(
    state: &AppState,
    offer_id: &str,
    commitment: FileCommitment,
    choice: ReceiveChoice,
) -> Result<FileConsentStatus, AppError> {
    commitment.validate()?;
    let _mutation = state.persistent_mutation_lock.lock().await;
    let usage = state.inbound_file_lock.lock().await;
    let inner = state.read_inner();
    let peer = &inner.settings.peer;
    if !peer.verified || peer.pairing_id.is_empty() {
        return Err(AppError::forbidden(
            "select a verified contact to receive files",
        ));
    }
    let offer = check_offer(&inner, &peer.pairing_id, &commitment)?;
    if offer.message_id != offer_id {
        return Err(AppError::bad_request("file offer was replaced"));
    }
    if choice == ReceiveChoice::SelectedDestination && !state.allows_selected_receive_destination()
    {
        return Err(AppError::bad_request(
            "choosing a receive destination requires a temporary session",
        ));
    }
    if matches!(
        choice,
        ReceiveChoice::EncryptedCache | ReceiveChoice::SelectedDestination
    ) && state.file_dir.is_none()
    {
        return Err(AppError::bad_request(
            "encrypted file storage is unavailable",
        ));
    }
    let cache = inner.receive_cache_context();
    let mut memory = state
        .memory_receives
        .lock()
        .map_err(|_| consent_unavailable())?;
    memory.reap(&cache.generation);
    if (choice == ReceiveChoice::SessionMemory && usage.contains(&commitment.transfer_id))
        || (matches!(
            choice,
            ReceiveChoice::EncryptedCache | ReceiveChoice::SelectedDestination
        ) && memory.contains(&cache, &commitment.transfer_id))
    {
        return Err(AppError::bad_request(
            "remove the previous copy before choosing another receive mode",
        ));
    }
    let transfer_id = commitment.transfer_id.clone();
    let reserved = if choice == ReceiveChoice::SessionMemory {
        memory
            .reserve(&cache, &transfer_id, offer_id, commitment.size)
            .map_err(crate::domain::storage::map_file_transfer_error)?
    } else {
        false
    };
    let result = state.file_receive_consents.decide(
        &peer.pairing_id,
        &inner.receive_cache_generation,
        &offer.message_id,
        commitment,
        choice,
        Instant::now(),
    );
    if (reserved && result.is_err()) || choice == ReceiveChoice::Decline {
        memory.remove(&cache, &transfer_id);
    }
    result
}

pub(crate) fn annotate_incoming_offer(
    state: &AppState,
    generation: &str,
    message: &mut PeerMessageEntry,
) -> Result<(), AppError> {
    let payload = &mut message.payload;
    if message.direction != "received"
        || payload.get("kind").and_then(Value::as_str) != Some("file_offer")
    {
        return Ok(());
    }
    let Some(transfer_id) = payload.get("transferId").and_then(Value::as_str) else {
        return Ok(());
    };
    if !transfer_id.starts_with(CONSENT_TRANSFER_PREFIX) {
        return Ok(());
    }
    let (Some(size), Some(digest)) = (
        payload.get("size").and_then(Value::as_u64),
        payload.get("contentSha256").and_then(Value::as_str),
    ) else {
        return Ok(());
    };
    let commitment = FileCommitment {
        transfer_id: transfer_id.to_owned(),
        content_sha256: digest.to_owned(),
        size,
    };
    let status = state.file_receive_consents.status(
        &message.pairing_id,
        generation,
        &message.message_id,
        &commitment,
        Instant::now(),
    )?;
    payload["receiveConsent"] = json!(status);
    Ok(())
}

pub(crate) fn canonical_query(payload: &Value) -> Result<Value, AppError> {
    query_payload(parse_query(payload)?)
}

pub(crate) fn query_payload(commitment: FileCommitment) -> Result<Value, AppError> {
    let mut query = serde_json::to_value(commitment).map_err(|_| consent_unavailable())?;
    query["kind"] = json!(FILE_CONSENT_QUERY);
    Ok(query)
}

/// Called during local file removal while inbound mutations are serialized.
pub(crate) fn revoke_incoming(
    state: &AppState,
    inner: &InnerState,
    transfer_id: &str,
) -> Result<(), AppError> {
    if !transfer_id.starts_with(CONSENT_TRANSFER_PREFIX) {
        return Ok(());
    }
    state
        .memory_receives
        .lock()
        .map_err(|_| consent_unavailable())?
        .remove(&inner.receive_cache_context(), transfer_id);
    let pairing = &inner.settings.peer.pairing_id;
    let Some(offer) = received_offer(inner, pairing, transfer_id) else {
        return Ok(());
    };
    let key = decision_key(pairing, &inner.receive_cache_generation, &offer.message_id);
    let mut decisions = state
        .file_receive_consents
        .decisions
        .lock()
        .map_err(|_| consent_unavailable())?;
    if let Some(decision) = decisions.get_mut(&key) {
        decision.status = FileConsentStatus::Declined;
        decision.expires_at = Instant::now() + DECISION_LIFETIME;
    }
    Ok(())
}

fn parse_query(payload: &Value) -> Result<FileCommitment, AppError> {
    let commitment: FileCommitment =
        decode_payload_body(payload, FILE_CONSENT_QUERY, "invalid file consent query")?;
    commitment.validate()?;
    Ok(commitment)
}

pub(crate) async fn query_status(
    state: &AppState,
    pairing: &str,
    payload: &Value,
) -> Result<Value, AppError> {
    let commitment = parse_query(payload)?;
    let _mutation = state.persistent_mutation_lock.lock().await;
    let inner = state.read_inner();
    let verified = inner.allowed_pairing_ids.contains(pairing)
        && inner
            .relationships
            .values()
            .any(|peer| peer.pairing_id == pairing && peer.verified);
    if !verified {
        return Err(AppError::forbidden("file consent relationship changed"));
    }
    let offer = check_offer(&inner, pairing, &commitment)?;
    let status = state.file_receive_consents.status(
        pairing,
        &inner.receive_cache_generation,
        &offer.message_id,
        &commitment,
        Instant::now(),
    )?;
    Ok(json!({ "accepted": true, "fileConsent": status }))
}

/// Called with the durable-mutation lock held, before any chunk decoding or writes.
pub(crate) fn authorize_incoming_batch(
    state: &AppState,
    inner: &InnerState,
    pairing: &str,
    batch: &ValidatedChunkBatch,
    usage: Option<&ReceiveCacheUsage>,
) -> Result<ReceiveChoice, AppError> {
    let first = &batch.chunks()[0];
    let transfer_id = &first.transfer_id;
    if usage.is_some_and(|cache| cache.is_paused(transfer_id)) {
        return Err(AppError::bad_request(
            "file transfer is paused by the receiver",
        ));
    }
    let offer = received_offer(inner, pairing, transfer_id);
    if let Some(offer) = offer
        && !chunk_matches_offer(first, &offer.payload)
    {
        return Err(AppError::bad_request("file chunk does not match its offer"));
    }
    if !transfer_id.starts_with(CONSENT_TRANSFER_PREFIX) {
        return Err(AppError::bad_request(
            "file transfers require both apps to support recipient approval",
        ));
    }
    let offer = offer
        .ok_or_else(|| AppError::forbidden("file offer is no longer available for approval"))?;
    let size = offer
        .payload
        .get("size")
        .and_then(Value::as_u64)
        .ok_or_else(|| AppError::forbidden("file offer is no longer available for approval"))?;
    let commitment = FileCommitment {
        transfer_id: transfer_id.clone(),
        content_sha256: first.content_sha256.clone(),
        size,
    };
    validate_batch_size(batch, size)?;
    state.file_receive_consents.authorize(
        pairing,
        &inner.receive_cache_generation,
        &offer.message_id,
        &commitment,
        Instant::now(),
    )
}

fn validate_batch_size(batch: &ValidatedChunkBatch, size: u64) -> Result<(), AppError> {
    let chunk_bytes = MAX_FILE_CHUNK_BYTES as u64;
    for &(index, bytes) in batch.chunk_sizes() {
        let offset = (index as u64).saturating_mul(chunk_bytes);
        if size.saturating_sub(offset).min(chunk_bytes) != bytes as u64 {
            return Err(AppError::bad_request(
                "file chunk does not match the approved size",
            ));
        }
    }
    Ok(())
}

pub(crate) async fn receive_approved_batch(
    state: &AppState,
    batch: &ValidatedChunkBatch,
    usage: &mut ReceiveCacheUsage,
    choice: ReceiveChoice,
) -> Result<FileResumeEntry, AppError> {
    let cache = state.read_inner().receive_cache_context();
    let (progress, mode) = match choice {
        ReceiveChoice::SessionMemory => {
            let mut memory = state
                .memory_receives
                .lock()
                .map_err(|_| consent_unavailable())?;
            memory.reap(&cache.generation);
            (
                memory.receive(&cache, batch),
                file_transfer::SESSION_MEMORY_MODE,
            )
        }
        ReceiveChoice::EncryptedCache | ReceiveChoice::SelectedDestination => (
            file_transfer::persist_chunk_batch(
                state.file_dir.as_deref().map(|path| path.as_path()),
                batch,
                &cache,
                usage,
            )
            .await,
            "ephemeralEncrypted",
        ),
        ReceiveChoice::Decline => {
            return Err(AppError::forbidden("the recipient declined this file"));
        }
    };
    let progress = progress.map_err(crate::domain::storage::map_file_transfer_error)?;
    let first = &batch.chunks()[0];
    Ok(FileResumeEntry {
        transfer_id: progress.transfer_id,
        file_name: first.file_name.clone(),
        mime_type: first.mime_type.clone(),
        caption: first.caption.clone(),
        content_sha256: first.content_sha256.clone(),
        total_chunks: progress.total_chunks,
        received_chunks: progress.received_chunks,
        complete: progress.complete,
        paused: false,
        path: progress.path,
        storage_mode: mode.to_owned(),
        saved_path: None,
        saved_storage_mode: None,
        direction: None,
    })
}

#[cfg(test)]
#[path = "file_consent_tests.rs"]
mod tests;
