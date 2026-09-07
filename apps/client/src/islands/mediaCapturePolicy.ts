import type { ActiveShare, MediaBlobQueueItem } from "./mediaSession.js";

export function estimatedUncompressedBytes(
  share: ActiveShare | null,
  durationMs: number,
): number {
  if (!share) return 0;
  const seconds = Math.max(0.001, durationMs / 1_000);
  const videoBytes =
    share.screen || share.camera
      ? share.profile.width *
        share.profile.height *
        share.profile.fps *
        4 *
        seconds
      : 0;
  const audioBytes =
    share.microphone || share.systemAudio ? 48_000 * 2 * 2 * seconds : 0;
  return Math.max(1, Math.round(videoBytes + audioBytes));
}

export function applyVideoContentHint(
  stream: MediaStream,
  hint: "detail" | "motion",
): void {
  for (const track of stream.getVideoTracks()) {
    try {
      track.contentHint = hint;
    } catch {
      // Older WebViews expose the property but reject assignments.
    }
  }
}

export function usesAttentionFrames(share: ActiveShare): boolean {
  return (
    share.screen && !share.camera && !share.microphone && !share.systemAudio
  );
}

export function isFrameStreamMimeType(mimeType: string): boolean {
  return mimeType.split(";", 1)[0]?.trim().toLowerCase() === "image/jpeg";
}

export function packetDurationMs(
  item: MediaBlobQueueItem,
  fallbackMs: number,
): number {
  if (!isFrameStreamMimeType(item.mimeType)) return fallbackMs;
  // Frame packets carry the real capture cadence; recorder slices carry the
  // recorder's slice length.
  const delta =
    item.frameDeltaMs && item.frameDeltaMs > 0 ? item.frameDeltaMs : fallbackMs;
  return Math.min(5_000, Math.max(1, delta));
}
