//! Admission for operations that can retain large buffers at the same time.

use std::sync::Arc;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

// One permit represents one MiB of estimated working memory. These are
// admission weights. The process and renderer still need measured budgets.
const SHARED_UNITS: usize = 128;
const LOCAL_UNITS: usize = 96;
const PEER_UNITS: usize = 96;
const LOCAL_FILE_OPERATIONS: usize = 2;

#[derive(Clone, Copy)]
pub(crate) enum Work {
    PeerEnvelope,
    LocalFile,
    MediaBatch,
    Preview,
    Checkpoint,
}

#[derive(Clone)]
pub(crate) struct WorkBudget {
    shared: Arc<Semaphore>,
    local: Arc<Semaphore>,
    peers: Arc<Semaphore>,
    local_files: Arc<Semaphore>,
}

pub(crate) struct WorkPermit {
    _shared: OwnedSemaphorePermit,
    _lane: OwnedSemaphorePermit,
    _local_file: Option<OwnedSemaphorePermit>,
}

impl Default for WorkBudget {
    fn default() -> Self {
        Self {
            shared: Arc::new(Semaphore::new(SHARED_UNITS)),
            local: Arc::new(Semaphore::new(LOCAL_UNITS)),
            peers: Arc::new(Semaphore::new(PEER_UNITS)),
            local_files: Arc::new(Semaphore::new(LOCAL_FILE_OPERATIONS)),
        }
    }
}

impl WorkBudget {
    pub(crate) fn try_admit(&self, work: Work) -> Option<WorkPermit> {
        let units = match work {
            Work::PeerEnvelope | Work::LocalFile | Work::MediaBatch => 8,
            Work::Preview => 24,
            Work::Checkpoint => 48,
        };
        let local_file = if matches!(work, Work::LocalFile) {
            Some(self.local_files.clone().try_acquire_owned().ok()?)
        } else {
            None
        };
        let lane = if matches!(work, Work::PeerEnvelope) {
            &self.peers
        } else {
            &self.local
        };
        let lane = lane.clone().try_acquire_many_owned(units).ok()?;
        let shared = self.shared.clone().try_acquire_many_owned(units).ok()?;
        Some(WorkPermit {
            _shared: shared,
            _lane: lane,
            _local_file: local_file,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_admission_leaves_room_for_peers_and_returns_failed_reservations() {
        let budget = WorkBudget::default();
        let checkpoint = budget.try_admit(Work::Checkpoint).unwrap();
        let previews: Vec<_> = (0..2)
            .map(|_| budget.try_admit(Work::Preview).unwrap())
            .collect();
        assert!(budget.try_admit(Work::LocalFile).is_none());
        let peers: Vec<_> = (0..4)
            .map(|_| budget.try_admit(Work::PeerEnvelope).unwrap())
            .collect();
        assert!(budget.try_admit(Work::PeerEnvelope).is_none());
        drop(previews);
        let files: Vec<_> = (0..2)
            .map(|_| budget.try_admit(Work::LocalFile).unwrap())
            .collect();
        assert!(budget.try_admit(Work::LocalFile).is_none());
        drop((checkpoint, peers, files));
        assert!(budget.try_admit(Work::Checkpoint).is_some());
    }

    #[test]
    fn peer_pressure_leaves_room_for_local_file_operations() {
        let budget = WorkBudget::default();
        let _peers: Vec<_> = (0..12)
            .map(|_| budget.try_admit(Work::PeerEnvelope).unwrap())
            .collect();
        assert!(budget.try_admit(Work::PeerEnvelope).is_none());
        let _files: Vec<_> = (0..2)
            .map(|_| budget.try_admit(Work::LocalFile).unwrap())
            .collect();
    }
}
