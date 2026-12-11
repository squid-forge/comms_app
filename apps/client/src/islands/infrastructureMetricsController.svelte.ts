import { SvelteMap } from "svelte/reactivity";
import type { ApiRequestMetric } from "../lib/api.js";
import {
  emptyInfrastructureMetrics,
  type InfrastructureMetricsView,
  type MediaTransportMetric,
} from "../lib/infrastructureMetrics.js";
import {
  rankStreamPaths,
  type PathObservation,
  type StreamPathKind,
} from "../lib/streamPath.js";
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
  /**
   * Emits warning-level UI log entries for throttling and congestion so they
   * surface in the Diagnostics log alongside other events.
   */
  onWarning: ((message: string, detail?: string) => void) | null = null;
  private interval = 0;
  private lastSampleAt = 0;
  private appUploadBytes = 0;
  private appDownloadBytes = 0;
  private lastWebrtcSent = 0;
  private lastWebrtcReceived = 0;
  private lastWebrtcAt = 0;
  private smoothAppUpload = 0;
  private smoothAppDownload = 0;
  private smoothWebrtcUpload = 0;
  private smoothWebrtcDownload = 0;
  private readonly warnedAt = new SvelteMap<string, number>();
  private lastDropAt = 0;
  private lastPeerFailureAt = 0;
  private socketState: SocketState = "connecting";
  private readonly pathObservations = new SvelteMap<
    StreamPathKind,
    PathObservation
  >();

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
    const recordedAt = Date.now();
    const mediaBatch = metric.path === "/api/client/media-packets/batch";
    if (!metric.peerDelivery) {
      this.view.localRttMs = smooth(this.view.localRttMs, metric.durationMs);
    } else if (metric.ok && !mediaBatch) {
      this.view.peerRttMs = smooth(this.view.peerRttMs, metric.durationMs);
      this.appUploadBytes = saturatingAdd(
        this.appUploadBytes,
        metric.uploadBytes,
      );
    } else if (!metric.ok) {
      this.view.failedPeerRequests = saturatingAdd(
        this.view.failedPeerRequests,
        1,
      );
      this.lastPeerFailureAt = recordedAt;
      this.warnOnce(
        "peer-failure",
        "Encrypted delivery failing",
        "Recent peer requests did not complete.",
      );
    }
    this.view.updatedAt = recordedAt;
    this.refreshHealth();
  }

  recordSocketBytes(bytes: number): void {
    this.appDownloadBytes = saturatingAdd(this.appDownloadBytes, bytes);
    this.view.updatedAt = Date.now();
  }

  recordSocketOpen(milliseconds: number): void {
    this.view.localRttMs = smooth(this.view.localRttMs, milliseconds);
    this.view.updatedAt = Date.now();
    this.refreshHealth();
  }

  recordMedia(metric: MediaTransportMetric): void {
    if (metric.kind === "sent") {
      this.appUploadBytes = saturatingAdd(this.appUploadBytes, metric.bytes);
      this.view.peerRttMs = smooth(this.view.peerRttMs, metric.durationMs);
      this.recordPathObservation({
        kind: "app",
        latencyMs: metric.durationMs,
        observedAt: Date.now(),
      });
    } else if (metric.kind === "encoded") {
      this.view.encoderMs = smooth(this.view.encoderMs, metric.durationMs);
      const rawBytes = boundedCount(metric.rawBytes);
      const encodedBytes = boundedCount(metric.encodedBytes);
      const ratio = encodedBytes ? rawBytes / encodedBytes : 0;
      this.view.compressionRatio = smooth(this.view.compressionRatio, ratio);
    } else if (metric.kind === "encoder-config") {
      this.view.targetVideoBps = boundedCount(metric.targetVideoBps);
      this.view.compressionPressure = boundedUnit(metric.compressionPressure);
      if (this.view.compressionPressure >= 0.85) {
        this.warnOnce(
          "bitrate-throttle",
          "Video bitrate throttled",
          "Compression pressure stayed high; the encoder reduced video quality.",
        );
      }
    } else if (metric.kind === "path") {
      this.recordPathObservation(metric.observation);
    } else if (metric.kind === "path-active") {
      this.setActivePath(metric.path);
    } else {
      this.view.mediaQueueDepth = boundedCount(metric.depth);
      this.view.mediaQueueCapacity = boundedCount(metric.capacity);
      const dropped = boundedCount(metric.dropped ?? 0);
      this.view.droppedMediaItems = saturatingAdd(
        this.view.droppedMediaItems,
        dropped,
      );
      if (dropped) {
        this.lastDropAt = Date.now();
        this.warnOnce(
          "queue-throttle",
          "Media send queue throttled",
          `Replaced ${dropped} queued item${dropped === 1 ? "" : "s"} to keep the stream live.`,
          15_000,
        );
      }
    }
    this.view.updatedAt = Date.now();
    this.refreshHealth();
  }

  /** Track one transport measurement and refresh the path ranking. */
  recordPathObservation(observation: PathObservation): void {
    this.recordWebrtcBytes(observation);
    this.pathObservations.set(observation.kind, observation);
    this.view.pathRanking = rankStreamPaths(
      [...this.pathObservations.values()],
      Date.now(),
    );
    this.view.updatedAt = Date.now();
  }

  /** Convert WebRTC's cumulative counters into smoothed per-second rates. */
  private recordWebrtcBytes(observation: PathObservation): void {
    if (observation.kind !== "webrtc") return;
    const now = boundedTimestamp(observation.observedAt || Date.now());
    const sent = boundedCount(observation.bytesSent ?? 0);
    const received = boundedCount(observation.bytesReceived ?? 0);
    // The first reading is a baseline; only later deltas are new traffic, and
    // the rate spans the gap between stats polls so bars stay steady.
    if (this.lastWebrtcAt > 0) {
      const elapsedMs = Math.max(1_000, now - this.lastWebrtcAt);
      if (this.lastWebrtcSent > 0) {
        const delta =
          sent >= this.lastWebrtcSent ? sent - this.lastWebrtcSent : 0;
        this.smoothWebrtcUpload = rateSample(
          this.smoothWebrtcUpload,
          (delta * 8 * 1_000) / elapsedMs,
        );
      }
      if (this.lastWebrtcReceived > 0) {
        const delta =
          received >= this.lastWebrtcReceived
            ? received - this.lastWebrtcReceived
            : 0;
        this.smoothWebrtcDownload = rateSample(
          this.smoothWebrtcDownload,
          (delta * 8 * 1_000) / elapsedMs,
        );
      }
    }
    if (sent > 0) this.lastWebrtcSent = sent;
    if (received > 0) this.lastWebrtcReceived = received;
    this.lastWebrtcAt = now;
  }

  /** Record that the share now rides (or left) one transport. */
  setActivePath(path: StreamPathKind | ""): void {
    this.view.activePath = path;
    this.view.updatedAt = Date.now();
  }

  sample(now = Date.now()): void {
    const sampledAt = boundedTimestamp(now);
    const previousSampleAt =
      this.lastSampleAt || sampledAt - SAMPLE_INTERVAL_MS;
    const elapsedMs = Math.max(1, sampledAt - previousSampleAt);
    this.view.eventLoopLagMs = smooth(
      this.view.eventLoopLagMs,
      Math.max(0, elapsedMs - SAMPLE_INTERVAL_MS),
    );
    const rate = (bytes: number) => (bytes * 8 * 1_000) / elapsedMs;
    this.smoothAppUpload = rateSample(
      this.smoothAppUpload,
      rate(this.appUploadBytes),
    );
    this.smoothAppDownload = rateSample(
      this.smoothAppDownload,
      rate(this.appDownloadBytes),
    );
    // WebRTC rates settle between stats polls; decay them only when the
    // transport stops reporting altogether.
    if (!this.lastWebrtcAt || sampledAt - this.lastWebrtcAt > 4_000) {
      this.smoothWebrtcUpload = rateSample(this.smoothWebrtcUpload, 0);
      this.smoothWebrtcDownload = rateSample(this.smoothWebrtcDownload, 0);
    }
    this.view.uploadBps = this.smoothAppUpload + this.smoothWebrtcUpload;
    this.view.downloadBps = this.smoothAppDownload + this.smoothWebrtcDownload;
    this.appUploadBytes = 0;
    this.appDownloadBytes = 0;
    this.lastSampleAt = sampledAt;
    this.view.history = [
      ...this.view.history,
      {
        at: sampledAt,
        uploadBps: this.view.uploadBps,
        downloadBps: this.view.downloadBps,
        peerRttMs: this.view.peerRttMs,
        appUploadBps: this.smoothAppUpload,
        appDownloadBps: this.smoothAppDownload,
        webrtcUploadBps: this.smoothWebrtcUpload,
        webrtcDownloadBps: this.smoothWebrtcDownload,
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
        "Encrypted message delivery",
      );
    } else if (queueRatio >= 0.75 || droppedRecently) {
      this.assignHealth("poor", "Congested", "Media send queue");
    } else if (this.view.peerRttMs >= 600) {
      this.assignHealth("poor", "High latency", "Delay reaching your contact");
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
            ? "Delay reaching your contact"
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
    const degraded =
      (health === "poor" || health === "offline") &&
      health !== this.view.health;
    this.view.health = health;
    this.view.healthLabel = healthLabel;
    this.view.bottleneck = bottleneck;
    if (degraded) {
      this.warnOnce(
        `health:${healthLabel}`,
        `Connection degraded: ${healthLabel}`,
        bottleneck,
      );
    }
  }

  /** Record a warning at most once per cooldown window to avoid log spam. */
  private warnOnce(
    key: string,
    message: string,
    detail?: string,
    cooldownMs = 30_000,
  ): void {
    if (!this.onWarning) return;
    const now = Date.now();
    const last = this.warnedAt.get(key) ?? 0;
    if (now - last < cooldownMs) return;
    this.warnedAt.set(key, now);
    this.onWarning(message, detail);
  }
}

function boundedCount(value: number): number {
  return Number.isFinite(value)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)))
    : 0;
}

function boundedUnit(value: number): number {
  return Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
}

function boundedTimestamp(value: number): number {
  return Number.isFinite(value)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(value)))
    : Date.now();
}

function saturatingAdd(left: number, right: number): number {
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    boundedCount(left) + boundedCount(right),
  );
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
