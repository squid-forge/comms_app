//! Media-session state transitions and packet authorization.

use super::*;

impl InnerState {
    pub(crate) fn register_media_session(
        &mut self,
        session_id: String,
        client_instance_id: String,
    ) -> Result<(), String> {
        let pairing_id = self.settings.peer.pairing_id.clone();
        if pairing_id.is_empty() {
            return Err("configure a peer before creating a media session".to_string());
        }
        if let Some(session) = self.active_media_session.as_ref() {
            let same_owner_draft = session.phase == MediaSessionPhase::Draft
                && session.owner_client_instance_id.as_deref() == Some(&client_instance_id);
            if !same_owner_draft {
                return Err(
                    "a media session is already active; resynchronize call state first".to_string(),
                );
            }
        }
        self.active_media_session = Some(ActiveMediaSession {
            session_id,
            pairing_id,
            phase: MediaSessionPhase::Draft,
            owner_client_instance_id: Some(client_instance_id),
            local_publishing: false,
            remote_publishing: false,
            local_media_epoch: 0,
            remote_media_epoch: 0,
            local_caption_sequence: 0,
            remote_caption_sequence: 0,
            revision: 0,
        });
        Ok(())
    }

    pub(crate) fn apply_media_control(
        &mut self,
        pairing_id: &str,
        control: &applets::iroh_media::MediaControl,
        direction: MediaControlDirection,
        client_instance_id: Option<&str>,
    ) -> Result<(), String> {
        use applets::iroh_media::MediaControlEvent;

        if pairing_id.is_empty() || pairing_id != self.settings.peer.pairing_id {
            return Err("media control does not match the active pairing".to_string());
        }
        if control.event == MediaControlEvent::Invite && direction == MediaControlDirection::Remote
        {
            if self.active_media_session.is_some() {
                return Err("a media session is already active".to_string());
            }
            self.active_media_session = Some(ActiveMediaSession {
                session_id: control.session_id.clone(),
                pairing_id: pairing_id.to_string(),
                phase: MediaSessionPhase::Incoming,
                owner_client_instance_id: None,
                local_publishing: false,
                remote_publishing: false,
                local_media_epoch: 0,
                remote_media_epoch: 0,
                local_caption_sequence: 0,
                remote_caption_sequence: 0,
                revision: 1,
            });
            return Ok(());
        }

        let session = self
            .active_media_session
            .as_ref()
            .filter(|session| {
                session.session_id == control.session_id && session.pairing_id == pairing_id
            })
            .ok_or_else(|| "media control does not match the active session".to_string())?;
        if direction == MediaControlDirection::Local {
            let client_instance_id = client_instance_id
                .ok_or_else(|| "local media control is missing its client owner".to_string())?;
            if session
                .owner_client_instance_id
                .as_deref()
                .is_some_and(|owner| owner != client_instance_id)
            {
                return Err("media session belongs to another client window".to_string());
            }
        }

        let media_epoch = control
            .state
            .as_ref()
            .map(|state| state.media_epoch)
            .unwrap_or_default();
        let allowed = match (&control.event, direction) {
            (MediaControlEvent::Invite, MediaControlDirection::Local) => {
                session.phase == MediaSessionPhase::Draft
            }
            (MediaControlEvent::Accept, MediaControlDirection::Local) => {
                session.phase == MediaSessionPhase::Incoming
            }
            (MediaControlEvent::Accept, MediaControlDirection::Remote) => {
                session.phase == MediaSessionPhase::Inviting
            }
            (MediaControlEvent::Decline, MediaControlDirection::Local) => {
                session.phase == MediaSessionPhase::Incoming
            }
            (MediaControlEvent::Decline, MediaControlDirection::Remote) => {
                session.phase == MediaSessionPhase::Inviting
            }
            (MediaControlEvent::Start, MediaControlDirection::Local) => {
                session.phase == MediaSessionPhase::Connected
                    && control.state.is_some()
                    && media_epoch > session.local_media_epoch
            }
            (MediaControlEvent::Start, MediaControlDirection::Remote) => {
                session.phase == MediaSessionPhase::Connected
                    && control.state.is_some()
                    && media_epoch > session.remote_media_epoch
            }
            (MediaControlEvent::Stop, MediaControlDirection::Local) => {
                session.phase == MediaSessionPhase::Connected && session.local_publishing
            }
            (MediaControlEvent::Stop, MediaControlDirection::Remote) => {
                session.phase == MediaSessionPhase::Connected && session.remote_publishing
            }
            (
                MediaControlEvent::State | MediaControlEvent::Error | MediaControlEvent::Caption,
                _,
            ) => session.phase == MediaSessionPhase::Connected,
            (MediaControlEvent::Hangup, _) => session.phase != MediaSessionPhase::Draft,
            _ => false,
        };
        if !allowed {
            return Err(format!(
                "remote/local media {:?} is not allowed from {:?}",
                control.event, session.phase
            ));
        }
        if matches!(
            control.event,
            MediaControlEvent::Decline | MediaControlEvent::Hangup
        ) {
            self.active_media_session = None;
            return Ok(());
        }

        let Some(session) = self.active_media_session.as_mut() else {
            return Err("active media session changed during control validation".to_string());
        };
        if direction == MediaControlDirection::Local {
            session.owner_client_instance_id = client_instance_id.map(str::to_string);
        }
        match &control.event {
            MediaControlEvent::Invite => session.phase = MediaSessionPhase::Inviting,
            MediaControlEvent::Accept => session.phase = MediaSessionPhase::Connected,
            MediaControlEvent::Start => {
                if direction == MediaControlDirection::Local {
                    session.local_publishing = true;
                    session.local_media_epoch = media_epoch;
                } else {
                    session.remote_publishing = true;
                    session.remote_media_epoch = media_epoch;
                }
            }
            MediaControlEvent::Stop => {
                if direction == MediaControlDirection::Local {
                    session.local_publishing = false;
                } else {
                    session.remote_publishing = false;
                }
            }
            MediaControlEvent::Caption => {
                let sequence = control
                    .caption
                    .as_ref()
                    .map(|caption| caption.sequence)
                    .unwrap_or_default();
                let latest = if direction == MediaControlDirection::Local {
                    &mut session.local_caption_sequence
                } else {
                    &mut session.remote_caption_sequence
                };
                if sequence <= *latest {
                    return Err("media caption sequence is stale".to_string());
                }
                *latest = sequence;
            }
            MediaControlEvent::State | MediaControlEvent::Error => {}
            MediaControlEvent::Decline | MediaControlEvent::Hangup => return Ok(()),
        }
        session.revision = session.revision.wrapping_add(1);
        Ok(())
    }

    pub(crate) fn authorize_local_media_control(
        &mut self,
        control: &applets::iroh_media::MediaControl,
        client_instance_id: &str,
    ) -> Result<bool, String> {
        use applets::iroh_media::MediaControlEvent;

        let pairing_id = self.settings.peer.pairing_id.as_str();
        let session = self
            .active_media_session
            .as_mut()
            .filter(|session| {
                session.session_id == control.session_id && session.pairing_id == pairing_id
            })
            .ok_or_else(|| "media control does not match the active session".to_string())?;
        let may_claim_incoming = session.phase == MediaSessionPhase::Incoming
            && matches!(
                control.event,
                MediaControlEvent::Accept | MediaControlEvent::Decline
            )
            && session.owner_client_instance_id.is_none();
        if may_claim_incoming {
            session.owner_client_instance_id = Some(client_instance_id.to_string());
        }
        if session.owner_client_instance_id.as_deref() != Some(client_instance_id) {
            return Err("media session belongs to another client window".to_string());
        }

        match control.event {
            MediaControlEvent::Invite if session.phase != MediaSessionPhase::Draft => {
                Err("media invitation is not in draft state".to_string())
            }
            MediaControlEvent::Accept | MediaControlEvent::Decline
                if session.phase != MediaSessionPhase::Incoming =>
            {
                Err("media invitation is not awaiting a local response".to_string())
            }
            MediaControlEvent::Start
                if session.phase != MediaSessionPhase::Connected
                    || control
                        .state
                        .as_ref()
                        .is_none_or(|state| state.media_epoch <= session.local_media_epoch) =>
            {
                Err("media start is not authorized for the current epoch".to_string())
            }
            MediaControlEvent::Stop
                if session.phase != MediaSessionPhase::Connected || !session.local_publishing =>
            {
                Err("local media publishing is not active".to_string())
            }
            MediaControlEvent::State | MediaControlEvent::Error | MediaControlEvent::Caption
                if session.phase != MediaSessionPhase::Connected =>
            {
                Err("media session is not connected".to_string())
            }
            MediaControlEvent::Hangup if session.phase == MediaSessionPhase::Draft => {
                Err("media session is not active".to_string())
            }
            _ => Ok(may_claim_incoming),
        }
    }

    pub(crate) fn authorize_local_media_packet(
        &self,
        session_id: &str,
        media_epoch: u64,
        client_instance_id: &str,
    ) -> Result<(), String> {
        let session = self
            .active_media_session
            .as_ref()
            .filter(|session| {
                session.session_id == session_id
                    && session.pairing_id == self.settings.peer.pairing_id
            })
            .ok_or_else(|| "media packet does not match the active session".to_string())?;
        if session.owner_client_instance_id.as_deref() != Some(client_instance_id) {
            return Err("media session belongs to another client window".to_string());
        }
        if session.phase != MediaSessionPhase::Connected || !session.local_publishing {
            return Err("local media publishing is not active".to_string());
        }
        if session.local_media_epoch != media_epoch {
            return Err("media packet epoch is stale".to_string());
        }
        Ok(())
    }

    pub(crate) fn authorize_remote_media_packet(
        &self,
        pairing_id: &str,
        session_id: &str,
        media_epoch: u64,
    ) -> Result<(), String> {
        let session = self
            .active_media_session
            .as_ref()
            .filter(|session| {
                session.session_id == session_id
                    && session.pairing_id == pairing_id
                    && pairing_id == self.settings.peer.pairing_id
            })
            .ok_or_else(|| "remote media packet does not match the active session".to_string())?;
        if session.phase != MediaSessionPhase::Connected || !session.remote_publishing {
            return Err("remote media publishing is not active".to_string());
        }
        if session.remote_media_epoch != media_epoch {
            return Err("remote media packet epoch is stale or unauthorized".to_string());
        }
        Ok(())
    }

    pub(crate) fn media_session_snapshot(
        &self,
        client_instance_id: &str,
    ) -> MediaSessionStateResponse {
        let Some(session) = self.active_media_session.as_ref() else {
            return MediaSessionStateResponse::idle();
        };
        let call_state = match session.phase {
            MediaSessionPhase::Draft => "idle",
            MediaSessionPhase::Inviting => "inviting",
            MediaSessionPhase::Incoming => "incoming",
            MediaSessionPhase::Connected
                if session.local_publishing || session.remote_publishing =>
            {
                "streaming"
            }
            MediaSessionPhase::Connected => "connected",
        };
        MediaSessionStateResponse {
            active: session.phase != MediaSessionPhase::Draft,
            session_id: Some(session.session_id.clone()),
            call_state: call_state.to_string(),
            accepted: session.phase == MediaSessionPhase::Connected,
            local_publishing: session.local_publishing,
            remote_publishing: session.remote_publishing,
            local_media_epoch: session.local_media_epoch,
            remote_media_epoch: session.remote_media_epoch,
            owner: session
                .owner_client_instance_id
                .as_deref()
                .is_some_and(|owner| owner == client_instance_id),
        }
    }
}
