import {
  isProgressiveFrameJpeg,
  parseProgressiveFrameJpeg,
  type ParsedProgressiveFrame,
} from "../lib/progressiveFrame.js";

const MAX_PROGRESSIVE_JPEG_BYTES = 512 * 1024;
const MAX_PENDING_PROGRESSIVE_FRAMES = 8;

interface ProgressiveFrameRendererCallbacks {
  onError: (message: string) => void;
  onReady: () => void;
  onResync: () => void;
}

interface ProgressiveFrameResetOptions {
  preserveImage?: boolean;
}

interface DecodedJpeg {
  source: CanvasImageSource;
  width: number;
  height: number;
  close: () => void;
}

/** Reconstructs independent JPEG atlas packets onto one persistent canvas. */
export class ProgressiveFrameRenderer {
  private currentFrameId = 0;
  private generation = 0;
  private initialized = false;
  private pendingFrames = 0;
  private renderQueue: Promise<void> = Promise.resolve();
  private resyncRequested = false;
  private readonly segmentFrames = new Map<number, number>();

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly callbacks: ProgressiveFrameRendererCallbacks,
  ) {
    if (!canvas.getContext("2d", { alpha: false })) {
      throw new Error("progressive screen reconstruction is unavailable");
    }
    canvas.hidden = true;
  }

  render(bytes: Uint8Array): boolean {
    if (!isProgressiveFrameJpeg(bytes)) return false;
    if (!bytes.length || bytes.length > MAX_PROGRESSIVE_JPEG_BYTES) {
      this.rejectFrame("receiver rejected an oversized progressive frame");
      return true;
    }
    const frame = parseProgressiveFrameJpeg(bytes);
    if (!frame) {
      this.rejectFrame("receiver rejected an invalid progressive frame");
      return true;
    }
    if (this.pendingFrames >= MAX_PENDING_PROGRESSIVE_FRAMES) {
      this.rejectFrame("progressive screen decoder fell behind live updates");
      return true;
    }
    const generation = this.generation;
    this.pendingFrames += 1;
    this.renderQueue = this.renderQueue
      .then(() => this.renderFrame(frame, generation))
      .finally(() => {
        if (generation === this.generation) {
          this.pendingFrames = Math.max(0, this.pendingFrames - 1);
        }
      });
    return true;
  }

  reset({ preserveImage = false }: ProgressiveFrameResetOptions = {}): void {
    const keepImage =
      preserveImage &&
      this.initialized &&
      !this.canvas.hidden &&
      this.canvas.width > 0 &&
      this.canvas.height > 0;
    this.generation += 1;
    this.currentFrameId = 0;
    this.initialized = keepImage;
    this.pendingFrames = 0;
    this.renderQueue = Promise.resolve();
    this.resyncRequested = false;
    this.segmentFrames.clear();
    if (!keepImage) {
      this.canvas.hidden = true;
      this.canvas
        .getContext("2d")
        ?.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  private async renderFrame(
    frame: ParsedProgressiveFrame,
    generation: number,
  ): Promise<void> {
    if (generation !== this.generation || frame.frameId < this.currentFrameId) {
      return;
    }
    if (
      !frame.reset &&
      (!this.initialized ||
        this.canvas.width !== frame.canvasWidth ||
        this.canvas.height !== frame.canvasHeight)
    ) {
      this.rejectFrame("progressive screen stream requires a new base layer");
      return;
    }

    let decoded: DecodedJpeg | null = null;
    try {
      decoded = await decodeJpeg(frame.jpegBytes);
      if (
        generation !== this.generation ||
        frame.frameId < this.currentFrameId
      ) {
        return;
      }
      if (
        decoded.width !== frame.atlasWidth ||
        decoded.height !== frame.atlasHeight
      ) {
        throw new Error("progressive atlas dimensions do not match");
      }
      const preserveBase =
        frame.reset &&
        this.initialized &&
        !this.canvas.hidden &&
        this.canvas.width === frame.canvasWidth &&
        this.canvas.height === frame.canvasHeight;
      if (frame.reset && !preserveBase) {
        this.canvas.width = frame.canvasWidth;
        this.canvas.height = frame.canvasHeight;
        this.segmentFrames.clear();
        this.initialized = true;
      }
      const context = this.canvas.getContext("2d", { alpha: false });
      if (!context)
        throw new Error("progressive canvas context is unavailable");
      if (frame.reset && !preserveBase) {
        context.fillStyle = "#05080c";
        context.fillRect(0, 0, this.canvas.width, this.canvas.height);
      }
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = "high";
      for (const patch of frame.patches) {
        const previousFrame = this.segmentFrames.get(patch.segmentId);
        if (previousFrame !== undefined && previousFrame >= frame.frameId) {
          continue;
        }
        context.imageSmoothingEnabled =
          patch.sourceWidth !== patch.destinationWidth ||
          patch.sourceHeight !== patch.destinationHeight;
        context.drawImage(
          decoded.source,
          patch.sourceX,
          patch.sourceY,
          patch.sourceWidth,
          patch.sourceHeight,
          patch.destinationX,
          patch.destinationY,
          patch.destinationWidth,
          patch.destinationHeight,
        );
        this.segmentFrames.set(patch.segmentId, frame.frameId);
      }
      this.currentFrameId = frame.frameId;
      if (frame.reset) this.resyncRequested = false;
      this.canvas.hidden = false;
      this.callbacks.onReady();
    } catch {
      if (generation === this.generation) {
        this.rejectFrame("receiver could not reconstruct a progressive frame");
      }
    } finally {
      decoded?.close();
    }
  }

  private rejectFrame(message: string): void {
    if (this.resyncRequested) return;
    this.resyncRequested = true;
    this.callbacks.onError(message);
    this.callbacks.onResync();
  }
}

async function decodeJpeg(bytes: Uint8Array): Promise<DecodedJpeg> {
  const ownedBytes = new Uint8Array(bytes);
  const blob = new Blob([ownedBytes.buffer], { type: "image/jpeg" });
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(blob);
    return {
      source: bitmap,
      width: bitmap.width,
      height: bitmap.height,
      close: () => bitmap.close(),
    };
  }

  const url = URL.createObjectURL(blob);
  const image = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("progressive JPEG decode failed"));
      image.src = url;
    });
    return {
      source: image,
      width: image.naturalWidth,
      height: image.naturalHeight,
      close: () => URL.revokeObjectURL(url),
    };
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  }
}
