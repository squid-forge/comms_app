//! Bounded replay tombstones for authenticated peer envelopes.

use super::*;

impl InnerState {
    pub(crate) fn peer_envelope_seen(&self, envelope_id: &str) -> bool {
        self.seen_peer_envelope_ids.contains(envelope_id)
    }

    pub(crate) fn replay_capacity_available(&mut self) -> bool {
        self.prune_expired_replay_tombstones(OffsetDateTime::now_utc().unix_timestamp());
        self.seen_peer_envelope_order.len() < MAX_SEEN_PEER_ENVELOPES
    }

    pub(crate) fn record_peer_envelope(&mut self, envelope_id: String) -> bool {
        self.record_peer_envelope_at(envelope_id, OffsetDateTime::now_utc().unix_timestamp())
    }

    pub(super) fn record_peer_envelope_at(
        &mut self,
        envelope_id: String,
        recorded_at_unix: i64,
    ) -> bool {
        self.prune_expired_replay_tombstones(recorded_at_unix);
        if self.seen_peer_envelope_ids.contains(&envelope_id) {
            return true;
        }
        if self.seen_peer_envelope_order.len() >= MAX_SEEN_PEER_ENVELOPES {
            // Saturation is global across relationships, so one flooding
            // contact must not be able to fail every relationship's envelope
            // admissions closed for a full freshness window. Once the oldest
            // tombstone is older than the eviction floor, drop it to admit
            // the new envelope: replay protection for evicted entries
            // degrades toward the floor (an attacker needs a still-fresh
            // envelope, and effect handlers stay idempotent) instead of the
            // whole window becoming unavailable.
            let oldest_recorded_at = self
                .seen_peer_envelope_recorded_at_unix
                .front()
                .copied()
                .unwrap_or(i64::MAX);
            if recorded_at_unix.saturating_sub(oldest_recorded_at) < REPLAY_EVUCTION_FLOOR_SECONDS {
                return false;
            }
            self.seen_peer_envelope_recorded_at_unix.pop_front();
            if let Some(evicted) = self.seen_peer_envelope_order.pop_front() {
                self.seen_peer_envelope_ids.remove(&evicted);
                self.seen_file_envelope_transfers.remove(&evicted);
            }
        }
        self.seen_peer_envelope_ids.insert(envelope_id.clone());
        self.seen_peer_envelope_order.push_back(envelope_id);
        self.seen_peer_envelope_recorded_at_unix
            .push_back(recorded_at_unix);
        true
    }

    fn prune_expired_replay_tombstones(&mut self, now_unix: i64) {
        let cutoff = now_unix.saturating_sub(applets::crypto::ENVELOPE_FRESHNESS_WINDOW_SECONDS);
        while self
            .seen_peer_envelope_recorded_at_unix
            .front()
            .is_some_and(|recorded_at| *recorded_at <= cutoff)
        {
            self.seen_peer_envelope_recorded_at_unix.pop_front();
            if let Some(expired) = self.seen_peer_envelope_order.pop_front() {
                self.seen_peer_envelope_ids.remove(&expired);
                self.seen_file_envelope_transfers.remove(&expired);
            }
        }
    }

    pub(crate) fn record_file_envelope_transfer(
        &mut self,
        envelope_id: &str,
        transfer: FileResumeEntry,
    ) {
        if self.peer_envelope_seen(envelope_id) {
            self.seen_file_envelope_transfers
                .insert(envelope_id.to_string(), transfer);
        }
    }

    pub(crate) fn forget_peer_envelope(&mut self, envelope_id: &str) {
        self.seen_peer_envelope_ids.remove(envelope_id);
        self.seen_file_envelope_transfers.remove(envelope_id);
        if let Some(index) = self
            .seen_peer_envelope_order
            .iter()
            .position(|candidate| candidate == envelope_id)
        {
            self.seen_peer_envelope_order.remove(index);
            self.seen_peer_envelope_recorded_at_unix.remove(index);
        }
    }

    pub(crate) fn clear_seen_peer_envelopes(&mut self) {
        self.seen_peer_envelope_ids.clear();
        self.seen_peer_envelope_order.clear();
        self.seen_peer_envelope_recorded_at_unix.clear();
        self.seen_file_envelope_transfers.clear();
    }
}
