//! Dedicated Iroh media channel with automatic capsule fallback.
//!
//! Live media batches ride `comms-app/media/1` on a persistent peer
//! connection: one bidirectional stream per batch, ranked by QUIC stream
//! priority so complete frames overtake queued progressive refinements when
//! both are buffered. Peers that do not negotiate the media ALPN, and channels
//! that fail mid-session, transparently fall back to the normal capsule
//! request/response path during the failure cooldown.

use anyhow::{Context, Result, bail};
use iroh::Endpoint;
use iroh::endpoint::Connection;
use serde_json::Value;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;
use tokio::task::JoinSet;
use tokio::time;

use super::capsule;
use super::peer_ingress;
use crate::domain::state::AppState;

pub(crate) const MEDIA_ALPN: &[u8] = b"comms-app/media/1";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const STREAM_TIMEOUT: Duration = Duration::from_secs(4);
const MAX_MEDIA_JSON_BYTES: usize = capsule::MAX_CAPSULE_JSON_BYTES;
const MAX_MEDIA_RESPONSE_JSON_BYTES: usize = MAX_MEDIA_JSON_BYTES + 64 * 1024;
/// After a failed media-channel attempt, prefer the capsule path this long.
const FAILURE_COOLDOWN: Duration = Duration::from_secs(30);
/// Buffered data from higher stream priorities is transmitted first.
const FULL_FRAME_STREAM_PRIORITY: i32 = 100;
const REFINEMENT_STREAM_PRIORITY: i32 = 0;

/// Viewing-oriented rank of an outbound media batch.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum FramePriority {
    /// Progressive refinements and dependent slices.
    Refinement,
    /// Complete pictures: standalone clips and canvas-resetting frames.
    FullFrame,
}

impl FramePriority {
    /// Complete pictures overtake queued refinements in QUIC's send buffer.
    fn stream_priority(self) -> i32 {
        match self {
            FramePriority::Refinement => REFINEMENT_STREAM_PRIORITY,
            FramePriority::FullFrame => FULL_FRAME_STREAM_PRIORITY,
        }
    }

    /// Every chunk of one recorder slice carries the same `standalone` flag,
    /// so the first packet of a payload decides the batch's rank.
    pub(crate) fn of_media_payload(payload: &Value) -> Self {
        let packet = match payload.get("kind").and_then(Value::as_str) {
            Some("iroh_media_packet") => payload.get("packet"),
            Some("iroh_media_packet_batch") => payload
                .get("packets")
                .and_then(Value::as_array)
                .and_then(|packets| packets.first()),
            _ => None,
        };
        match packet
            .and_then(|packet| packet.get("standalone"))
            .and_then(Value::as_bool)
        {
            Some(true) => FramePriority::FullFrame,
            _ => FramePriority::Refinement,
        }
    }
}

#[derive(Clone)]
pub(crate) struct MediaChannel {
    endpoint: Endpoint,
    shared: Arc<Mutex<ChannelState>>,
}

#[derive(Default)]
struct ChannelState {
    target_addr: String,
    connection: Option<Connection>,
    disabled_until: Option<Instant>,
}

impl MediaChannel {
    pub(crate) fn new(endpoint: Endpoint) -> Self {
        Self {
            endpoint,
            shared: Arc::new(Mutex::new(ChannelState::default())),
        }
    }

    /// Deliver one media request over the dedicated channel. The caller falls
    /// back to the normal capsule path when this fails.
    pub(crate) async fn send_request(
        &self,
        encoded_endpoint_addr: &str,
        body: &Value,
        priority: FramePriority,
    ) -> Result<Value> {
        let outcome = match self.connection_for(encoded_endpoint_addr).await {
            Ok(connection) => exchange(&connection, body, priority).await,
            Err(error) => Err(error),
        };
        if outcome.is_err() {
            // Either the handshake or the stream failed: defer to the capsule
            // path until the peer has had time to recover.
            let mut state = self.shared.lock().await;
            state.connection = None;
            state.disabled_until = Some(Instant::now() + FAILURE_COOLDOWN);
        }
        outcome
    }

    /// True while the channel defers to the capsule path after a failure.
    #[cfg(test)]
    pub(crate) async fn cooling_down(&self) -> bool {
        self.shared
            .lock()
            .await
            .disabled_until
            .is_some_and(|until| Instant::now() < until)
    }

    async fn connection_for(&self, encoded_endpoint_addr: &str) -> Result<Connection> {
        let mut state = self.shared.lock().await;
        if state
            .disabled_until
            .is_some_and(|until| Instant::now() < until)
        {
            bail!("media channel is cooling down after a failed attempt");
        }
        if state.target_addr != encoded_endpoint_addr {
            state.connection = None;
            state.target_addr = encoded_endpoint_addr.to_string();
        }
        if let Some(connection) = state.connection.clone() {
            return Ok(connection);
        }
        let endpoint_addr = capsule::decode_endpoint_addr(encoded_endpoint_addr)?;
        let connection = time::timeout(
            CONNECT_TIMEOUT,
            self.endpoint.connect(endpoint_addr, MEDIA_ALPN),
        )
        .await
        .context("timed out connecting to the peer media channel")?
        .context("peer media channel is unavailable")?;
        state.connection = Some(connection.clone());
        Ok(connection)
    }

    pub(crate) async fn close(&self) {
        let mut state = self.shared.lock().await;
        if let Some(connection) = state.connection.take() {
            connection.close(0u32.into(), b"media channel closed");
        }
        state.disabled_until = None;
    }
}

async fn exchange(connection: &Connection, body: &Value, priority: FramePriority) -> Result<Value> {
    let request = serde_json::to_vec(body).context("failed to serialize media request")?;
    if request.len() > MAX_MEDIA_JSON_BYTES {
        bail!("media channel request is too large");
    }
    let (mut send, mut recv) = connection
        .open_bi()
        .await
        .context("failed to open media stream")?;
    // Complete pictures overtake queued refinements in QUIC's send buffer.
    let _ = send.set_priority(priority.stream_priority());
    time::timeout(STREAM_TIMEOUT, send.write_all(&request))
        .await
        .context("timed out writing the media request")?
        .context("failed to write the media request")?;
    send.finish()
        .context("failed to finish the media request")?;
    let response = time::timeout(
        STREAM_TIMEOUT,
        recv.read_to_end(MAX_MEDIA_RESPONSE_JSON_BYTES),
    )
    .await
    .context("timed out waiting for the media acknowledgement")?
    .context("failed to read the media acknowledgement")?;
    serde_json::from_slice(&response).context("failed to parse the media acknowledgement")
}

/// Serve media batches on a negotiated media connection. Each batch rides its
/// own bidirectional stream and is dispatched exactly like a capsule request,
/// so acknowledgement semantics stay identical across both transports.
pub(crate) async fn handle_media_connection(state: AppState, connection: Connection) {
    let Some(admission) = peer_ingress::peer_admission(&state, &connection.remote_id()) else {
        return;
    };
    let mut streams = JoinSet::new();
    loop {
        while streams.try_join_next().is_some() {}
        let Ok((send, recv)) = connection.accept_bi().await else {
            break;
        };
        let state = state.clone();
        let admission = admission.clone();
        streams.spawn(async move {
            peer_ingress::handle_envelope_exchange(&state, &admission, send, recv).await;
        });
    }
    streams.shutdown().await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::applets::crypto::{derive_invite_pairing, encrypt_payload};
    use crate::applets::iroh_media::{
        IrohMediaPacketBatchInput, MediaControl, MediaControlEvent, MediaPacket, MediaStreamKind,
        PROTOCOL_VERSION, packet_batch_payload, payload,
    };
    use crate::domain::config::CliOptions;
    use crate::support::util::random_id;
    use crate::transport::capsule::{CapsuleTransport, encode_endpoint_addr};
    use crate::transport::peer_ingress::start_capsule_accept_loop;
    use iroh::SecretKey;
    use iroh::endpoint::presets;
    use serde_json::json;
    use zeroize::Zeroizing;

    #[test]
    fn complete_pictures_outrank_progressive_refinements() {
        assert_eq!(
            FramePriority::of_media_payload(&packet_batch_payload(IrohMediaPacketBatchInput {
                packets: vec![media_packet(true)],
            })),
            FramePriority::FullFrame
        );
        assert_eq!(
            FramePriority::of_media_payload(&packet_batch_payload(IrohMediaPacketBatchInput {
                packets: vec![media_packet(false)],
            })),
            FramePriority::Refinement
        );
        assert_eq!(
            FramePriority::of_media_payload(&payload(media_control())),
            FramePriority::Refinement
        );
        assert!(
            FramePriority::FullFrame.stream_priority()
                > FramePriority::Refinement.stream_priority()
        );
    }

    #[tokio::test]
    async fn media_channel_round_trips_and_reuses_the_peer_connection() {
        let server = Endpoint::builder(presets::Minimal)
            .alpns(vec![capsule::ALPN.to_vec(), MEDIA_ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let addr = encode_endpoint_addr(&server.addr()).unwrap();
        let responder = tokio::spawn(async move {
            // One connection serves both requests: the channel must reuse it.
            let incoming = server.accept().await.unwrap();
            let connection = incoming.await.unwrap();
            assert_eq!(connection.alpn(), MEDIA_ALPN);
            for _ in 0..2 {
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                let request = recv.read_to_end(MAX_MEDIA_JSON_BYTES).await.unwrap();
                assert!(!request.is_empty());
                send.write_all(br#"{"accepted":true,"via":"media"}"#)
                    .await
                    .unwrap();
                send.finish().unwrap();
                // A delivery barrier: without it the final acknowledgement can
                // still be buffered when the fixture closes the endpoint.
                send.stopped().await.unwrap();
            }
            server.close().await;
        });
        let client = Endpoint::builder(presets::Minimal)
            .secret_key(SecretKey::generate())
            .alpns(vec![capsule::ALPN.to_vec(), MEDIA_ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let channel = MediaChannel::new(client.clone());
        for _ in 0..2 {
            let response = tokio::time::timeout(
                Duration::from_secs(5),
                channel.send_request(
                    &addr,
                    &json!({ "media": "frame" }),
                    FramePriority::FullFrame,
                ),
            )
            .await
            .expect("media round trip should finish")
            .unwrap();
            assert_eq!(response["via"], json!("media"));
            assert!(!channel.cooling_down().await);
        }
        channel.close().await;
        client.close().await;
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn media_channel_falls_back_when_the_peer_lacks_the_media_alpn() {
        // The peer only speaks the normal capsule ALPN, like an older build.
        let server = Endpoint::builder(presets::Minimal)
            .alpns(vec![capsule::ALPN.to_vec()])
            .bind()
            .await
            .unwrap();
        let server_addr = encode_endpoint_addr(&server.addr()).unwrap();
        let responder = tokio::spawn(async move {
            // The rejected media handshake still surfaces as an accepted
            // connection attempt, so keep accepting until one completes.
            loop {
                let Some(incoming) = server.accept().await else {
                    break;
                };
                let Ok(connection) = incoming.await else {
                    continue;
                };
                let (mut send, mut recv) = connection.accept_bi().await.unwrap();
                let request = recv.read_to_end(MAX_MEDIA_JSON_BYTES).await.unwrap();
                assert!(!request.is_empty());
                send.write_all(br#"{"accepted":true,"via":"capsule"}"#)
                    .await
                    .unwrap();
                send.finish().unwrap();
                send.stopped().await.unwrap();
                break;
            }
            server.close().await;
        });

        let transport = CapsuleTransport::bind_local_test().await.unwrap();
        let started = Instant::now();
        let media = transport
            .send_media_json(
                &server_addr,
                &json!({ "media": "frame" }),
                FramePriority::FullFrame,
            )
            .await;
        assert!(media.is_err(), "media ALPN should not negotiate");
        assert!(
            started.elapsed() < Duration::from_secs(8),
            "the failed media attempt must stay bounded so fallback stays useful"
        );
        assert!(transport.media_channel().cooling_down().await);

        // The same envelope over the normal capsule path (the fallback) works,
        // and a cooled-down channel defers without another handshake.
        let fallback = transport
            .send_json(&server_addr, &json!({ "media": "frame" }))
            .await
            .unwrap();
        assert_eq!(fallback["via"], json!("capsule"));
        let cooled = transport
            .send_media_json(
                &server_addr,
                &json!({ "media": "frame" }),
                FramePriority::FullFrame,
            )
            .await;
        assert!(cooled.is_err());
        transport.close().await;
        responder.await.unwrap();
    }

    #[tokio::test]
    async fn unselected_verified_contact_can_ring_over_the_media_channel() {
        let root = std::env::temp_dir().join(random_id("media-channel"));
        tokio::fs::create_dir_all(&root).await.unwrap();
        let (sender, receiver) = tokio::join!(fixture(&root, "sender"), fixture(&root, "receiver"));
        let pairing = link(&sender, &receiver);
        link(&receiver, &sender);
        {
            let mut inner = receiver.write_inner();
            inner
                .settings
                .contacts
                .push(crate::domain::config::ContactSettings {
                    relationship_id: "contact".into(),
                    pairing_id: pairing.pairing_id.clone(),
                    nickname: "Peer A".into(),
                    verified: true,
                    last_seen_at: String::new(),
                    label: String::new(),
                });
            inner.settings.peer.pairing_id = "different-selected-contact".into();
        }
        let ingress = start_capsule_accept_loop(receiver.clone());

        let response = sender
            .capsule
            .send_media_json(
                &encode_endpoint_addr(&receiver.capsule.endpoint().addr()).unwrap(),
                &seal(&pairing, payload(media_control())),
                FramePriority::Refinement,
            )
            .await
            .expect("the sealed control envelope should dispatch over the media channel");
        assert_eq!(response["accepted"], json!(true));
        let snapshot = receiver.read_inner().media_session_snapshot("test-window");
        assert_eq!(snapshot.call_state, "incoming");
        assert_eq!(snapshot.incoming[0].pairing_id, pairing.pairing_id);

        sender.capsule.close().await;
        receiver.capsule.close().await;
        ingress.await.unwrap();
        tokio::fs::remove_dir_all(root).await.unwrap();
    }

    struct LinkedPairing {
        pairing_id: String,
        secret: Zeroizing<[u8; 32]>,
    }

    async fn fixture(root: &std::path::Path, label: &str) -> AppState {
        let dir = root.join(label);
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let mut state = AppState::new(CliOptions {
            host: "127.0.0.1".into(),
            port: 0,
            public_dir: dir.clone(),
            public_asset_hashes: None,
            state_dir: None,
            file_dir: None,
            temporary_file_root: Some(dir.clone()),
            history_export_dir: Some(dir.join("exports")),
            restore_checkpoint: false,
            restore_passphrase: None,
            storage: Default::default(),
            diagnostics_dir: None,
            instance_label: label.into(),
            native_bootstrap: false,
            android_app_private_profile: false,
            launch_browser: false,
            browser_executable: None,
        })
        .await
        .unwrap();
        state.capsule.close().await;
        state.capsule = CapsuleTransport::bind_local_test().await.unwrap();
        state
    }

    fn link(state: &AppState, remote: &AppState) -> LinkedPairing {
        let pairing = derive_invite_pairing("media-channel-a", "media-channel-b").unwrap();
        let pairing_id = pairing.pairing_id.clone();
        let secret = pairing.secret_owned();
        let mut inner = state.write_inner();
        inner.settings.peer.pairing_id.clone_from(&pairing_id);
        inner.settings.peer.verified = true;
        inner.settings.peer.capsule_addr =
            encode_endpoint_addr(&remote.capsule.endpoint().addr()).unwrap();
        let peer = inner.settings.peer.clone();
        inner.relationships.insert("contact".into(), peer);
        inner.allowed_pairing_ids.insert(pairing_id.clone());
        inner.pairings.insert(pairing_id.clone(), pairing.clone());
        inner.pairing = Some(pairing);
        LinkedPairing { pairing_id, secret }
    }

    fn seal(pairing: &LinkedPairing, media_payload: Value) -> Value {
        json!({
            "pairingId": pairing.pairing_id,
            "envelope": encrypt_payload(
                &pairing.pairing_id,
                &pairing.secret,
                "peer-a",
                "Peer A",
                media_payload,
            )
            .unwrap(),
        })
    }

    fn media_control() -> MediaControl {
        MediaControl {
            version: PROTOCOL_VERSION,
            session_id: "media-channel-session".to_string(),
            stream: MediaStreamKind::Control,
            event: MediaControlEvent::Invite,
            state: None,
            error: None,
            caption: None,
            signal: None,
        }
    }

    fn media_packet(standalone: bool) -> MediaPacket {
        use base64::Engine;
        use base64::engine::general_purpose::URL_SAFE_NO_PAD;
        MediaPacket {
            version: PROTOCOL_VERSION,
            session_id: "media-channel-session".to_string(),
            media_epoch: 1,
            stream: MediaStreamKind::Video,
            packet_id: "media-channel-packet".to_string(),
            sequence: 0,
            chunk_index: 0,
            chunk_count: 1,
            timestamp_ms: 1,
            duration_ms: 125,
            mime_type: "image/jpeg".to_string(),
            standalone,
            data_base64: URL_SAFE_NO_PAD.encode([0xff_u8, 0xd8, 0xff, 0xd9]),
        }
    }
}
