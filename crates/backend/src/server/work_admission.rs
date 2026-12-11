//! Keep large authenticated loopback requests out of extractors when busy.

use axum::{
    body::{Body, HttpBody},
    extract::{MatchedPath, Request},
    http::{HeaderValue, header},
    middleware::Next,
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;

use crate::domain::work_budget::{Work, WorkBudget, WorkPermit};
use crate::server::boot::AppError;

pub(super) async fn run(budget: &WorkBudget, request: Request, next: Next) -> Response {
    let Some(work) = request
        .extensions()
        .get::<MatchedPath>()
        .and_then(|path| request_work(path.as_str()))
    else {
        return next.run(request).await;
    };
    let Some(permit) = budget.try_admit(work) else {
        let mut response = AppError::too_many_requests(
            "the app is busy with other transfers or history work; try again shortly",
        )
        .into_response();
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
        return response;
    };
    hold_response(next.run(request).await, permit)
}

fn request_work(path: &str) -> Option<Work> {
    Some(match path {
        "/api/client/files/transfers/{transfer_id}/chunks/{index}"
        | "/api/client/files/chunks/batch"
        | "/api/client/files/transfers/deliver"
        | "/api/files/download/{transfer_id}"
        | "/api/files/encrypted/{transfer_id}" => Work::LocalFile,
        "/api/client/media-packets/batch" => Work::MediaBatch,
        "/api/files/preview/{transfer_id}" => Work::Preview,
        "/api/client/session/checkpoint"
        | "/api/client/session/checkpoint/history"
        | "/api/client/conversations/save"
        | "/api/files/save" => Work::Checkpoint,
        "/api/client/status"
        | "/api/client/contacts/{relationship}/status"
        | "/api/client/qr-code"
        | "/api/client/qr-scan" => Work::Preview,
        _ => return None,
    })
}

fn hold_response(response: Response, permit: WorkPermit) -> Response {
    let (mut parts, body) = response.into_parts();
    if let Some(length) = body.size_hint().exact()
        && let Ok(value) = HeaderValue::try_from(length.to_string())
    {
        parts.headers.entry(header::CONTENT_LENGTH).or_insert(value);
    }
    let stream = body.into_data_stream().map(move |chunk| {
        let _keep_until_body_drops = &permit;
        chunk
    });
    Response::from_parts(parts, Body::from_stream(stream))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_unconsumed_response_holds_its_file_slot_until_dropped() {
        let budget = WorkBudget::default();
        let first = budget.try_admit(Work::LocalFile).unwrap();
        let second = budget.try_admit(Work::LocalFile).unwrap();
        let response = hold_response(Body::from("data").into_response(), first);
        assert_eq!(response.headers()[header::CONTENT_LENGTH], "4");
        assert!(budget.try_admit(Work::LocalFile).is_none());
        drop(response);
        assert!(budget.try_admit(Work::LocalFile).is_some());
        drop(second);
    }
}
