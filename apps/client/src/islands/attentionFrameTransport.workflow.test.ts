import { afterEach, describe, expect, it, vi } from "vitest";
import type { QualityProfile } from "../lib/mediaProfiles";
import { parseProgressiveFrameJpeg } from "../lib/progressiveFrame";
import { AttentionFrameTransport } from "./attentionFrameTransport";

const profile: QualityProfile = {
  quality: "balanced",
  resolution: "480p",
  width: 854,
  height: 480,
  fps: 15,
  videoBitrate: 96_000,
  audioBitrate: 24_000,
};

function refreshHarness() {
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
  const pixels = new Uint8ClampedArray(80 * 45 * 4);
  const context = {
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "",
    getImageData: vi.fn(() => ({ data: pixels })),
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
    (callback) =>
      callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])])),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(
    HTMLMediaElement.HAVE_CURRENT_DATA,
  );
  vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(
    854,
  );
  vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(
    480,
  );
  const frames: Blob[] = [];
  const onError = vi.fn();
  const transport = new AttentionFrameTransport({ onError });
  transport.start({} as MediaStream, profile);
  return { transport, frames, pixels, onError };
}

describe("AttentionFrameTransport", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("sends a complete base and regenerates changed segments alongside refreshes", async () => {
    vi.useFakeTimers();
    const pixels = new Uint8ClampedArray(80 * 45 * 4);
    const frameContext = {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D;
    const sampleContext = {
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: pixels })),
    } as unknown as CanvasRenderingContext2D;
    const strokeRect = vi.fn();
    const atlasContext = {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      strokeRect,
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValueOnce(frameContext)
      .mockReturnValueOnce(sampleContext)
      .mockReturnValueOnce(atlasContext);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      (callback) =>
        callback(new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])])),
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(
      HTMLMediaElement.HAVE_CURRENT_DATA,
    );
    vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(
      1280,
    );
    vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(
      720,
    );

    const frames: Blob[] = [];
    const errors: string[] = [];
    const transport = new AttentionFrameTransport({
      onError: (message) => errors.push(message),
    });
    transport.start({} as MediaStream, profile);
    transport.beginPublishing((frame) => {
      frames.push(frame);
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    const base = parseProgressiveFrameJpeg(
      new Uint8Array(await frames[0]!.arrayBuffer()),
    );
    expect(base).toMatchObject({
      reset: true,
      canvasWidth: 854,
      canvasHeight: 480,
    });
    expect(base!.patches).toHaveLength(1);
    expect(base!.patches[0]).toMatchObject({
      sourceWidth: 854,
      sourceHeight: 480,
      destinationX: 0,
      destinationY: 0,
      destinationWidth: 854,
      destinationHeight: 480,
    });

    await vi.advanceTimersByTimeAsync(50);
    expect(frames).toHaveLength(1);

    const changedPixel = (80 * 45 - 1) * 4;
    pixels[changedPixel] = 48;
    await vi.advanceTimersByTimeAsync(75);
    expect(frames).toHaveLength(2);
    const changed = parseProgressiveFrameJpeg(
      new Uint8Array(await frames.at(-1)!.arrayBuffer()),
    );
    expect(changed?.reset).toBe(false);
    expect(changed?.patches).toHaveLength(1);
    expect(changed!.patches[0]).toMatchObject({
      sourceWidth: 22,
      sourceHeight: 32,
      destinationWidth: 22,
      destinationHeight: 32,
    });
    const changedSegmentId = changed!.patches[0]!.segmentId;

    await vi.advanceTimersByTimeAsync(125);

    pixels[changedPixel + 1] = 48;
    await vi.advanceTimersByTimeAsync(125);
    expect(frames.length).toBeGreaterThan(2);
    const regenerated = parseProgressiveFrameJpeg(
      new Uint8Array(await frames.at(-1)!.arrayBuffer()),
    );
    expect(
      regenerated?.patches.some(
        (patch) => patch.segmentId === changedSegmentId,
      ),
    ).toBe(true);
    expect(regenerated!.frameId).toBeGreaterThan(changed!.frameId);
    expect(strokeRect).not.toHaveBeenCalled();

    const resynchronized: Blob[] = [];
    transport.beginPublishing((frame) => {
      resynchronized.push(frame);
    });
    await vi.advanceTimersByTimeAsync(0);
    const resync = parseProgressiveFrameJpeg(
      new Uint8Array(await resynchronized[0]!.arrayBuffer()),
    );
    expect(resync?.reset).toBe(true);
    expect(
      resync!.patches.every(
        (patch) =>
          patch.sourceWidth === patch.destinationWidth &&
          patch.sourceHeight === patch.destinationHeight,
      ),
    ).toBe(true);
    expect(errors).toEqual([]);

    transport.stop();
    await vi.advanceTimersByTimeAsync(500);
    expect(resynchronized).toHaveLength(1);
  });

  it.each([false, true])(
    "refreshes every screen piece within two seconds, busy=%s",
    async (busy) => {
      const { transport, frames, pixels, onError } = refreshHarness();
      transport.beginPublishing((frame) => {
        frames.push(frame);
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(frames).toHaveLength(1);
      for (let tick = 0; tick < 17; tick += 1) {
        if (busy) pixels[0] = tick % 2 ? 0 : 48;
        await vi.advanceTimersByTimeAsync(125);
      }
      const coverage = new Uint8Array(profile.width * profile.height);
      for (const packet of frames.slice(1)) {
        const frame = parseProgressiveFrameJpeg(
          new Uint8Array(await packet.arrayBuffer()),
        );
        expect(frame?.reset).toBe(false);
        for (const patch of frame!.patches) {
          for (
            let y = patch.destinationY;
            y < patch.destinationY + patch.destinationHeight;
            y += 1
          ) {
            coverage.fill(
              1,
              y * profile.width + patch.destinationX,
              y * profile.width + patch.destinationX + patch.destinationWidth,
            );
          }
        }
      }
      expect(coverage.every((pixel) => pixel === 1)).toBe(true);
      expect(onError).not.toHaveBeenCalled();
      const sent = frames.length;
      transport.stop();
      await vi.advanceTimersByTimeAsync(2_500);
      expect(frames).toHaveLength(sent);
    },
  );

  it("retains a reset requested while the current atlas is being delivered", async () => {
    const { transport, frames, onError } = refreshHarness();
    let release!: () => void;
    const delivery = new Promise<void>((resolve) => {
      release = resolve;
    });
    transport.beginPublishing(async (frame) => {
      frames.push(frame);
      if (frames.length === 1) await delivery;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(frames).toHaveLength(1);
    transport.requestReset();
    release();
    await vi.advanceTimersByTimeAsync(125);
    const next = frames[1];
    expect(next).toBeDefined();
    if (!next) throw new Error("recovery atlas missing");
    expect(
      parseProgressiveFrameJpeg(new Uint8Array(await next.arrayBuffer()))
        ?.reset,
    ).toBe(true);
    expect(onError).not.toHaveBeenCalled();
    transport.stop();
  });

  it("fractally splits complete segments to preserve packet headroom", async () => {
    vi.useFakeTimers();
    const pixels = new Uint8ClampedArray(80 * 45 * 4);
    const frameContext = {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
    } as unknown as CanvasRenderingContext2D;
    const sampleContext = {
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: pixels })),
    } as unknown as CanvasRenderingContext2D;
    const strokeRect = vi.fn();
    const atlasContext = {
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      fillStyle: "",
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
      strokeRect,
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext")
      .mockReturnValueOnce(frameContext)
      .mockReturnValueOnce(sampleContext)
      .mockReturnValueOnce(atlasContext);
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      function (this: HTMLCanvasElement, callback: BlobCallback) {
        const bytes = new Uint8Array(
          Math.max(4, Math.ceil((this.width * this.height) / 8)),
        );
        bytes.set([0xff, 0xd8, 0xff, 0xd9]);
        callback(new Blob([bytes]));
      },
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(
      HTMLMediaElement.HAVE_CURRENT_DATA,
    );
    vi.spyOn(HTMLVideoElement.prototype, "videoWidth", "get").mockReturnValue(
      1280,
    );
    vi.spyOn(HTMLVideoElement.prototype, "videoHeight", "get").mockReturnValue(
      720,
    );

    const tightProfile = { ...profile, width: 320, height: 180 };
    const frames: Blob[] = [];
    const errors: string[] = [];
    let releaseFirstPacket = () => {};
    const firstPacketGate = new Promise<void>((resolve) => {
      releaseFirstPacket = resolve;
    });
    const transport = new AttentionFrameTransport({
      onError: (message) => errors.push(message),
    });
    transport.start({} as MediaStream, tightProfile, 4_096);
    transport.beginPublishing(async (frame) => {
      frames.push(frame);
      if (frames.length === 1) await firstPacketGate;
    });
    await vi.advanceTimersByTimeAsync(0);

    expect(frames).toHaveLength(1);
    releaseFirstPacket();
    await vi.advanceTimersByTimeAsync(0);
    expect(frames.length).toBeGreaterThan(1);
    expect(Math.max(...frames.map((frame) => frame.size))).toBeLessThanOrEqual(
      4_096 - 512,
    );
    const descriptors = await Promise.all(
      frames.map(async (frame) =>
        parseProgressiveFrameJpeg(new Uint8Array(await frame.arrayBuffer())),
      ),
    );
    expect(descriptors[0]?.reset).toBe(true);
    expect(descriptors.slice(1).every((frame) => frame?.reset === false)).toBe(
      true,
    );

    const coverage = new Uint8Array(320 * 180);
    for (const descriptor of descriptors) {
      expect(descriptor).not.toBeNull();
      for (const patch of descriptor!.patches) {
        expect(patch.sourceWidth).toBe(patch.destinationWidth);
        expect(patch.sourceHeight).toBe(patch.destinationHeight);
        for (
          let y = patch.destinationY;
          y < patch.destinationY + patch.destinationHeight;
          y += 1
        ) {
          for (
            let x = patch.destinationX;
            x < patch.destinationX + patch.destinationWidth;
            x += 1
          ) {
            const pixel = y * 320 + x;
            coverage[pixel] = (coverage[pixel] ?? 0) + 1;
          }
        }
      }
    }
    expect(coverage.every((count) => count === 1)).toBe(true);
    expect(strokeRect).not.toHaveBeenCalled();
    expect(errors).toEqual([]);

    transport.stop();
  });
});
