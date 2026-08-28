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

describe("AttentionFrameTransport", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.replaceChildren();
  });

  it("sends a complete base and regenerates only changed adaptive segments", async () => {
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

    await vi.advanceTimersByTimeAsync(1_500);
    expect(frames).toHaveLength(1);

    pixels[0] = 48;
    await vi.advanceTimersByTimeAsync(125);
    expect(frames).toHaveLength(2);
    const changed = parseProgressiveFrameJpeg(
      new Uint8Array(await frames.at(-1)!.arrayBuffer()),
    );
    expect(changed?.reset).toBe(false);
    expect(changed?.patches).toHaveLength(1);
    expect(changed!.patches[0]).toMatchObject({
      sourceWidth: 32,
      sourceHeight: 32,
      destinationWidth: 32,
      destinationHeight: 32,
    });
    const changedSegmentId = changed!.patches[0]!.segmentId;

    await vi.advanceTimersByTimeAsync(500);
    expect(frames).toHaveLength(2);

    pixels[1] = 48;
    await vi.advanceTimersByTimeAsync(125);
    expect(frames).toHaveLength(3);
    const regenerated = parseProgressiveFrameJpeg(
      new Uint8Array(await frames.at(-1)!.arrayBuffer()),
    );
    expect(regenerated?.patches).toHaveLength(1);
    expect(regenerated!.patches[0]!.segmentId).toBe(changedSegmentId);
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
