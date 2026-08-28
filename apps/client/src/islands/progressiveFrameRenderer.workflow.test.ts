import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeProgressiveFrameJpeg } from "../lib/progressiveFrame";
import { ProgressiveFrameRenderer } from "./progressiveFrameRenderer";

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

function frame({
  frameId,
  reset,
  destinationX = 0,
}: {
  frameId: number;
  reset: boolean;
  destinationX?: number;
}) {
  return encodeProgressiveFrameJpeg(jpeg, {
    frameId,
    reset,
    canvasWidth: 8,
    canvasHeight: 8,
    atlasWidth: 2,
    atlasHeight: 2,
    patches: [
      {
        segmentId: destinationX + 1,
        sourceX: 0,
        sourceY: 0,
        sourceWidth: 2,
        sourceHeight: 2,
        destinationX,
        destinationY: 0,
        destinationWidth: 4,
        destinationHeight: 4,
      },
    ],
  });
}

describe("ProgressiveFrameRenderer", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps prior pixels while ordered patches sharpen and change regions", async () => {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const context = {
      clearRect: vi.fn(),
      drawImage,
      fillRect,
      fillStyle: "",
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context,
    );
    const close = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.resolve({ width: 2, height: 2, close })),
    );
    const ready = vi.fn();
    const error = vi.fn();
    const resync = vi.fn();
    const canvas = document.createElement("canvas");
    const renderer = new ProgressiveFrameRenderer(canvas, {
      onReady: ready,
      onError: error,
      onResync: resync,
    });

    expect(renderer.render(frame({ frameId: 1, reset: true }))).toBe(true);
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(1));
    expect(canvas.hidden).toBe(false);
    expect(canvas.width).toBe(8);
    expect(drawImage).toHaveBeenCalledTimes(1);

    renderer.render(frame({ frameId: 2, reset: false, destinationX: 4 }));
    await vi.waitFor(() => expect(drawImage).toHaveBeenCalledTimes(2));
    expect(fillRect).toHaveBeenCalledTimes(1);

    renderer.render(frame({ frameId: 1, reset: false }));
    await Promise.resolve();
    await Promise.resolve();
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("retains and refreshes the canvas while complete resync sectors arrive", async () => {
    const drawImage = vi.fn();
    const fillRect = vi.fn();
    const context = {
      clearRect: vi.fn(),
      drawImage,
      fillRect,
      fillStyle: "",
      imageSmoothingEnabled: false,
      imageSmoothingQuality: "low",
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context,
    );
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.resolve({ width: 2, height: 2, close: vi.fn() })),
    );
    const ready = vi.fn();
    const canvas = document.createElement("canvas");
    const renderer = new ProgressiveFrameRenderer(canvas, {
      onReady: ready,
      onError: vi.fn(),
      onResync: vi.fn(),
    });

    renderer.render(frame({ frameId: 1, reset: true }));
    await vi.waitFor(() => expect(drawImage).toHaveBeenCalledTimes(1));
    renderer.reset({ preserveImage: true });
    renderer.render(frame({ frameId: 2, reset: true }));
    await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(2));
    expect(drawImage).toHaveBeenCalledTimes(2);
    expect(fillRect).toHaveBeenCalledTimes(1);
    expect(canvas.hidden).toBe(false);

    renderer.render(frame({ frameId: 2, reset: false, destinationX: 4 }));
    await vi.waitFor(() => expect(drawImage).toHaveBeenCalledTimes(3));
  });

  it("requests a new base after reset and ignores ordinary JPEGs", async () => {
    const context = {
      clearRect: vi.fn(),
    } as unknown as CanvasRenderingContext2D;
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(
      context,
    );
    const resync = vi.fn();
    const renderer = new ProgressiveFrameRenderer(
      document.createElement("canvas"),
      {
        onReady: vi.fn(),
        onError: vi.fn(),
        onResync: resync,
      },
    );

    expect(renderer.render(jpeg)).toBe(false);
    renderer.render(frame({ frameId: 2, reset: false }));
    await vi.waitFor(() => expect(resync).toHaveBeenCalledTimes(1));
  });
});

it("bounds decode backlog and requests a fresh base instead of adding latency", async () => {
  const context = {
    clearRect: vi.fn(),
    drawImage: vi.fn(),
    fillRect: vi.fn(),
    fillStyle: "",
  } as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(context);
  let resolveDecode!: (value: {
    width: number;
    height: number;
    close: () => void;
  }) => void;
  const decode = new Promise<{
    width: number;
    height: number;
    close: () => void;
  }>((resolve) => {
    resolveDecode = resolve;
  });
  vi.stubGlobal(
    "createImageBitmap",
    vi.fn(() => decode),
  );
  const ready = vi.fn();
  const error = vi.fn();
  const resync = vi.fn();
  const renderer = new ProgressiveFrameRenderer(
    document.createElement("canvas"),
    {
      onReady: ready,
      onError: error,
      onResync: resync,
    },
  );

  for (let frameId = 1; frameId <= 9; frameId += 1) {
    renderer.render(frame({ frameId, reset: true }));
  }
  expect(error).toHaveBeenCalledTimes(1);
  expect(resync).toHaveBeenCalledTimes(1);

  resolveDecode({ width: 2, height: 2, close: vi.fn() });
  await vi.waitFor(() => expect(ready).toHaveBeenCalledTimes(8));
});
