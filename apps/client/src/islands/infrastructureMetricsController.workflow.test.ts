import { afterEach, describe, expect, it, vi } from "vitest";
import type { ApiRequestMetric } from "../lib/api";
import { InfrastructureMetricsController } from "./infrastructureMetricsController.svelte";

afterEach(() => {
  vi.useRealTimers();
});

function apiMetric(
  overrides: Partial<ApiRequestMetric> = {},
): ApiRequestMetric {
  return {
    path: "/api/client/state",
    method: "GET",
    durationMs: 20,
    uploadBytes: 0,
    peerDelivery: false,
    ok: true,
    ...overrides,
  };
}

describe("InfrastructureMetricsController", () => {
  it("separates service and peer timing and recovers from recent congestion", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const controller = new InfrastructureMetricsController();
    controller.setSocketState("connected");

    controller.recordApi(apiMetric({ durationMs: 40 }));
    expect(controller.view.localRttMs).toBe(40);
    expect(controller.view.peerRttMs).toBe(0);
    expect(controller.view.health).toBe("good");

    controller.recordApi(
      apiMetric({
        path: "/api/client/messages",
        durationMs: 300,
        uploadBytes: 200,
        peerDelivery: true,
      }),
    );
    expect(controller.view.peerRttMs).toBe(300);
    expect(controller.view.localRttMs).toBe(40);
    expect(controller.view.health).toBe("fair");
    expect(controller.view.bottleneck).toBe("Delay reaching your contact");

    controller.recordSocketBytes(1_000);
    controller.recordMedia({
      kind: "sent",
      bytes: 300,
      durationMs: 120,
    });
    controller.sample(Date.now() + 1_000);
    expect(controller.view.uploadBps).toBe(4_000);
    expect(controller.view.downloadBps).toBe(8_000);
    expect(controller.view.history).toHaveLength(1);

    controller.recordMedia({
      kind: "encoder-config",
      targetVideoBps: 67_000,
      compressionPressure: 2,
    });
    expect(controller.view.targetVideoBps).toBe(67_000);
    expect(controller.view.compressionPressure).toBe(1);

    controller.recordMedia({
      kind: "queue",
      depth: 2,
      capacity: 2,
      dropped: 1,
    });
    expect(controller.view.health).toBe("poor");
    expect(controller.view.droppedMediaItems).toBe(1);

    vi.advanceTimersByTime(10_001);
    controller.recordMedia({ kind: "queue", depth: 0, capacity: 2 });
    expect(controller.view.health).toBe("good");

    controller.recordApi(
      apiMetric({
        path: "/api/client/messages",
        peerDelivery: true,
        ok: false,
      }),
    );
    expect(controller.view.failedPeerRequests).toBe(1);
    expect(controller.view.health).toBe("poor");
    expect(controller.view.bottleneck).toBe("Encrypted message delivery");
  });

  it("identifies main-thread scheduling as a distinct bottleneck", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const controller = new InfrastructureMetricsController();
    controller.setSocketState("connected");
    controller.sample(1_000);
    controller.sample(2_300);
    expect(controller.view.eventLoopLagMs).toBe(300);
    expect(controller.view.health).toBe("poor");
    expect(controller.view.bottleneck).toBe("Main thread scheduling");
  });

  it("bounds malformed counters before they reach health and history", () => {
    const controller = new InfrastructureMetricsController();
    controller.setSocketState("connected");

    controller.recordApi(
      apiMetric({
        uploadBytes: Number.POSITIVE_INFINITY,
        peerDelivery: true,
      }),
    );
    controller.recordSocketBytes(Number.NaN);
    controller.recordMedia({
      kind: "encoded",
      rawBytes: Number.POSITIVE_INFINITY,
      encodedBytes: 1,
      durationMs: Number.NaN,
    });
    controller.recordMedia({
      kind: "queue",
      depth: Number.NaN,
      capacity: Number.POSITIVE_INFINITY,
      dropped: Number.NEGATIVE_INFINITY,
    });
    controller.sample(Number.NaN);

    expect(controller.view.mediaQueueDepth).toBe(0);
    expect(controller.view.mediaQueueCapacity).toBe(0);
    expect(controller.view.droppedMediaItems).toBe(0);
    expect(controller.view.compressionRatio).toBe(0);
    expect(controller.compressionPressure).toBe(0);
    expect(controller.view.history).toHaveLength(1);
    expect(
      Object.values(controller.view.history[0]!).every(Number.isFinite),
    ).toBe(true);
  });
});

describe("path awareness", () => {
  it("ranks observed transports and tracks the active path", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const controller = new InfrastructureMetricsController();

    controller.recordMedia({
      kind: "path",
      observation: {
        kind: "webrtc",
        latencyMs: 30,
        direct: true,
        observedAt: Date.now(),
      },
    });
    controller.recordMedia({
      kind: "path",
      observation: { kind: "app", latencyMs: 260, observedAt: Date.now() },
    });
    expect(controller.view.pathRanking.map((entry) => entry.kind)).toEqual([
      "webrtc",
      "app",
    ]);
    expect(controller.view.pathRanking[0]?.label).toBe("Direct WebRTC");

    controller.recordMedia({ kind: "path-active", path: "webrtc" });
    expect(controller.view.activePath).toBe("webrtc");

    controller.recordMedia({
      kind: "path",
      observation: {
        kind: "webrtc",
        latencyMs: 0,
        failed: true,
        observedAt: Date.now(),
      },
    });
    expect(controller.view.pathRanking.at(-1)?.kind).toBe("webrtc");
    expect(controller.view.pathRanking.at(-1)?.failed).toBe(true);
  });

  it("feeds app-stream observations from sent batches", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const controller = new InfrastructureMetricsController();

    controller.recordMedia({ kind: "sent", bytes: 500, durationMs: 90 });
    const app = controller.view.pathRanking.find(
      (entry) => entry.kind === "app",
    );
    expect(app?.latencyMs).toBe(90);
    expect(app?.quality).toBe("good");
  });

  it("splits bandwidth history per protocol and warns about throttling", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const warnings: string[] = [];
    const controller = new InfrastructureMetricsController();
    controller.onWarning = (message) => warnings.push(message);
    controller.setSocketState("connected");

    // App-stream traffic: WebSocket download and media batch upload.
    controller.recordSocketBytes(1_250);
    controller.recordMedia({ kind: "sent", bytes: 625, durationMs: 40 });
    // WebRTC traffic arrives as cumulative counters; the first reading only
    // establishes a baseline and later deltas count as new bytes.
    controller.recordMedia({
      kind: "path",
      observation: {
        kind: "webrtc",
        latencyMs: 20,
        bytesSent: 5_000,
        bytesReceived: 2_000,
        observedAt: Date.now(),
      },
    });
    controller.recordMedia({
      kind: "path",
      observation: {
        kind: "webrtc",
        latencyMs: 21,
        bytesSent: 5_500,
        bytesReceived: 2_400,
        observedAt: Date.now(),
      },
    });
    controller.sample(Date.now() + 1_000);

    const sample = controller.view.history[0]!;
    expect(sample.appUploadBps).toBe(5_000);
    expect(sample.appDownloadBps).toBe(10_000);
    expect(sample.webrtcUploadBps).toBe(4_000);
    expect(sample.webrtcDownloadBps).toBe(3_200);
    expect(sample.uploadBps).toBe(9_000);
    expect(sample.downloadBps).toBe(13_200);

    // WebRTC rates hold steady between the 3-second stats polls and only
    // decay once the transport stops reporting at all.
    controller.sample(Date.now() + 2_000);
    expect(controller.view.history[1]!.webrtcUploadBps).toBe(4_000);
    expect(controller.view.history[1]!.webrtcDownloadBps).toBe(3_200);
    controller.sample(Date.now() + 10_000);
    expect(controller.view.history[2]!.webrtcUploadBps).toBeLessThan(4_000);

    // Queue drops and sustained compression pressure raise throttle warnings,
    // and repeats inside the cooldown window stay out of the log.
    controller.recordMedia({
      kind: "queue",
      depth: 4,
      capacity: 4,
      dropped: 2,
    });
    controller.recordMedia({
      kind: "encoder-config",
      targetVideoBps: 200_000,
      compressionPressure: 0.95,
    });
    controller.recordMedia({
      kind: "queue",
      depth: 4,
      capacity: 4,
      dropped: 1,
    });
    expect(warnings).toContain("Media send queue throttled");
    expect(warnings).toContain("Video bitrate throttled");
    expect(
      warnings.filter((message) => message === "Media send queue throttled"),
    ).toHaveLength(1);
  });
});
