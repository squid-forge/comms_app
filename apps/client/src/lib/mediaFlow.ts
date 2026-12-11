const LIVE_EDGE_TARGET_SECONDS = 0.75;
const MAX_LIVE_EDGE_DRIFT_SECONDS = 2;
const FORCED_LIVE_EDGE_DRIFT_SECONDS = 1.5;
const LIVE_EDGE_CATCH_UP_SECONDS = 1.25;
export const LIVE_EDGE_CATCH_UP_RATE = 1.03;
const ALLOWED_MEDIA_PACKET_MIME_ESSENCES = new Set([
  "video/webm",
  "image/jpeg",
]);

export function mediaErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

interface ShareSourceState {
  screenEnabled?: boolean;
  cameraEnabled?: boolean;
  micEnabled?: boolean;
  systemAudioEnabled?: boolean;
}

interface ShareSourceSelection {
  screen: boolean;
  camera: boolean;
  microphone: boolean;
  systemAudio: boolean;
}

interface CallMediaSummaryState extends ShareSourceState {
  callState: string;
  localStream?: unknown;
  quality?: string;
  remoteReady?: boolean;
  remoteScreenEnabled?: boolean;
  remoteCameraEnabled?: boolean;
  remoteMicEnabled?: boolean;
  remoteSystemAudioEnabled?: boolean;
  remoteQuality?: string;
  remoteConnection?: string;
  pathLabel?: string;
  pathQuality?: "good" | "fair" | "poor" | "unknown";
}

export function shareSourcesChanged(
  state: ShareSourceState,
  selection: ShareSourceSelection,
): boolean {
  return (
    Boolean(state.screenEnabled) !== selection.screen ||
    Boolean(state.cameraEnabled) !== selection.camera ||
    Boolean(state.micEnabled) !== selection.microphone ||
    Boolean(state.systemAudioEnabled) !==
      Boolean(selection.screen && selection.systemAudio)
  );
}

export function callMediaSummary(state: CallMediaSummaryState): string {
  if (state.callState === "inviting")
    return "Waiting for your contact to accept";
  if (state.callState === "reconnecting") return "Reconnecting to your contact";
  const summaries: string[] = [];
  if (state.localStream) {
    summaries.push(
      `Sending ${sourceSummary({
        screen: state.screenEnabled,
        camera: state.cameraEnabled,
        microphone: state.micEnabled,
        systemAudio: state.systemAudioEnabled,
      })}${qualitySuffix(state.quality)}`,
    );
  }
  const remoteSources = sourceSummary({
    screen: state.remoteScreenEnabled,
    camera: state.remoteCameraEnabled,
    microphone: state.remoteMicEnabled,
    systemAudio: state.remoteSystemAudioEnabled,
  });
  const remoteRoute = remoteRouteSuffix(state.remoteConnection);
  if (remoteSources !== "media") {
    summaries.push(
      `Receiving ${remoteSources}${qualitySuffix(state.remoteQuality)}${remoteRoute}`,
    );
  } else if (state.remoteReady) {
    summaries.push(`Receiving live stream${remoteRoute}`);
  }
  if (summaries.length) return summaries.join(" · ");
  if (state.callState === "streaming") return "Live media is connecting";
  return "Choose what to share to start streaming";
}

function sourceSummary({
  screen,
  camera,
  microphone,
  systemAudio,
}: {
  screen: boolean | undefined;
  camera: boolean | undefined;
  microphone: boolean | undefined;
  systemAudio: boolean | undefined;
}): string {
  const sources = [
    screen ? "screen" : "",
    camera ? "camera" : "",
    microphone ? "microphone" : "",
    systemAudio ? "system audio" : "",
  ].filter(Boolean);
  return sources.join(" + ") || "media";
}

function qualitySuffix(quality?: string): string {
  if (!quality) return "";
  return ` at ${quality[0]?.toUpperCase()}${quality.slice(1)}`;
}

/** Note when the peer's share reaches us over a relayed route. */
function remoteRouteSuffix(connection?: string): string {
  if (connection === "relay") return " over a relayed route";
  if (connection === "direct") return " over a direct route";
  return "";
}

interface StageStatusBadges {
  live: string;
  sources: string[];
  quality: string;
  path: string;
}

/**
 * Compact status chips for the presentation stage overlay. They describe the
 * feed that currently owns the stage: by default the incoming share whenever
 * it is live (its sources take precedence over the local share thumbnail),
 * or the viewer's own share when they have swapped the stage feed.
 */
export function stageStatusBadges(
  state: CallMediaSummaryState,
  featured: "remote" | "local" = "remote",
): StageStatusBadges {
  // An explicit "remote" still falls back to the local chips when no incoming
  // share is live, so the stage never describes a feed that is not there.
  const receiving = featured !== "local" && Boolean(state.remoteReady);
  return {
    live: receiving ? "Live" : state.localStream ? "Sharing" : "",
    sources: sourceBadges({
      screen: receiving ? state.remoteScreenEnabled : state.screenEnabled,
      camera: receiving ? state.remoteCameraEnabled : state.cameraEnabled,
      microphone: receiving ? state.remoteMicEnabled : state.micEnabled,
      systemAudio: receiving
        ? state.remoteSystemAudioEnabled
        : state.systemAudioEnabled,
    }),
    quality: qualityBadge(receiving ? state.remoteQuality : state.quality),
    path: receiving ? "" : pathBadge(state),
  };
}

function pathBadge(state: CallMediaSummaryState): string {
  if (!state.pathLabel) return "";
  if (state.pathQuality === "poor") return `${state.pathLabel} · weak`;
  return state.pathLabel;
}

function sourceBadges({
  screen,
  camera,
  microphone,
  systemAudio,
}: {
  screen: boolean | undefined;
  camera: boolean | undefined;
  microphone: boolean | undefined;
  systemAudio: boolean | undefined;
}): string[] {
  return [
    screen ? "Screen" : "",
    camera ? "Camera" : "",
    microphone ? "Mic" : "",
    systemAudio ? "System audio" : "",
  ].filter(Boolean);
}

function qualityBadge(quality?: string): string {
  if (quality === "high") return "High · 720p";
  if (quality === "balanced") return "Balanced · 480p";
  if (quality === "low") return "Low · 480p";
  return "";
}

/** Detach MSE resources promptly when a remote stream or epoch is reset. */
export function closeMediaSource(
  mediaSource: MediaSource | null,
  sourceBuffer: SourceBuffer | null,
): void {
  if (mediaSource?.readyState !== "open") return;
  if (sourceBuffer) {
    try {
      if (sourceBuffer.updating) sourceBuffer.abort();
      mediaSource.removeSourceBuffer(sourceBuffer);
    } catch {
      // The source may already have detached during an async error event.
    }
  }
  try {
    mediaSource.endOfStream();
  } catch {
    // Revoking the object URL still detaches a raced source.
  }
}

interface LivePlaybackInput {
  currentTime: number;
  bufferedStart: number;
  bufferedEnd: number;
  force?: boolean;
}

interface LivePlaybackAdjustment {
  seekTime: number | null;
  playbackRate: number;
}

export function livePlaybackAdjustment({
  currentTime,
  bufferedStart,
  bufferedEnd,
  force = false,
}: LivePlaybackInput): LivePlaybackAdjustment {
  if (
    ![currentTime, bufferedStart, bufferedEnd].every(Number.isFinite) ||
    bufferedEnd <= bufferedStart
  ) {
    return { seekTime: null, playbackRate: 1 };
  }

  const behind = bufferedEnd - currentTime;
  const outsideLiveRange =
    currentTime < bufferedStart || currentTime > bufferedEnd;
  const maxDrift = force
    ? FORCED_LIVE_EDGE_DRIFT_SECONDS
    : MAX_LIVE_EDGE_DRIFT_SECONDS;
  if (outsideLiveRange || behind > maxDrift) {
    return {
      seekTime: Math.max(bufferedStart, bufferedEnd - LIVE_EDGE_TARGET_SECONDS),
      playbackRate: 1,
    };
  }

  return {
    seekTime: null,
    playbackRate:
      behind > LIVE_EDGE_CATCH_UP_SECONDS ? LIVE_EDGE_CATCH_UP_RATE : 1,
  };
}

export function keepNewestMediaItems<T>(queue: T[], maxItems: number) {
  const keep = Math.max(1, maxItems);
  if (queue.length > keep) queue.splice(0, queue.length - keep);
  return queue;
}

export function isAllowedMediaPacketMimeType(mimeType: string): boolean {
  const essence = mimeType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_MEDIA_PACKET_MIME_ESSENCES.has(essence);
}
