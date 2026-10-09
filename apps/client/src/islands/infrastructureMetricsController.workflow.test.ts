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
