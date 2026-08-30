import type { ApiRequestMetric } from "../lib/api.js";
import {
  emptyInfrastructureMetrics,
  type InfrastructureMetricsView,
  type MediaTransportMetric,
} from "../lib/infrastructureMetrics.js";
import type { SocketState } from "../lib/appPresentation.js";

const SAMPLE_INTERVAL_MS = 1_000;
const MAX_HISTORY_SAMPLES = 60;
const RECENT_PROBLEM_MS = 10_000;

/**
 * Renderer-only rolling view. Peer networking, encryption, and durable state
 * remain authoritative in the local Rust service.
 */
export class InfrastructureMetricsController {
  view: InfrastructureMetricsView = $state(emptyInfrastructureMetrics());
  private interval = 0;
  private lastSampleAt = 0;
  private uploadBytes = 0;
  private downloadBytes = 0;
  private lastDropAt = 0;
  private lastPeerFailureAt = 0;
  private socketState: SocketState = "connecting";

  start(): void {
    if (this.interval) return;
    this.lastSampleAt = Date.now();
    this.interval = window.setInterval(() => this.sample(), SAMPLE_INTERVAL_MS);
  }

  stop(): void {
    window.clearInterval(this.interval);
    this.interval = 0;
  }

  setSocketState(state: SocketState): void {
    this.socketState = state;
    this.refreshHealth();
  }

  recordApi(metric: ApiRequestMetric): void {
    const mediaBatch = metric.path === "/api/client/media-packets/batch";
    if (!metric.peerDelivery) {
      this.view.localRttMs = smooth(this.view.localRttMs, metric.durationMs);
    } else if (metric.ok && !mediaBatch) {
      this.view.peerRttMs = smooth(this.view.peerRttMs, metric.durationMs);
      this.uploadBytes += metric.uploadBytes;
    } else if (!metric.ok) {
      this.view.failedPeerRequests += 1;
      this.lastPeerFailureAt = metric.at;
    }
    this.view.updatedAt = metric.at;
    this.refreshHealth();
  }

  recordSocketBytes(bytes: number): void {
    this.downloadBytes += boundedBytes(bytes);
    this.view.updatedAt = Date.now();
  }

  recordSocketOpen(milliseconds: number): void {
    this.view.localRttMs = smooth(this.view.localRttMs, milliseconds);
    this.view.updatedAt = Date.now();
    this.refreshHealth();
  }

  recordMedia(metric: MediaTransportMetric): void {
    if (metric.kind === "sent") {
      this.uploadBytes += boundedBytes(metric.bytes);
      this.view.peerRttMs = smooth(this.view.peerRttMs, metric.durationMs);
    } else if (metric.kind === "encoded") {
      this.view.encoderMs = smooth(this.view.encoderMs, metric.durationMs);
      const ratio = metric.encodedBytes
        ? metric.rawBytes / metric.encodedBytes
        : 0;
      this.view.compressionRatio = smooth(this.view.compressionRatio, ratio);
    } else if (metric.kind === "encoder-config") {
      this.view.targetVideoBps = boundedBytes(metric.targetVideoBps);
      this.view.compressionPressure = boundedUnit(metric.compressionPressure);
    } else {
      this.view.mediaQueueDepth = Math.max(0, Math.floor(metric.depth));
      this.view.mediaQueueCapacity = Math.max(0, Math.floor(metric.capacity));
      const dropped = Math.max(0, Math.floor(metric.dropped || 0));
      this.view.droppedMediaItems += dropped;
      if (dropped) this.lastDropAt = Date.now();
    }
    this.view.updatedAt = Date.now();
    this.refreshHealth();
  }

  sample(now = Date.now()): void {
    const previousSampleAt = this.lastSampleAt || now - SAMPLE_INTERVAL_MS;
    const elapsedMs = Math.max(1, now - previousSampleAt);
    this.view.eventLoopLagMs = smooth(
      this.view.eventLoopLagMs,
      Math.max(0, elapsedMs - SAMPLE_INTERVAL_MS),
    );
    const activeUpload = (this.uploadBytes * 8 * 1_000) / elapsedMs;
    const activeDownload = (this.downloadBytes * 8 * 1_000) / elapsedMs;
    this.view.uploadBps = rateSample(this.view.uploadBps, activeUpload);
    this.view.downloadBps = rateSample(this.view.downloadBps, activeDownload);
    this.uploadBytes = 0;
    this.downloadBytes = 0;
    this.lastSampleAt = now;
    this.view.history = [
      ...this.view.history,
      {
        at: now,
        uploadBps: this.view.uploadBps,
        downloadBps: this.view.downloadBps,
        peerRttMs: this.view.peerRttMs,
      },
    ].slice(-MAX_HISTORY_SAMPLES);
    this.refreshHealth();
  }

  get compressionPressure(): number {
    const queueRatio = this.view.mediaQueueCapacity
      ? this.view.mediaQueueDepth / this.view.mediaQueueCapacity
      : 0;
    const latencyPressure =
      this.view.peerRttMs > 900
        ? 0.85
        : this.view.peerRttMs > 500
          ? 0.6
          : this.view.peerRttMs > 250
            ? 0.3
            : 0;
    return Math.max(0, Math.min(1, Math.max(queueRatio, latencyPressure)));
  }

  private refreshHealth(): void {
    const queueRatio = this.view.mediaQueueCapacity
      ? this.view.mediaQueueDepth / this.view.mediaQueueCapacity
      : 0;
    const now = Date.now();
    const droppedRecently =
      this.lastDropAt > 0 && now - this.lastDropAt < RECENT_PROBLEM_MS;
    const peerFailedRecently =
      this.lastPeerFailureAt > 0 &&
      now - this.lastPeerFailureAt < RECENT_PROBLEM_MS;
    if (this.socketState !== "connected") {
      this.assignHealth(
        "offline",
        "Live updates offline",
        "WebSocket connection",
      );
    } else if (peerFailedRecently) {
      this.assignHealth(
        "poor",
        "Peer route failing",
        "Encrypted peer delivery",
      );
    } else if (queueRatio >= 0.75 || droppedRecently) {
      this.assignHealth("poor", "Congested", "Media send queue");
    } else if (this.view.peerRttMs >= 600) {
      this.assignHealth("poor", "High latency", "Encrypted peer path latency");
    } else if (this.view.localRttMs >= 500) {
      this.assignHealth(
        "poor",
        "Service delayed",
        "Local service response time",
      );
    } else if (this.view.encoderMs >= 250) {
      this.assignHealth("poor", "Encoder delayed", "Frame compression time");
    } else if (this.view.eventLoopLagMs >= 250) {
      this.assignHealth("poor", "Interface delayed", "Main thread scheduling");
    } else if (
      queueRatio >= 0.35 ||
      this.view.peerRttMs >= 250 ||
      this.view.encoderMs >= 100 ||
      this.view.eventLoopLagMs >= 100
    ) {
      const bottleneck =
        queueRatio >= 0.35
          ? "Media send queue"
          : this.view.peerRttMs >= 250
            ? "Encrypted peer path latency"
            : this.view.encoderMs >= 100
              ? "Frame compression time"
              : "Main thread scheduling";
      this.assignHealth("fair", "Connection fair", bottleneck);
    } else if (!this.view.updatedAt) {
      this.assignHealth(
        "idle",
        "Waiting for traffic",
        "No traffic measured yet",
      );
    } else {
      this.assignHealth("good", "Connection healthy", "No bottleneck detected");
    }
  }

  private assignHealth(
    health: InfrastructureMetricsView["health"],
    healthLabel: string,
    bottleneck: string,
  ): void {
    this.view.health = health;
    this.view.healthLabel = healthLabel;
    this.view.bottleneck = bottleneck;
  }
}

function boundedBytes(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

function boundedUnit(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function smooth(previous: number, next: number): number {
  if (!Number.isFinite(next) || next < 0) return previous;
  return previous > 0 ? previous * 0.7 + next * 0.3 : next;
}

function rateSample(previous: number, active: number): number {
  if (active > 0)
    return previous > 0 ? previous * 0.55 + active * 0.45 : active;
  return previous < 64 ? 0 : previous * 0.45;
}
