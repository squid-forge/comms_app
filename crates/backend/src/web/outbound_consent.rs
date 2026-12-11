//! Announces file metadata and checks the verified recipient's current choice.

use std::time::{Duration, Instant};

use axum::{Extension, Json, extract::State};
use serde::Serialize;
use serde_json::json;
use time::OffsetDateTime;

use crate::applets::file_transfer::{self, CONSENT_TRANSFER_PREFIX, OutboundSpoolMetadata};
use crate::domain::state::*;
use crate::domain::storage::map_file_transfer_error;
use crate::server::boot::AppError;
use crate::support::util::format_time;
use crate::transport::{
    capabilities,
    file_consent::{FILE_CONSENT_QUERY, FileCommitment, FileConsentStatus, query_payload},
    peer::send_payload_to_expected_peer,
    relationship_store::relationship_capabilities,
    settings_protocol::push_peer_message_locked,
};
use crate::web::handlers::OutboundBatchLease;

const CHECK_LIFETIME: Duration = Duration::from_secs(5);
const CHECK_REFRESH_MARGIN: Duration = Duration::from_secs(1);

#[derive(Serialize)]
pub(crate) struct OutboundConsentResult {
    status: FileConsentStatus,
}

pub(crate) async fn outbound_consent(
    State(state): State<AppState>,
    Extension(session): Extension<SessionRecord>,
    Json(input): Json<FileTransferDeliverInput>,
) -> Result<Json<OutboundConsentResult>, AppError> {
    let status = check_outbound_consent(&state, &session, &input.transfer_id).await?;
    Ok(Json(OutboundConsentResult { status }))
}

pub(super) fn require_outbound_consent(transfer: &OutboundFileTransfer) -> Result<(), AppError> {
    if transfer.spooled
        && transfer.offer_sent
        && transfer
            .consent_confirmed_until
            .is_some_and(|end| end > Instant::now())
    {
        Ok(())
    } else {
        Err(AppError::forbidden(
            "the recipient has not approved this file",
        ))
    }
}

pub(super) async fn check_outbound_consent(
    state: &AppState,
    session: &SessionRecord,
    transfer_id: &str,
) -> Result<FileConsentStatus, AppError> {
    if !file_transfer::valid_transfer_id(transfer_id)
        || !transfer_id.starts_with(CONSENT_TRANSFER_PREFIX)
    {
        return Err(AppError::bad_request(
            "this file predates recipient approval; select it again to send a new offer",
        ));
    }
    let mut lease = OutboundBatchLease::new(state.clone(), transfer_id.to_owned());
    let (metadata, offer_sent, spooled, cache) = {
        let mut inner = state.write_inner();
        let transfer = scoped_transfer(&mut inner, session, transfer_id)?;
        if require_outbound_consent(transfer).is_ok()
            && transfer.consent_confirmed_until.is_some_and(|end| {
                end.saturating_duration_since(Instant::now()) > CHECK_REFRESH_MARGIN
            })
        {
            return Ok(FileConsentStatus::Accepted);
        }
        if transfer.batch_in_flight {
            return Err(AppError::bad_request(
                "a file operation is already in progress",
            ));
        }
        transfer.consent_confirmed_until = None;
        transfer.owner_session_id.clone_from(&session.session_id);
        transfer.batch_in_flight = true;
        lease.arm();
        (
            spool_metadata(transfer_id, transfer),
            transfer.offer_sent,
            transfer.spooled,
            inner.receive_cache_context(),
        )
    };
    let pairing = &metadata.pairing_id;
    if !offer_sent {
        let offer = json!({
            "kind": "file_offer",
            "transferId": transfer_id,
            "clientTransferId": metadata.client_transfer_id,
            "fileName": metadata.file_name,
            "mimeType": metadata.mime_type,
            "caption": metadata.caption,
            "contentSha256": metadata.content_sha256,
            "size": metadata.size,
            "totalChunks": metadata.total_chunks,
        });
        send_payload_to_expected_peer(state, offer.clone(), pairing).await?;
        let _mutation = state.persistent_mutation_lock.lock().await;
        let entry = {
            let mut inner = state.write_inner();
            require_cache_generation(&inner, &cache)?;
            scoped_transfer(&mut inner, session, transfer_id)?.offer_sent = true;
            let mut payload = offer;
            payload["complete"] = json!(false);
            payload["receivedChunks"] = json!(0);
            let entry = PeerMessageEntry {
                message_id: format!("file-offer-{transfer_id}"),
                direction: "sent".to_owned(),
                received_at: format_time(OffsetDateTime::now_utc()),
                pairing_id: pairing.clone(),
                from_peer_id: inner.client_identity.client_id.clone(),
                from_display_name: inner.client_identity.display_name.clone(),
                payload,
            };
            push_peer_message_locked(&mut inner, entry.clone());
            entry
        };
        state.broadcast(WsEvent {
            event_type: "peer_message".to_owned(),
            direction: None,
            pairing_id: Some(pairing.clone()),
            settings: None,
            message: Some(entry),
            transfer: None,
        });
        if let Err(error) = state.persist().await {
            tracing::warn!(%error, %transfer_id, "file offer history persistence failed");
            return Err(AppError::internal(
                "the file offer was sent, but its local history could not be saved",
            ));
        }
    }
    let query = query_payload(FileCommitment {
        transfer_id: transfer_id.to_owned(),
        content_sha256: metadata.content_sha256.clone(),
        size: metadata.size,
    })?;
    let status = send_payload_to_expected_peer(state, query, pairing)
        .await?
        .file_consent
        .ok_or_else(|| AppError::bad_request("the contact did not return a file decision"))?;
    if status != FileConsentStatus::Accepted {
        return Ok(status);
    }
    let _mutation = state.persistent_mutation_lock.lock().await;
    if !spooled {
        let _spool = state.outbound_file_lock.lock().await;
        {
            let mut inner = state.write_inner();
            require_cache_generation(&inner, &cache)?;
            scoped_transfer(&mut inner, session, transfer_id)?;
        }
        file_transfer::create_outbound_spool(
            state.file_dir.as_deref().map(|path| path.as_path()),
            &cache,
            &metadata,
            true,
        )
        .await
        .map_err(map_file_transfer_error)?;
    }
    let mut inner = state.write_inner();
    require_cache_generation(&inner, &cache)?;
    let transfer = scoped_transfer(&mut inner, session, transfer_id)?;
    transfer.spooled = true;
    transfer.consent_confirmed_until = Some(Instant::now() + CHECK_LIFETIME);
    Ok(status)
}

fn require_cache_generation(
    inner: &InnerState,
    cache: &file_transfer::ReceiveCacheContext,
) -> Result<(), AppError> {
    if inner.receive_cache_generation != cache.generation {
        return Err(AppError::bad_request(
            "file storage changed during the operation",
        ));
    }
    Ok(())
}

pub(super) fn spool_metadata(
    transfer_id: &str,
    transfer: &OutboundFileTransfer,
) -> OutboundSpoolMetadata {
    OutboundSpoolMetadata {
        transfer_id: transfer_id.to_owned(),
        client_transfer_id: transfer.client_transfer_id.clone(),
        owner_session_id: transfer.owner_session_id.clone(),
        pairing_id: transfer.pairing_id.clone(),
        file_name: transfer.file_name.clone(),
        mime_type: transfer.mime_type.clone(),
        caption: transfer.caption.clone().unwrap_or_default(),
        content_sha256: transfer.content_sha256.clone(),
        size: transfer.size,
        total_chunks: transfer.total_chunks,
    }
}

fn scoped_transfer<'a>(
    inner: &'a mut InnerState,
    session: &SessionRecord,
    transfer_id: &str,
) -> Result<&'a mut OutboundFileTransfer, AppError> {
    require_compatible_peer(inner)?;
    let peer = &inner.settings.peer;
    let transfer = inner
        .outbound_file_transfers
        .get_mut(transfer_id)
        .ok_or_else(|| AppError::bad_request("unknown file transfer allocation"))?;
    if transfer.pairing_id != peer.pairing_id
        || (!transfer.owner_session_id.is_empty()
            && transfer.owner_session_id != session.session_id)
    {
        return Err(AppError::forbidden(
            "file transfer belongs to a different session or contact",
        ));
    }
    Ok(transfer)
}

pub(super) fn require_compatible_peer(inner: &InnerState) -> Result<(), AppError> {
    let peer = &inner.settings.peer;
    if !peer.verified {
        return Err(AppError::forbidden(
            "verify the active peer identity before sending files",
        ));
    }
    if !capabilities::allows(
        relationship_capabilities(inner, &peer.pairing_id),
        FILE_CONSENT_QUERY,
    ) {
        return Err(AppError::bad_request(
            "both apps must support recipient approval for file transfers; update the apps and exchange new handshake links",
        ));
    }
    Ok(())
}

#[cfg(test)]
#[path = "outbound_consent_tests.rs"]
pub(super) mod tests;
