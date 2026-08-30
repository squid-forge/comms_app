type ConnectionHealth = "offline" | "idle" | "good" | "fair" | "poor";

export interface InfrastructureMetricSample {
  at: number;
  uploadBps: number;
  downloadBps: number;
  peerRttMs: number;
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
  | { kind: "queue"; depth: number; capacity: number; dropped?: number };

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
