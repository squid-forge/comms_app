//! One-use bootstrap grants, WebSocket tickets, and connection leases.

use super::*;

#[derive(Debug)]
pub(super) struct BootstrapGrantStore {
    hash_key: [u8; 32],
    pub(super) grants: VecDeque<BootstrapGrantRecord>,
}

#[derive(Debug)]
pub(super) struct BootstrapGrantRecord {
    grant_hash: String,
    runtime: String,
    pub(super) expires_at_unix: i64,
}

impl BootstrapGrantStore {
    pub(super) fn new() -> Self {
        Self {
            hash_key: random_key_32(),
            grants: VecDeque::new(),
        }
    }

    pub(super) fn issue(&mut self, runtime: &str) -> String {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        self.grants.retain(|grant| grant.expires_at_unix > now_unix);
        while self.grants.len() >= MAX_BOOTSTRAP_GRANTS {
            self.grants.pop_front();
        }
        let grant = token("bootstrap", 32);
        self.grants.push_back(BootstrapGrantRecord {
            grant_hash: keyed_token_hash(&self.hash_key, "bootstrap", &grant),
            runtime: runtime.to_string(),
            expires_at_unix: now_unix.saturating_add(BOOTSTRAP_GRANT_TTL_SECONDS),
        });
        grant
    }

    pub(super) fn consume(&mut self, grant: &str, runtime: &str) -> bool {
        if !valid_local_token(grant, "bootstrap") {
            return false;
        }
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        self.grants
            .retain(|record| record.expires_at_unix > now_unix);
        let candidate = keyed_token_hash(&self.hash_key, "bootstrap", grant);
        let Some(index) = self.grants.iter().position(|record| {
            record.runtime == runtime
                && bool::from(subtle::ConstantTimeEq::ct_eq(
                    record.grant_hash.as_bytes(),
                    candidate.as_bytes(),
                ))
        }) else {
            return false;
        };
        self.grants.remove(index);
        true
    }
}

#[derive(Debug)]
pub(super) struct WsTicketStore {
    hash_key: [u8; 32],
    tickets: VecDeque<WsTicketRecord>,
    ticket_issues: HashMap<String, VecDeque<i64>>,
    active_connections: HashMap<String, (u64, usize)>,
}

#[derive(Debug)]
struct WsTicketRecord {
    ticket_hash: String,
    session_id: String,
    auth_epoch: u64,
    expires_at_unix: i64,
}

impl WsTicketStore {
    pub(super) fn new() -> Self {
        Self {
            hash_key: random_key_32(),
            tickets: VecDeque::new(),
            ticket_issues: HashMap::new(),
            active_connections: HashMap::new(),
        }
    }

    pub(super) fn issue(&mut self, session: &SessionRecord) -> Option<String> {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        self.tickets
            .retain(|ticket| ticket.expires_at_unix > now_unix);
        self.tickets.retain(|ticket| {
            ticket.session_id != session.session_id || ticket.auth_epoch == session.auth_epoch
        });
        if self
            .tickets
            .iter()
            .filter(|ticket| {
                ticket.session_id == session.session_id && ticket.auth_epoch == session.auth_epoch
            })
            .count()
            >= MAX_PENDING_WS_TICKETS_PER_SESSION
        {
            return None;
        }
        let issue_window = self
            .ticket_issues
            .entry(session.session_id.clone())
            .or_default();
        issue_window.retain(|issued_at| {
            *issued_at > now_unix.saturating_sub(WS_TICKET_ISSUE_WINDOW_SECONDS)
        });
        if issue_window.len() >= MAX_WS_TICKET_ISSUES_PER_WINDOW {
            return None;
        }
        issue_window.push_back(now_unix);
        while self.tickets.len() >= MAX_WS_TICKETS {
            self.tickets.pop_front();
        }
        let ticket = token("scws", 32);
        self.tickets.push_back(WsTicketRecord {
            ticket_hash: keyed_token_hash(&self.hash_key, "websocket", &ticket),
            session_id: session.session_id.clone(),
            auth_epoch: session.auth_epoch,
            expires_at_unix: now_unix.saturating_add(WS_TICKET_TTL_SECONDS),
        });
        Some(ticket)
    }

    pub(super) fn consume(&mut self, ticket: &str, session: &SessionRecord) -> bool {
        if !valid_local_token(ticket, "scws") {
            return false;
        }
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        self.tickets
            .retain(|record| record.expires_at_unix > now_unix);
        let candidate = keyed_token_hash(&self.hash_key, "websocket", ticket);
        let Some(index) = self.tickets.iter().position(|record| {
            record.session_id == session.session_id
                && record.auth_epoch == session.auth_epoch
                && bool::from(subtle::ConstantTimeEq::ct_eq(
                    record.ticket_hash.as_bytes(),
                    candidate.as_bytes(),
                ))
        }) else {
            return false;
        };
        self.tickets.remove(index);
        true
    }

    pub(super) fn acquire_connection(&mut self, session: &SessionRecord) -> bool {
        let active = self
            .active_connections
            .entry(session.session_id.clone())
            .or_insert((session.auth_epoch, 0));
        if active.0 != session.auth_epoch {
            *active = (session.auth_epoch, 0);
        }
        if active.1 >= MAX_CONCURRENT_WS_PER_SESSION {
            return false;
        }
        active.1 += 1;
        true
    }

    pub(super) fn release_connection(&mut self, session_id: &str, auth_epoch: u64) {
        let remove = if let Some((epoch, count)) = self.active_connections.get_mut(session_id) {
            if *epoch != auth_epoch {
                return;
            }
            *count = count.saturating_sub(1);
            *count == 0
        } else {
            false
        };
        if remove {
            self.active_connections.remove(session_id);
        }
    }
}

pub(crate) struct WsConnectionLease {
    pub(super) tickets: Arc<StdMutex<WsTicketStore>>,
    pub(super) session_id: String,
    pub(super) auth_epoch: u64,
}

impl Drop for WsConnectionLease {
    fn drop(&mut self) {
        if let Ok(mut tickets) = self.tickets.lock() {
            tickets.release_connection(&self.session_id, self.auth_epoch);
        }
    }
}

pub(super) fn valid_bootstrap_runtime(runtime: &str) -> bool {
    matches!(runtime, "browser" | "tauri-android")
}

fn valid_local_token(value: &str, prefix: &str) -> bool {
    value
        .strip_prefix(prefix)
        .and_then(|value| value.strip_prefix('_'))
        .is_some_and(|value| {
            (32..=256).contains(&value.len())
                && value
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        })
}
