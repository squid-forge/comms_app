use std::{collections::HashMap, time::Instant};

const GLOBAL_REQUEST_BURST: f64 = 64.0;
const GLOBAL_REQUESTS_PER_SECOND: f64 = 40.0;
const RELATIONSHIP_REQUEST_BURST: f64 = 32.0;
const RELATIONSHIP_REQUESTS_PER_SECOND: f64 = 20.0;
const GLOBAL_BYTE_BURST: f64 = 8.0 * 1024.0 * 1024.0;
const GLOBAL_BYTES_PER_SECOND: f64 = 4.0 * 1024.0 * 1024.0;
const RELATIONSHIP_BYTE_BURST: f64 = 4.0 * 1024.0 * 1024.0;
const RELATIONSHIP_BYTES_PER_SECOND: f64 = 2.0 * 1024.0 * 1024.0;
const MAX_TRACKED_RELATIONSHIPS: usize = crate::domain::config::MAX_CONTACTS * 2;

#[derive(Debug)]
struct TokenBucket {
    capacity: f64,
    refill_per_second: f64,
    tokens: f64,
    last_refill: Instant,
}

impl TokenBucket {
    fn new(capacity: f64, refill_per_second: f64, now: Instant) -> Self {
        Self {
            capacity,
            refill_per_second,
            tokens: capacity,
            last_refill: now,
        }
    }

    fn refill(&mut self, now: Instant) {
        let elapsed = now.saturating_duration_since(self.last_refill);
        self.last_refill = now;
        self.tokens =
            (self.tokens + elapsed.as_secs_f64() * self.refill_per_second).min(self.capacity);
    }

    fn can_spend(&self, cost: f64) -> bool {
        cost.is_finite() && cost >= 0.0 && cost <= self.tokens
    }

    fn spend(&mut self, cost: f64) {
        self.tokens -= cost;
    }
}

#[derive(Debug)]
struct RelationshipBuckets {
    requests: TokenBucket,
    bytes: TokenBucket,
    last_used: Instant,
}

impl RelationshipBuckets {
    fn new(now: Instant) -> Self {
        Self {
            requests: TokenBucket::new(
                RELATIONSHIP_REQUEST_BURST,
                RELATIONSHIP_REQUESTS_PER_SECOND,
                now,
            ),
            bytes: TokenBucket::new(RELATIONSHIP_BYTE_BURST, RELATIONSHIP_BYTES_PER_SECOND, now),
            last_used: now,
        }
    }
}

#[derive(Debug)]
pub(super) struct PeerIngressLimiter {
    global_requests: TokenBucket,
    global_bytes: TokenBucket,
    relationships: HashMap<String, RelationshipBuckets>,
}

impl PeerIngressLimiter {
    pub(super) fn new() -> Self {
        let now = Instant::now();
        Self {
            global_requests: TokenBucket::new(
                GLOBAL_REQUEST_BURST,
                GLOBAL_REQUESTS_PER_SECOND,
                now,
            ),
            global_bytes: TokenBucket::new(GLOBAL_BYTE_BURST, GLOBAL_BYTES_PER_SECOND, now),
            relationships: HashMap::new(),
        }
    }

    pub(super) fn try_acquire_request(&mut self, relationship_id: &str) -> bool {
        self.try_acquire_request_at(relationship_id, Instant::now())
    }

    pub(super) fn try_acquire_bytes(&mut self, relationship_id: &str, bytes: usize) -> bool {
        self.try_acquire_bytes_at(relationship_id, bytes, Instant::now())
    }

    fn relationship(&mut self, relationship_id: &str, now: Instant) -> &mut RelationshipBuckets {
        if !self.relationships.contains_key(relationship_id) {
            if self.relationships.len() >= MAX_TRACKED_RELATIONSHIPS
                && let Some(stale_id) = self
                    .relationships
                    .iter()
                    .min_by_key(|(_, buckets)| buckets.last_used)
                    .map(|(id, _)| id.clone())
            {
                self.relationships.remove(&stale_id);
            }
            self.relationships
                .insert(relationship_id.to_string(), RelationshipBuckets::new(now));
        }
        let relationship = self
            .relationships
            .get_mut(relationship_id)
            .expect("the relationship bucket was inserted above");
        relationship.last_used = now;
        relationship
    }

    fn try_acquire_request_at(&mut self, relationship_id: &str, now: Instant) -> bool {
        self.global_requests.refill(now);
        let global_available = self.global_requests.can_spend(1.0);
        let relationship = self.relationship(relationship_id, now);
        relationship.requests.refill(now);
        if !global_available || !relationship.requests.can_spend(1.0) {
            return false;
        }
        self.global_requests.spend(1.0);
        self.relationship(relationship_id, now).requests.spend(1.0);
        true
    }

    fn try_acquire_bytes_at(&mut self, relationship_id: &str, bytes: usize, now: Instant) -> bool {
        let cost = bytes as f64;
        self.global_bytes.refill(now);
        let global_available = self.global_bytes.can_spend(cost);
        let relationship = self.relationship(relationship_id, now);
        relationship.bytes.refill(now);
        if !global_available || !relationship.bytes.can_spend(cost) {
            return false;
        }
        self.global_bytes.spend(cost);
        self.relationship(relationship_id, now).bytes.spend(cost);
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn bounds_request_bursts_and_refills() {
        let mut limiter = PeerIngressLimiter::new();
        let started_at = Instant::now();
        for _ in 0..RELATIONSHIP_REQUEST_BURST as usize {
            assert!(limiter.try_acquire_request_at("rel-a", started_at));
        }
        assert!(!limiter.try_acquire_request_at("rel-a", started_at));
        assert!(limiter.try_acquire_request_at(
            "rel-a",
            started_at + Duration::from_secs_f64(1.0 / RELATIONSHIP_REQUESTS_PER_SECOND)
        ));
    }

    #[test]
    fn byte_budget_rejects_oversized_bursts_and_refills() {
        let mut limiter = PeerIngressLimiter::new();
        let started_at = Instant::now();
        let half_burst = (RELATIONSHIP_BYTE_BURST / 2.0) as usize;
        assert!(limiter.try_acquire_bytes_at("rel-a", half_burst, started_at));
        assert!(limiter.try_acquire_bytes_at("rel-a", half_burst, started_at));
        assert!(!limiter.try_acquire_bytes_at("rel-a", 1, started_at));
        assert!(limiter.try_acquire_bytes_at(
            "rel-a",
            RELATIONSHIP_BYTES_PER_SECOND as usize,
            started_at + Duration::from_secs(1)
        ));
    }

    #[test]
    fn relationships_have_independent_budgets_without_resetting_each_other() {
        let mut limiter = PeerIngressLimiter::new();
        let started_at = Instant::now();
        for _ in 0..RELATIONSHIP_REQUEST_BURST as usize {
            assert!(limiter.try_acquire_request_at("rel-a", started_at));
        }
        assert!(!limiter.try_acquire_request_at("rel-a", started_at));
        assert!(limiter.try_acquire_request_at("rel-b", started_at));
        assert!(!limiter.try_acquire_request_at("rel-a", started_at));
        assert!(limiter.try_acquire_request_at("rel-c", started_at));
    }

    #[test]
    fn relationship_buckets_remain_memory_bounded() {
        let mut limiter = PeerIngressLimiter::new();
        let started_at = Instant::now();
        for index in 0..=MAX_TRACKED_RELATIONSHIPS {
            limiter.relationship(
                &format!("rel-{index}"),
                started_at + Duration::from_millis(index as u64),
            );
        }
        assert_eq!(limiter.relationships.len(), MAX_TRACKED_RELATIONSHIPS);
        assert!(!limiter.relationships.contains_key("rel-0"));
        assert!(
            limiter
                .relationships
                .contains_key(&format!("rel-{MAX_TRACKED_RELATIONSHIPS}"))
        );
    }
}
