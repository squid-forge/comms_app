import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToBase64Url } from "../lib/base64";
import { encodeProgressiveFrameJpeg } from "../lib/progressiveFrame";
import {
  createPipeline,
  remoteStartControl,
  setupMediaHarness,
} from "../test/mediaHarness";

function packet(sequence: number, reset = false) {
  const bytes = encodeProgressiveFrameJpeg(
    new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
    {
      frameId: sequence + 1,
      reset,
      canvasWidth: 8,
      canvasHeight: 8,
      atlasWidth: 2,
      atlasHeight: 2,
      patches: [
        {
          segmentId: 1,
          sourceX: 0,
          sourceY: 0,
          sourceWidth: 2,
          sourceHeight: 2,
          destinationX: 0,
          destinationY: 0,
          destinationWidth: 8,
          destinationHeight: 8,
        },
      ],
    },
  );
  return {
    kind: "iroh_media_packet",
    packet: {
      sessionId: "media-session",
      mediaEpoch: 1,
      stream: "muxed",
      packetId: `frame-${sequence}`,
      sequence,
      chunkIndex: 0,
      chunkCount: 1,
      timestampMs: sequence + 1,
      mimeType: "image/jpeg",
      standalone: false,
      dataBase64: bytesToBase64Url(bytes),
    },
  };
}

function receiving() {
  const { pipeline } = createPipeline([]);
  pipeline.handlePayload(remoteStartControl());
  const resync = vi.spyOn(pipeline, "requestMediaResync");
  return { pipeline, resync };
}

describe("bounded receive gap recovery", () => {
  beforeEach(() => {
    setupMediaHarness();
    vi.useFakeTimers();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() =>
        Promise.resolve({
          width: 2,
          height: 2,
          close: vi.fn(),
        }),
      ),
    );
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("requests a fresh frame within two seconds without filling the queue", async () => {
    const { pipeline, resync } = receiving();
    pipeline.handlePayload(packet(1));
    await vi.advanceTimersByTimeAsync(1_500);
    pipeline.handlePayload(packet(2));
    await vi.advanceTimersByTimeAsync(499);
    expect(resync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(resync).toHaveBeenCalledOnce();
    pipeline.destroy();
  });

  it("cancels recovery when reordered packets fill the gap", async () => {
    const { pipeline, resync } = receiving();
    pipeline.handlePayload(packet(1));
    await vi.advanceTimersByTimeAsync(1_000);
    pipeline.handlePayload(packet(0, true));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(resync).not.toHaveBeenCalled();
    pipeline.destroy();
  });

  it("starts a deadline for a second gap exposed while draining the first", async () => {
    const { pipeline, resync } = receiving();
    pipeline.handlePayload(packet(1));
    pipeline.handlePayload(packet(3));
    pipeline.handlePayload(packet(0, true));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(resync).toHaveBeenCalledOnce();
    pipeline.destroy();
  });

  it.each(["stop", "hangup", "destroy"])(
    "cancels pending recovery on %s",
    async (ending) => {
      const { pipeline, resync } = receiving();
      pipeline.handlePayload(packet(1));
      if (ending === "destroy") pipeline.destroy();
      else
        pipeline.handlePayload({
          kind: "iroh_media_control",
          control: {
            sessionId: "media-session",
            event: ending,
          },
        });
      await vi.advanceTimersByTimeAsync(2_000);
      expect(resync).not.toHaveBeenCalled();
      if (ending !== "destroy") pipeline.destroy();
    },
  );
});
