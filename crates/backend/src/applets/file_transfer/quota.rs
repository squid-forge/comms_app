use std::collections::{HashMap, HashSet};

use super::{
    FileTransferError, MAX_ACTIVE_FILE_TRANSFERS, MAX_FILE_CHUNK_BYTES, MAX_RECEIVE_CACHE_BYTES,
};

#[derive(Debug, Default)]
pub(crate) struct ReceiveCacheUsage {
    transfers: HashMap<String, ReceiveCacheReservation>,
    paused: HashSet<String>,
}

#[derive(Debug, Clone, Copy)]
struct ReceiveCacheReservation {
    reserved_bytes: u64,
    complete: bool,
}

impl ReceiveCacheUsage {
    pub(crate) fn contains(&self, transfer_id: &str) -> bool {
        self.transfers.contains_key(transfer_id)
    }

    pub(crate) fn is_paused(&self, transfer_id: &str) -> bool {
        self.paused.contains(transfer_id)
    }

    pub(crate) fn set_paused(&mut self, transfer_id: &str, paused: bool) {
        if paused {
            self.paused.insert(transfer_id.to_string());
        } else {
            self.paused.remove(transfer_id);
        }
    }

    pub(super) fn active_transfers(&self) -> usize {
        self.transfers
            .values()
            .filter(|reservation| !reservation.complete)
            .count()
    }

    pub(super) fn reserved_bytes(&self) -> u64 {
        self.transfers.values().fold(0u64, |total, reservation| {
            total.saturating_add(reservation.reserved_bytes)
        })
    }

    pub(super) fn can_reserve(&self, total_chunks: usize) -> Result<(), FileTransferError> {
        if self.active_transfers() >= MAX_ACTIVE_FILE_TRANSFERS {
            return Err(FileTransferError::BadRequest(
                "too many active file transfers".to_string(),
            ));
        }
        let requested_bytes = (total_chunks as u64).saturating_mul(MAX_FILE_CHUNK_BYTES as u64);
        if self.reserved_bytes().saturating_add(requested_bytes) > MAX_RECEIVE_CACHE_BYTES {
            return Err(FileTransferError::BadRequest(
                "receive cache quota reached; remove completed transfers before receiving more"
                    .to_string(),
            ));
        }
        Ok(())
    }

    pub(super) fn record(&mut self, transfer_id: &str, total_chunks: usize, complete: bool) {
        self.transfers.insert(
            transfer_id.to_string(),
            ReceiveCacheReservation {
                reserved_bytes: (total_chunks as u64).saturating_mul(MAX_FILE_CHUNK_BYTES as u64),
                complete,
            },
        );
    }

    pub(super) fn record_unrecognized(&mut self, transfer_id: &str, reserved_bytes: u64) {
        self.transfers.insert(
            transfer_id.to_string(),
            ReceiveCacheReservation {
                reserved_bytes: reserved_bytes.min(MAX_RECEIVE_CACHE_BYTES),
                complete: false,
            },
        );
    }

    pub(crate) fn remove(&mut self, transfer_id: &str) {
        self.transfers.remove(transfer_id);
        self.paused.remove(transfer_id);
    }

    pub(crate) fn clear(&mut self) {
        self.transfers.clear();
        self.paused.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reservation_presence_tracks_record_and_remove() {
        let mut usage = ReceiveCacheUsage::default();
        assert!(!usage.contains("file-1"));
        usage.record("file-1", 2, false);
        assert!(usage.contains("file-1"));
        usage.remove("file-1");
        assert!(!usage.contains("file-1"));
    }

    #[test]
    fn pause_state_is_transfer_scoped() {
        let mut usage = ReceiveCacheUsage::default();
        usage.set_paused("file-1", true);
        assert!(usage.is_paused("file-1"));
        usage.set_paused("file-1", false);
        assert!(!usage.is_paused("file-1"));
    }

    #[test]
    fn unrecognized_transfer_reserves_only_its_bounded_disk_usage() {
        let mut usage = ReceiveCacheUsage::default();
        usage.record_unrecognized("corrupt", 1234);
        assert_eq!(usage.reserved_bytes(), 1234);
        usage.record_unrecognized("huge", u64::MAX);
        assert_eq!(
            usage.reserved_bytes(),
            1234_u64.saturating_add(MAX_RECEIVE_CACHE_BYTES)
        );
    }
}
