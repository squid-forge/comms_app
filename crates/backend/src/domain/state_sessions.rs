//! Local browser-session creation, validation, persistence, and credential rotation.

use super::*;

impl InnerState {
    pub(crate) fn create_session(&mut self, role: Role) -> (String, String, String) {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        let auth_epoch = self.auth_epoch;
        self.sessions.retain(|_, session| {
            session.absolute_expires_at_unix > now_unix
                && session.idle_expires_at_unix > now_unix
                && session.auth_epoch == auth_epoch
        });
        while self.sessions.len() >= MAX_ACTIVE_SESSIONS {
            if !evict_oldest_session(&mut self.sessions) {
                break;
            }
        }
        let access_token = token("oss", 40);
        let request_proof = token("proof", 40);
        let token_hash = keyed_token_hash(&self.session_hash_key, "session", &access_token);
        let request_proof_hash =
            keyed_token_hash(&self.session_hash_key, "session-proof", &request_proof);
        let absolute_expires_at = now_unix.saturating_add(SESSION_TTL_SECONDS);
        let idle_expires_at = now_unix
            .saturating_add(SESSION_IDLE_TTL_SECONDS)
            .min(absolute_expires_at);
        let session_id = token("session", 18);
        self.sessions.insert(
            token_hash,
            SessionRecord {
                session_id: session_id.clone(),
                role,
                issued_at_unix: now_unix,
                last_seen_at_unix: now_unix,
                idle_expires_at_unix: idle_expires_at,
                absolute_expires_at_unix: absolute_expires_at,
                auth_epoch: self.auth_epoch,
                request_proof_hash,
            },
        );
        (access_token, request_proof, session_id)
    }

    pub(crate) fn rotate_session_credentials(
        &mut self,
        access_token: &str,
        request_proof: &str,
        session_id: &str,
        auth_epoch: u64,
    ) -> Option<(String, String, SessionRecord)> {
        let old_hash = keyed_token_hash(&self.session_hash_key, "session", access_token);
        let existing = self.sessions.get(&old_hash)?;
        let presented_proof =
            keyed_token_hash(&self.session_hash_key, "session-proof", request_proof);
        if existing.session_id != session_id
            || existing.auth_epoch != auth_epoch
            || existing.request_proof_hash.is_empty()
            || !bool::from(subtle::ConstantTimeEq::ct_eq(
                existing.request_proof_hash.as_bytes(),
                presented_proof.as_bytes(),
            ))
        {
            return None;
        }
        let mut session = self.sessions.remove(&old_hash)?;
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        if session.absolute_expires_at_unix <= now_unix
            || session.idle_expires_at_unix <= now_unix
            || session.auth_epoch != self.auth_epoch
        {
            return None;
        }
        let access_token = token("oss", 40);
        let request_proof = token("proof", 40);
        let token_hash = keyed_token_hash(&self.session_hash_key, "session", &access_token);
        session.request_proof_hash =
            keyed_token_hash(&self.session_hash_key, "session-proof", &request_proof);
        session.last_seen_at_unix = now_unix;
        session.idle_expires_at_unix = now_unix
            .saturating_add(SESSION_IDLE_TTL_SECONDS)
            .min(session.absolute_expires_at_unix);
        self.sessions.insert(token_hash, session.clone());
        Some((access_token, request_proof, session))
    }

    #[cfg(test)]
    pub(crate) fn session_for_token(&mut self, token: &str) -> Option<SessionRecord> {
        self.session_for_token_and_proof(token, None)
    }

    #[cfg(test)]
    pub(crate) fn session_for_token_with_proof(
        &mut self,
        token: &str,
        request_proof: &str,
    ) -> Option<SessionRecord> {
        self.session_for_token_and_proof(token, Some(request_proof))
    }

    #[cfg(test)]
    fn session_for_token_and_proof(
        &mut self,
        token: &str,
        request_proof: Option<&str>,
    ) -> Option<SessionRecord> {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        self.session_for_token_and_proof_at(token, request_proof, now_unix)
    }

    pub(super) fn session_for_token_and_proof_at(
        &mut self,
        token: &str,
        request_proof: Option<&str>,
        now_unix: i64,
    ) -> Option<SessionRecord> {
        let token_hash = keyed_token_hash(&self.session_hash_key, "session", token);
        let session = self.sessions.get(&token_hash)?;
        if session.absolute_expires_at_unix <= now_unix
            || session.idle_expires_at_unix <= now_unix
            || session.auth_epoch != self.auth_epoch
        {
            self.sessions.remove(&token_hash);
            return None;
        }
        if let Some(request_proof) = request_proof {
            let candidate =
                keyed_token_hash(&self.session_hash_key, "session-proof", request_proof);
            if session.request_proof_hash.is_empty()
                || !bool::from(subtle::ConstantTimeEq::ct_eq(
                    session.request_proof_hash.as_bytes(),
                    candidate.as_bytes(),
                ))
            {
                return None;
            }
        }
        let session = self.sessions.get_mut(&token_hash)?;
        session.last_seen_at_unix = now_unix;
        session.idle_expires_at_unix = now_unix
            .saturating_add(SESSION_IDLE_TTL_SECONDS)
            .min(session.absolute_expires_at_unix);
        Some(session.clone())
    }

    pub(super) fn current_session_for_token_and_proof(
        &self,
        token: &str,
        request_proof: Option<&str>,
        now_unix: i64,
    ) -> Option<SessionRecord> {
        let token_hash = keyed_token_hash(&self.session_hash_key, "session", token);
        let session = self.sessions.get(&token_hash)?;
        if session.absolute_expires_at_unix <= now_unix
            || session.idle_expires_at_unix <= now_unix
            || session.auth_epoch != self.auth_epoch
        {
            return None;
        }
        if let Some(request_proof) = request_proof {
            let candidate =
                keyed_token_hash(&self.session_hash_key, "session-proof", request_proof);
            if session.request_proof_hash.is_empty()
                || !bool::from(subtle::ConstantTimeEq::ct_eq(
                    session.request_proof_hash.as_bytes(),
                    candidate.as_bytes(),
                ))
            {
                return None;
            }
        }
        Some(session.clone())
    }

    pub(crate) fn revoke_all_sessions(&mut self) {
        self.sessions.clear();
        self.auth_epoch = self.auth_epoch.wrapping_add(1);
    }

    pub(crate) fn refresh_session_by_id(&mut self, session_id: &str, auth_epoch: u64) -> bool {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        let current_epoch = self.auth_epoch;
        self.sessions.retain(|_, session| {
            session.absolute_expires_at_unix > now_unix
                && session.idle_expires_at_unix > now_unix
                && session.auth_epoch == current_epoch
        });
        let Some(session) = self
            .sessions
            .values_mut()
            .find(|session| session.session_id == session_id && session.auth_epoch == auth_epoch)
        else {
            return false;
        };
        session.last_seen_at_unix = now_unix;
        session.idle_expires_at_unix = now_unix
            .saturating_add(SESSION_IDLE_TTL_SECONDS)
            .min(session.absolute_expires_at_unix);
        true
    }
}

impl AppState {
    /// Authenticate a browser request without taking the global state write
    /// lock on the common path. The idle deadline is refreshed at most once a
    /// minute; WebSocket sessions also retain their independent durable tick.
    pub(crate) fn authenticate_session(
        &self,
        token: &str,
        request_proof: Option<&str>,
    ) -> Option<SessionRecord> {
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        let session = self.read_inner().current_session_for_token_and_proof(
            token,
            request_proof,
            now_unix,
        )?;
        if !session_request_refresh_due(&session, now_unix) {
            return Some(session);
        }
        self.write_inner()
            .session_for_token_and_proof_at(token, request_proof, now_unix)
    }

    /// Refresh a WebSocket-owned session and periodically make the idle bump
    /// durable. The global throttle avoids one state rewrite per socket tick.
    pub(crate) async fn refresh_ws_session(&self, session_id: &str, auth_epoch: u64) -> bool {
        let _mutation = self.persistent_mutation_lock.lock().await;
        if !self
            .write_inner()
            .refresh_session_by_id(session_id, auth_epoch)
        {
            return false;
        }
        let now_unix = OffsetDateTime::now_utc().unix_timestamp();
        let last_persisted = self
            .last_session_refresh_persisted_at_unix
            .load(Ordering::Relaxed);
        if now_unix.saturating_sub(last_persisted) < SESSION_REFRESH_PERSIST_INTERVAL_SECONDS {
            return true;
        }
        if self
            .last_session_refresh_persisted_at_unix
            .compare_exchange(
                last_persisted,
                now_unix,
                Ordering::AcqRel,
                Ordering::Relaxed,
            )
            .is_err()
        {
            return true;
        }
        if let Err(error) = self.persist().await {
            let _ = self
                .last_session_refresh_persisted_at_unix
                .compare_exchange(
                    now_unix,
                    last_persisted,
                    Ordering::AcqRel,
                    Ordering::Relaxed,
                );
            warn!(error = %error, "failed to persist refreshed WebSocket session");
        }
        true
    }
}
