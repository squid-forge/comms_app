//! Ordering primitive for mutations that follow an irreversible peer action.
//!
//! Once a peer has accepted an action, local persistence can still fail. The
//! live state must only advertise a locally completed mutation after its
//! candidate snapshot is durable; callers can then return an explicit
//! peer-accepted/local-pending response without losing the retryable copy.

use anyhow::Result;
use std::future::Future;

pub(crate) async fn persist_before_commit<P, C>(persistence: P, commit: C) -> Result<()>
where
    P: Future<Output = Result<()>>,
    C: FnOnce(),
{
    persistence.await?;
    commit();
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[tokio::test]
    async fn peer_accepted_action_does_not_commit_live_state_after_write_failure() {
        for action in ["message", "delete", "note", "file offer"] {
            let committed = AtomicBool::new(false);
            let result = persist_before_commit(
                async { anyhow::bail!("injected {action} persistence failure") },
                || committed.store(true, Ordering::Release),
            )
            .await;

            assert!(result.is_err(), "{action} must expose the write failure");
            assert!(
                !committed.load(Ordering::Acquire),
                "{action} must retain the retryable live state"
            );
        }
    }

    #[tokio::test]
    async fn successful_write_commits_live_state_exactly_once() {
        let committed = AtomicBool::new(false);
        persist_before_commit(async { Ok(()) }, || {
            assert!(!committed.swap(true, Ordering::AcqRel));
        })
        .await
        .unwrap();
        assert!(committed.load(Ordering::Acquire));
    }
}
