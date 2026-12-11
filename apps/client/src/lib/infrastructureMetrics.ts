type ConnectionHealth = "offline" | "idle" | "good" | "fair" | "poor";

import type {
  PathAssessment,
  PathObservation,
  StreamPathKind,
} from "./streamPath.ts";

export interface InfrastructureMetricSample {
  at: number;
  uploadBps: number;
  downloadBps: number;
  peerRttMs: number;
  /** App-stream upload rate (media batches and peer envelopes). */
  appUploadBps?: number;
  /** App-stream download rate (WebSocket events). */
  appDownloadBps?: number;
  /** WebRTC upload rate, when the transport reports byte counts. */
  webrtcUploadBps?: number;
  /** WebRTC download rate, when the transport reports byte counts. */
  webrtcDownloadBps?: number;
}

export interface InfrastructureMetricsView {
  health: ConnectionHealth;
  healthLabel: string;
  bottleneck: string;
  uploadBps: number;
  downloadBps: number;
  peerRttMs: number;
  localRttMs: number;
  eventLoopLagMs: number;
  encoderMs: number;
  targetVideoBps: number;
  compressionPressure: number;
  compressionRatio: number;
  mediaQueueDepth: number;
  mediaQueueCapacity: number;
  droppedMediaItems: number;
  failedPeerRequests: number;
  updatedAt: number;
  history: InfrastructureMetricSample[];
  /** Candidate streaming paths ranked best-first. */
  pathRanking: PathAssessment[];
  /** The transport the share currently rides, if any. */
  activePath: StreamPathKind | "";
}

export type MediaTransportMetric =
  | {
      kind: "encoded";
      rawBytes: number;
      encodedBytes: number;
      durationMs: number;
    }
  | {
      kind: "encoder-config";
      targetVideoBps: number;
      compressionPressure: number;
    }
  | { kind: "sent"; bytes: number; durationMs: number }
  | { kind: "queue"; depth: number; capacity: number; dropped?: number }
  | { kind: "path"; observation: PathObservation }
  | { kind: "path-active"; path: StreamPathKind | "" };

export function emptyInfrastructureMetrics(): InfrastructureMetricsView {
  return {
    health: "idle",
    healthLabel: "Waiting for traffic",
    bottleneck: "No traffic measured yet",
    uploadBps: 0,
    downloadBps: 0,
    peerRttMs: 0,
    localRttMs: 0,
    eventLoopLagMs: 0,
    encoderMs: 0,
    targetVideoBps: 0,
    compressionPressure: 0,
    compressionRatio: 0,
    mediaQueueDepth: 0,
    mediaQueueCapacity: 0,
    droppedMediaItems: 0,
    failedPeerRequests: 0,
    updatedAt: 0,
    history: [],
    pathRanking: [],
    activePath: "",
  };
}

export function formatBitrate(bitsPerSecond: number): string {
  if (!Number.isFinite(bitsPerSecond) || bitsPerSecond <= 0) return "—";
  if (bitsPerSecond < 1_000)
    return `${Math.max(1, Math.round(bitsPerSecond))} b/s`;
  if (bitsPerSecond < 1_000_000)
    return `${(bitsPerSecond / 1_000).toFixed(bitsPerSecond < 10_000 ? 1 : 0)} Kb/s`;
  return `${(bitsPerSecond / 1_000_000).toFixed(bitsPerSecond < 10_000_000 ? 1 : 0)} Mb/s`;
}

export function formatMetricDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) return "—";
  if (milliseconds < 1) return "<1 ms";
  return `${Math.round(milliseconds)} ms`;
}

export function bandwidthChart(
  samples: readonly InfrastructureMetricSample[],
  width = 280,
  height = 72,
): { upload: string; download: string; peakBps: number } {
  if (!samples.length) return { upload: "", download: "", peakBps: 0 };
  const sampleRate = (
    sample: InfrastructureMetricSample,
    key: "uploadBps" | "downloadBps",
  ) => {
    const value = sample[key];
    return Number.isFinite(value) ? Math.max(0, value) : 0;
  };
  const peakBps = Math.max(
    1,
    ...samples.flatMap((sample) => [
      sampleRate(sample, "uploadBps"),
      sampleRate(sample, "downloadBps"),
    ]),
  );
  const points = (key: "uploadBps" | "downloadBps") =>
    samples
      .map((sample, index) => {
        const x =
          samples.length === 1 ? width : (index / (samples.length - 1)) * width;
        const y =
          height - (sampleRate(sample, key) / peakBps) * (height - 4) - 2;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(" ");
  return {
    upload: points("uploadBps"),
    download: points("downloadBps"),
    peakBps,
  };
}

/** One grouped pair of bars: one bar per streaming protocol. */
interface ProtocolBarGroup {
  /** Left edge of the time slot the group occupies. */
  x: number;
  /** Width of one bar in the group. */
  barWidth: number;
  appX: number;
  webrtcX: number;
  appHeight: number;
  webrtcHeight: number;
  appBps: number;
  webrtcBps: number;
}

export interface ProtocolBarChart {
  groups: ProtocolBarGroup[];
  peakBps: number;
  appUploadBps: number;
  appDownloadBps: number;
  webrtcUploadBps: number;
  webrtcDownloadBps: number;
}

function sampleRateValue(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(0, value)
    : 0;
}

/**
 * Build grouped bars — separate bars per streaming protocol — from the recent
 * bandwidth samples. Dense histories are averaged into at most `maxGroups`
 * slots so every bar keeps a visible width.
 */
export function bandwidthProtocolBars(
  samples: readonly InfrastructureMetricSample[],
  width = 280,
  height = 72,
  maxGroups = 20,
): ProtocolBarChart {
  const empty: ProtocolBarChart = {
    groups: [],
    peakBps: 0,
    appUploadBps: 0,
    appDownloadBps: 0,
    webrtcUploadBps: 0,
    webrtcDownloadBps: 0,
  };
  if (!samples.length) return empty;
  const groupCount = Math.max(1, Math.min(samples.length, maxGroups));
  const totals = Array.from({ length: groupCount }, () => ({
    appBps: 0,
    webrtcBps: 0,
    count: 0,
  }));
  samples.forEach((sample, index) => {
    const slot =
      totals[
        Math.min(
          groupCount - 1,
          Math.floor((index * groupCount) / samples.length),
        )
      ];
    if (!slot) return;
    slot.appBps +=
      sampleRateValue(sample.appUploadBps) +
      sampleRateValue(sample.appDownloadBps);
    slot.webrtcBps +=
      sampleRateValue(sample.webrtcUploadBps) +
      sampleRateValue(sample.webrtcDownloadBps);
    slot.count += 1;
  });
  const peakBps = Math.max(
    1,
    ...totals.flatMap((slot) => [
      slot.count ? slot.appBps / slot.count : 0,
      slot.count ? slot.webrtcBps / slot.count : 0,
    ]),
  );
  const slotWidth = width / groupCount;
  const barWidth = Math.max(1, slotWidth * 0.36);
  const gap = Math.max(1, slotWidth * 0.08);
  const groups = totals.map((slot, index) => {
    const appBps = slot.count ? slot.appBps / slot.count : 0;
    const webrtcBps = slot.count ? slot.webrtcBps / slot.count : 0;
    const x = index * slotWidth;
    const appX = x + slotWidth / 2 - barWidth - gap / 2;
    return {
      x,
      barWidth,
      appX,
      webrtcX: appX + barWidth + gap,
      appHeight: (appBps / peakBps) * (height - 2),
      webrtcHeight: (webrtcBps / peakBps) * (height - 2),
      appBps,
      webrtcBps,
    };
  });
  const latest = samples[samples.length - 1];
  return {
    groups,
    peakBps,
    appUploadBps: sampleRateValue(latest?.appUploadBps),
    appDownloadBps: sampleRateValue(latest?.appDownloadBps),
    webrtcUploadBps: sampleRateValue(latest?.webrtcUploadBps),
    webrtcDownloadBps: sampleRateValue(latest?.webrtcDownloadBps),
  };
}
