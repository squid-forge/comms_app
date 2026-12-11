use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashSet;

pub(crate) const PROTOCOL_VERSION: u32 = 1;
const MAX_CONTROL_JSON_BYTES: usize = 16 * 1024;
const MAX_PACKET_JSON_BYTES: usize = 128 * 1024;
pub(crate) const MAX_PACKET_RAW_BYTES: usize = 48 * 1024;
const MAX_PACKET_BASE64_CHARS: usize = 65_536;
const MAX_PACKET_CHUNKS: u32 = 128;
pub(crate) const MAX_PACKET_BATCH_PACKETS: usize = 16;
const MAX_PACKET_BATCH_BASE64_CHARS: usize = MAX_PACKET_BATCH_PACKETS * MAX_PACKET_BASE64_CHARS;
pub(crate) const RECORDER_SLICE_MS: u32 = 1_000;
pub(crate) const MAX_PENDING_BLOBS: usize = 2;
const MAX_SESSION_ID_CHARS: usize = 120;
const MAX_PACKET_ID_CHARS: usize = 120;
const MAX_MIME_TYPE_CHARS: usize = 80;
const MAX_TEXT_CHARS: usize = 256;
const MAX_CAPTION_CHARS: usize = 500;
const MAX_LANGUAGE_TAG_CHARS: usize = 35;
const MAX_SIGNAL_SDP_CHARS: usize = 12 * 1024;
const MAX_SIGNAL_CANDIDATE_CHARS: usize = 1024;
const MAX_SIGNAL_MID_CHARS: usize = 64;
const MIN_FPS: u32 = 2;
const MAX_FPS: u32 = 24;
const MAX_BITRATE_KBPS: u32 = 4_000;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IrohMediaControlInput {
    pub control: MediaControl,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct IrohMediaPacketBatchInput {
    pub packets: Vec<MediaPacket>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MediaControl {
    pub version: u32,
    pub session_id: String,
    pub stream: MediaStreamKind,
    pub event: MediaControlEvent,
    #[serde(default)]
    pub state: Option<MediaState>,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub caption: Option<MediaCaption>,
    #[serde(default)]
    pub signal: Option<MediaSignal>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MediaCaption {
    pub sequence: u64,
    pub text: String,
    #[serde(default)]
    pub language: String,
}

/// One WebRTC negotiation message relayed between peers. The transport stays
/// account-free: offers, answers, and candidates ride the media control
/// channel while the audio/video itself travels peer to peer.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MediaSignal {
    pub kind: MediaSignalKind,
    #[serde(default)]
    pub sdp: String,
    #[serde(default)]
    pub candidate: String,
    #[serde(default)]
    pub sdp_mid: String,
    #[serde(default)]
    pub sdp_m_line_index: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MediaSignalKind {
    Offer,
    Answer,
    Candidate,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MediaStreamKind {
    Control,
    Muxed,
    Video,
    Audio,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MediaControlEvent {
    Invite,
    Accept,
    Decline,
    Start,
    Stop,
    State,
    Hangup,
    Error,
    Caption,
    Signal,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MediaState {
    #[serde(default)]
    pub media_epoch: u64,
    pub video: VideoState,
    pub audio: AudioState,
    pub connection: ConnectionState,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct VideoState {
    pub codec: VideoCodec,
    pub target_fps: u32,
    pub resolution: VideoResolution,
    pub merge_mode: MergeMode,
    pub quality: QualityPreset,
    pub feeds: VideoFeeds,
    #[serde(default)]
    pub webcam: Option<WebcamOverlay>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum VideoCodec {
    Vp8,
    Jpeg,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) enum VideoResolution {
    #[serde(rename = "480p")]
    P480,
    #[serde(rename = "720p")]
    P720,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum MergeMode {
    ScreenCamera,
    SideBySide,
    ScreenOnly,
    CameraOnly,
    AudioOnly,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum QualityPreset {
    Low,
    Balanced,
    High,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct VideoFeeds {
    pub screen: bool,
    pub camera: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WebcamOverlay {
    pub enabled: bool,
    pub position: OverlayPosition,
    pub size_percent: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum OverlayPosition {
    TopLeft,
    TopRight,
    BottomLeft,
    BottomRight,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct AudioState {
    pub codec: AudioCodec,
    pub microphone_enabled: bool,
    pub system_audio_enabled: bool,
    pub muxed: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum AudioCodec {
    Opus,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) enum ConnectionState {
    Direct,
    Relay,
    Disconnected,
    Unknown,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct MediaPacket {
    pub version: u32,
    pub session_id: String,
    #[serde(default)]
    pub media_epoch: u64,
    pub stream: MediaStreamKind,
    pub packet_id: String,
    pub sequence: u64,
    pub chunk_index: u32,
    pub chunk_count: u32,
    pub timestamp_ms: u64,
    pub duration_ms: u32,
    pub mime_type: String,
    #[serde(default)]
    pub standalone: bool,
    pub data_base64: String,
}

pub(crate) fn validate_control(control: &MediaControl) -> Result<(), String> {
    let bytes =
        serde_json::to_vec(control).map_err(|_| "invalid Iroh media control".to_string())?;
    if bytes.len() > MAX_CONTROL_JSON_BYTES {
        return Err("Iroh media control is too large".to_string());
    }
    if control.version != PROTOCOL_VERSION {
        return Err("unsupported Iroh media protocol version".to_string());
    }
    validate_text(&control.session_id, "session id", MAX_SESSION_ID_CHARS)?;
    if control.stream != MediaStreamKind::Control {
        return Err("Iroh media control must use the control stream".to_string());
    }
    if let Some(error) = control.error.as_deref() {
        validate_text(error, "error", MAX_TEXT_CHARS)?;
    }
    if let Some(state) = control.state.as_ref() {
        validate_state(state)?;
    }
    match (
        &control.event,
        control.caption.as_ref(),
        control.signal.as_ref(),
    ) {
        (MediaControlEvent::Caption, Some(caption), None) => {
            if caption.sequence == 0 {
                return Err("media caption sequence must be positive".to_string());
            }
            validate_text(&caption.text, "caption", MAX_CAPTION_CHARS)?;
            if !caption.language.is_empty() {
                validate_language_tag(&caption.language)?;
            }
            if control.state.is_some() || control.error.is_some() {
                return Err("media captions cannot include state or error fields".to_string());
            }
        }
        (MediaControlEvent::Caption, None, _) => {
            return Err("media caption text is required".to_string());
        }
        (MediaControlEvent::Signal, None, Some(signal)) => {
            validate_signal(signal)?;
            if control.state.is_some() || control.error.is_some() {
                return Err("media signals cannot include state or error fields".to_string());
            }
        }
        (MediaControlEvent::Signal, _, None) => {
            return Err("media signal data is required".to_string());
        }
        (_, Some(_), _) => {
            return Err("caption data is only allowed on media caption events".to_string());
        }
        (_, _, Some(_)) => {
            return Err("signal data is only allowed on media signal events".to_string());
        }
        _ => {}
    }
    if control.event == MediaControlEvent::Start
        && control
            .state
            .as_ref()
            .is_none_or(|state| state.media_epoch == 0)
    {
        return Err("Iroh media start requires a positive media epoch".to_string());
    }
    Ok(())
}

fn validate_language_tag(value: &str) -> Result<(), String> {
    if value.len() > MAX_LANGUAGE_TAG_CHARS
        || value.starts_with('-')
        || value.ends_with('-')
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
    {
        return Err("caption language tag is invalid".to_string());
    }
    Ok(())
}

fn validate_signal(signal: &MediaSignal) -> Result<(), String> {
    match signal.kind {
        MediaSignalKind::Offer | MediaSignalKind::Answer => {
            if signal.sdp.trim().is_empty() {
                return Err("media signal sdp is required".to_string());
            }
            if signal.sdp.len() > MAX_SIGNAL_SDP_CHARS {
                return Err("media signal sdp is too large".to_string());
            }
        }
        MediaSignalKind::Candidate => {
            if signal.candidate.trim().is_empty() {
                return Err("media signal candidate is required".to_string());
            }
            if signal.candidate.len() > MAX_SIGNAL_CANDIDATE_CHARS {
                return Err("media signal candidate is too large".to_string());
            }
        }
    }
    if signal.sdp_mid.len() > MAX_SIGNAL_MID_CHARS {
        return Err("media signal stream id is too large".to_string());
    }
    Ok(())
}

pub(crate) fn validate_packet(packet: &MediaPacket) -> Result<(), String> {
    let bytes = serde_json::to_vec(packet).map_err(|_| "invalid Iroh media packet".to_string())?;
    if bytes.len() > MAX_PACKET_JSON_BYTES {
        return Err("Iroh media packet is too large".to_string());
    }
    if packet.version != PROTOCOL_VERSION {
        return Err("unsupported Iroh media protocol version".to_string());
    }
    validate_text(&packet.session_id, "session id", MAX_SESSION_ID_CHARS)?;
    validate_text(&packet.packet_id, "packet id", MAX_PACKET_ID_CHARS)?;
    validate_text(&packet.mime_type, "MIME type", MAX_MIME_TYPE_CHARS)?;
    if packet.chunk_count == 0 || packet.chunk_count > MAX_PACKET_CHUNKS {
        return Err("Iroh media packet chunk count is invalid".to_string());
    }
    if packet.chunk_index >= packet.chunk_count {
        return Err("Iroh media packet chunk index is invalid".to_string());
    }
    if packet.duration_ms == 0 || packet.duration_ms > 5_000 {
        return Err("Iroh media packet duration is invalid".to_string());
    }
    validate_packet_mime(packet)?;
    if packet.data_base64.len() > MAX_PACKET_BASE64_CHARS {
        return Err("Iroh media packet chunk is too large".to_string());
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(packet.data_base64.as_bytes())
        .map_err(|_| "invalid Iroh media packet base64".to_string())?;
    if decoded.is_empty() || decoded.len() > MAX_PACKET_RAW_BYTES {
        return Err("Iroh media packet decoded chunk size is invalid".to_string());
    }
    Ok(())
}

pub(crate) fn validate_packet_batch(input: &IrohMediaPacketBatchInput) -> Result<(), String> {
    if input.packets.is_empty() {
        return Err("Iroh media packet batch is empty".to_string());
    }
    if input.packets.len() > MAX_PACKET_BATCH_PACKETS {
        return Err("Iroh media packet batch is too large".to_string());
    }
    let first_session_id = input.packets[0].session_id.as_str();
    let first_packet_id = input.packets[0].packet_id.as_str();
    let first_chunk_count = input.packets[0].chunk_count;
    let first = &input.packets[0];
    let mut encoded_bytes = 0usize;
    let mut indices = HashSet::with_capacity(input.packets.len());
    for packet in &input.packets {
        validate_packet(packet)?;
        if packet.session_id != first_session_id
            || packet.packet_id != first_packet_id
            || packet.chunk_count != first_chunk_count
            || packet.media_epoch != first.media_epoch
            || packet.stream != first.stream
            || packet.sequence != first.sequence
            || packet.timestamp_ms != first.timestamp_ms
            || packet.duration_ms != first.duration_ms
            || packet.mime_type != first.mime_type
            || packet.standalone != first.standalone
        {
            return Err("Iroh media packet batches must contain one recorder slice".to_string());
        }
        if !indices.insert(packet.chunk_index) {
            return Err("Iroh media packet batch contains a duplicate chunk".to_string());
        }
        encoded_bytes = encoded_bytes.saturating_add(packet.data_base64.len());
    }
    if encoded_bytes > MAX_PACKET_BATCH_BASE64_CHARS {
        return Err("Iroh media packet batch payload is too large".to_string());
    }
    Ok(())
}

pub(crate) fn payload(control: MediaControl) -> Value {
    json!({
        "kind": "iroh_media_control",
        "control": control,
    })
}

pub(crate) fn packet_payload(packet: MediaPacket) -> Value {
    json!({
        "kind": "iroh_media_packet",
        "packet": packet,
    })
}

pub(crate) fn packet_batch_payload(input: IrohMediaPacketBatchInput) -> Value {
    json!({
        "kind": "iroh_media_packet_batch",
        "packets": input.packets,
    })
}

fn validate_state(state: &MediaState) -> Result<(), String> {
    if !(MIN_FPS..=MAX_FPS).contains(&state.video.target_fps) {
        return Err("target FPS must be between 2 and 24".to_string());
    }
    if let Some(webcam) = state.video.webcam.as_ref()
        && !(10..=60).contains(&webcam.size_percent)
    {
        return Err("webcam overlay size must be between 10 and 60 percent".to_string());
    }
    let has_video = state.video.feeds.screen || state.video.feeds.camera;
    if state.video.merge_mode == MergeMode::AudioOnly && has_video {
        return Err("audio-only merge mode cannot include video feeds".to_string());
    }
    if matches!(state.video.codec, VideoCodec::Jpeg)
        && (state.video.target_fps > 8
            || !state.video.feeds.screen
            || state.video.feeds.camera
            || state.video.merge_mode != MergeMode::ScreenOnly
            || state.video.webcam.is_some()
            || state.audio.microphone_enabled
            || state.audio.system_audio_enabled)
    {
        return Err(
            "JPEG presentation state must be a screen-only change-driven frame stream".to_string(),
        );
    }
    let bitrate = video_bitrate_kbps(&state.video);
    if bitrate > MAX_BITRATE_KBPS {
        return Err("quality preset exceeds maximum bitrate".to_string());
    }
    Ok(())
}

fn video_bitrate_kbps(video: &VideoState) -> u32 {
    match (&video.resolution, &video.quality) {
        (VideoResolution::P480, QualityPreset::Low) => 650,
        (VideoResolution::P480, QualityPreset::Balanced) => 1_000,
        (VideoResolution::P480, QualityPreset::High) => 1_500,
        (VideoResolution::P720, QualityPreset::Low) => 1_200,
        (VideoResolution::P720, QualityPreset::Balanced) => 2_000,
        (VideoResolution::P720, QualityPreset::High) => 3_200,
    }
}

fn validate_packet_mime(packet: &MediaPacket) -> Result<(), String> {
    let essence = packet
        .mime_type
        .split(';')
        .next()
        .unwrap_or_default()
        .trim();
    let valid = match packet.stream {
        MediaStreamKind::Muxed | MediaStreamKind::Video => {
            essence.eq_ignore_ascii_case("video/webm") || essence.eq_ignore_ascii_case("image/jpeg")
        }
        MediaStreamKind::Audio => essence.eq_ignore_ascii_case("audio/webm"),
        MediaStreamKind::Control => false,
    };
    if valid {
        Ok(())
    } else {
        Err("Iroh media packet MIME type does not match stream".to_string())
    }
}

fn validate_text(value: &str, label: &str, max_chars: usize) -> Result<(), String> {
    if value.trim().is_empty() {
        return Err(format!("Iroh media {label} is required"));
    }
    if value.chars().count() > max_chars {
        return Err(format!("Iroh media {label} is too large"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn media_packet(mime_type: &str, standalone: bool) -> MediaPacket {
        MediaPacket {
            version: PROTOCOL_VERSION,
            session_id: "native-frame-test".to_string(),
            media_epoch: 1,
            stream: MediaStreamKind::Muxed,
            packet_id: "native-frame-packet".to_string(),
            sequence: 0,
            chunk_index: 0,
            chunk_count: 1,
            timestamp_ms: 1,
            duration_ms: 125,
            mime_type: mime_type.to_string(),
            standalone,
            data_base64: URL_SAFE_NO_PAD.encode([0xff_u8, 0xd8, 0xff, 0xd9]),
        }
    }

    fn caption_control(caption: Option<MediaCaption>) -> MediaControl {
        MediaControl {
            version: PROTOCOL_VERSION,
            session_id: "media-caption-test".to_string(),
            stream: MediaStreamKind::Control,
            event: MediaControlEvent::Caption,
            state: None,
            error: None,
            caption,
            signal: None,
        }
    }

    #[test]
    fn captions_are_explicit_bounded_and_orderable() {
        assert!(
            validate_control(&caption_control(Some(MediaCaption {
                sequence: 1,
                text: "Speaker: production status is green".to_string(),
                language: "en-US".to_string(),
            })))
            .is_ok()
        );
        assert!(validate_control(&caption_control(None)).is_err());
        assert!(
            validate_control(&caption_control(Some(MediaCaption {
                sequence: 0,
                text: "stale".to_string(),
                language: String::new(),
            })))
            .is_err()
        );
        assert!(
            validate_control(&caption_control(Some(MediaCaption {
                sequence: 2,
                text: "x".repeat(MAX_CAPTION_CHARS + 1),
                language: String::new(),
            })))
            .is_err()
        );
    }

    #[test]
    fn jpeg_frames_support_full_frames_and_ordered_progressive_layers() {
        assert!(validate_packet(&media_packet("image/jpeg", true)).is_ok());
        assert!(validate_packet(&media_packet("image/jpeg", false)).is_ok());
        assert!(validate_packet(&media_packet("image/png", true)).is_err());
        let mut zero_duration = media_packet("image/jpeg", true);
        zero_duration.duration_ms = 0;
        assert!(validate_packet(&zero_duration).is_err());
    }

    #[test]
    fn jpeg_state_is_restricted_to_change_driven_screen_only_presentations() {
        let mut state = MediaState {
            media_epoch: 1,
            video: VideoState {
                codec: VideoCodec::Jpeg,
                target_fps: 8,
                resolution: VideoResolution::P720,
                merge_mode: MergeMode::ScreenOnly,
                quality: QualityPreset::High,
                feeds: VideoFeeds {
                    screen: true,
                    camera: false,
                },
                webcam: None,
            },
            audio: AudioState {
                codec: AudioCodec::Opus,
                microphone_enabled: false,
                system_audio_enabled: false,
                muxed: true,
            },
            connection: ConnectionState::Unknown,
        };
        assert!(validate_state(&state).is_ok());
        state.audio.microphone_enabled = true;
        assert!(validate_state(&state).is_err());
    }
}
