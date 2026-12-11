import type { MediaQualityConfig, MediaView } from "./types.js";
import { isRecord, positiveNumber } from "./validation.ts";

export interface QualityProfile {
  quality: string;
  resolution: string;
  width: number;
  height: number;
  fps: number;
  videoBitrate: number;
  audioBitrate: number;
}

export interface RecorderBitrates {
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
  pressure: number;
}

const MIN_VIDEO_BITRATE = 32_000;

export function mediaQualityProfile(
  qualities: MediaQualityConfig[] | undefined,
  value: string,
): QualityProfile {
  const profile =
    qualities?.find((item) => item.quality === value) ??
    qualities?.find((item) => item.quality === "balanced") ??
    fallbackQualityProfile(value);
  return {
    quality: profile.quality,
    resolution: profile.resolution,
    width: positiveNumber(profile.width, 854),
    height: positiveNumber(profile.height, 480),
    fps: positiveNumber(profile.fps, 10),
    videoBitrate: positiveNumber(profile.videoBitrate, 48_000),
    audioBitrate: positiveNumber(profile.audioBitrate, 24_000),
  };
}

export function emptyRemoteShareView(): Partial<MediaView> {
  return {
    remoteScreenEnabled: false,
    remoteCameraEnabled: false,
    remoteMicEnabled: false,
    remoteSystemAudioEnabled: false,
    remoteQuality: "",
    remoteConnection: "",
  };
}

export function remoteShareView(
  state: Record<string, unknown> | null,
): Partial<MediaView> {
  const video = isRecord(state?.video) ? state.video : null;
  const feeds = isRecord(video?.feeds) ? video.feeds : null;
  const audio = isRecord(state?.audio) ? state.audio : null;
  const quality =
    typeof video?.quality === "string" &&
    ["low", "balanced", "high"].includes(video.quality)
      ? video.quality
      : "";
  const connection =
    typeof state?.connection === "string" &&
    ["direct", "relay", "disconnected", "unknown"].includes(state.connection)
      ? state.connection
      : "";
  return {
    remoteScreenEnabled: feeds?.screen === true,
    remoteCameraEnabled: feeds?.camera === true,
    remoteMicEnabled: audio?.microphoneEnabled === true,
    remoteSystemAudioEnabled: audio?.systemAudioEnabled === true,
    remoteQuality: quality,
    remoteConnection: connection,
  };
}

export function selectMediaRecorderMimeType(): string {
  const recorder = globalThis.MediaRecorder;
  if (!recorder?.isTypeSupported) return "";
  return (
    ["video/webm;codecs=vp8,opus", "video/webm"].find((mimeType) =>
      recorder.isTypeSupported(mimeType),
    ) ?? ""
  );
}

/**
 * Lower the video target when the encrypted peer route is backing up. Audio is
 * kept at the selected profile target because it is already small and speech
 * intelligibility is more important than the marginal bandwidth reduction.
 */
export function adaptiveRecorderBitrates(
  profile: QualityProfile,
  pressure: number,
): RecorderBitrates {
  const boundedPressure = Number.isFinite(pressure)
    ? Math.max(0, Math.min(1, pressure))
    : 0;
  const minimumVideo = Math.min(profile.videoBitrate, MIN_VIDEO_BITRATE);
  const videoScale = 1 - boundedPressure * 0.5;
  return {
    videoBitsPerSecond: Math.max(
      minimumVideo,
      Math.round((profile.videoBitrate * videoScale) / 1_000) * 1_000,
    ),
    audioBitsPerSecond: profile.audioBitrate,
    pressure: boundedPressure,
  };
}

function fallbackQualityProfile(value: string): QualityProfile {
  if (value === "high") {
    return {
      quality: "high",
      resolution: "720p",
      width: 1280,
      height: 720,
      fps: 24,
      videoBitrate: 220_000,
      audioBitrate: 24_000,
    };
  }
  if (value === "low") {
    return {
      quality: "low",
      resolution: "480p",
      width: 854,
      height: 480,
      fps: 10,
      videoBitrate: 48_000,
      audioBitrate: 24_000,
    };
  }
  return {
    quality: "balanced",
    resolution: "480p",
    width: 854,
    height: 480,
    fps: 15,
    videoBitrate: 96_000,
    audioBitrate: 24_000,
  };
}
