import { monotonicNow } from "../lib/monotonicClock.js";
import type {
  ProgressiveFrameDescriptor,
  ProgressiveFramePatch,
} from "../lib/progressiveFrame.js";
import { encodeProgressiveFrameJpeg } from "../lib/progressiveFrame.js";
import {
  adaptiveScreenSectors,
  changedScreenTiles,
  screenSectorsMatchTiles,
  splitScreenSector,
  type ScreenTileSector,
} from "../lib/screenFrameAttention.js";
import type { QualityProfile } from "../lib/mediaProfiles.js";
import { drawContain, streamVideo } from "./mediaComposition.js";

const ATTENTION_SAMPLE_WIDTH = 80;
const ATTENTION_SAMPLE_HEIGHT = 45;
const FIRST_FRAME_TIMEOUT_MS = 8_000;
const MAX_SEGMENT_PACKET_BYTES = 40 * 1024;
const MAX_ATLAS_WIDTH = 1536;
const MAX_ATLAS_HEIGHT = 4096;
const ATLAS_GUTTER = 4;
const JPEG_EDGE_PADDING = 8;
const MIN_PACKET_HEADROOM_BYTES = 512;
const MAX_PACKET_HEADROOM_BYTES = 4 * 1024;
const PACKET_HEADROOM_RATIO = 0.1;
const TILE_SIZE = 32;
const MAX_TILE_AGE_MS = 2_000;

/** Metadata attached to every published transport packet. */
export interface FramePublishMeta {
  /**
   * The packet begins a complete canvas redraw (or is a standalone clip), so
   * the receiver can render it without any earlier frame and the transport
   * should rank it above progressive refinements.
   */
  fullFrame: boolean;
}

interface AttentionFrameCallbacks {
  getCompressionPressure?: () => number;
  onEncoded?: (metric: {
    rawBytes: number;
    encodedBytes: number;
    durationMs: number;
  }) => void;
  onError: (message: string) => void;
}

interface AtlasItem {
  destinationX: number;
  destinationY: number;
  destinationWidth: number;
  destinationHeight: number;
  segmentId: number;
  sourceWidth: number;
  sourceHeight: number;
}

interface AtlasPlacement extends AtlasItem {
  atlasX: number;
  atlasY: number;
  captureX: number;
  captureY: number;
  captureWidth: number;
  captureHeight: number;
  encodedWidth: number;
  encodedHeight: number;
  paddingLeft: number;
  paddingTop: number;
}

interface AtlasBuild {
  canvas: HTMLCanvasElement;
  descriptor: ProgressiveFrameDescriptor;
}

interface EncodedPacket {
  blob: Blob;
  fullFrame: boolean;
}

export class AttentionFrameTransport {
  private activeGeneration = 0;
  private atlasCanvas: HTMLCanvasElement | null = null;
  private atlasContext: CanvasRenderingContext2D | null = null;
  private captureActive = false;
  private firstFrameTimer = 0;
  private forceReset = true;
  private resetRevision = 0;
  private tileRefreshAt = new Float64Array(0);
  private frameCanvas: HTMLCanvasElement | null = null;
  private frameContext: CanvasRenderingContext2D | null = null;
  private frameId = 0;
  private frameTimer = 0;
  private packetBudget = MAX_SEGMENT_PACKET_BYTES;
  private previousSample: Uint8ClampedArray | null = null;
  private processing = false;
  private profile: QualityProfile | null = null;
  private publish:
    ((frame: Blob, meta: FramePublishMeta) => void | Promise<void>) | null =
    null;
  private sampleContext: CanvasRenderingContext2D | null = null;
  private tileColumns = 0;
  private tileRows = 0;
  private video: HTMLVideoElement | null = null;

  constructor(private readonly callbacks: AttentionFrameCallbacks) {}

  get active(): boolean {
    return this.captureActive;
  }

  start(
    stream: MediaStream,
    profile: QualityProfile,
    packetBudget = MAX_SEGMENT_PACKET_BYTES,
  ): void {
    this.stop();
    const frameCanvas = document.createElement("canvas");
    const sampleCanvas = document.createElement("canvas");
    const atlasCanvas = document.createElement("canvas");
    if (typeof atlasCanvas.toBlob !== "function") {
      throw new Error("progressive screen frames are unavailable");
    }
    frameCanvas.width = Math.max(
      320,
      Math.min(1280, Math.round(profile.width)),
    );
    frameCanvas.height = Math.max(
      180,
      Math.min(720, Math.round(profile.height)),
    );
    sampleCanvas.width = ATTENTION_SAMPLE_WIDTH;
    sampleCanvas.height = ATTENTION_SAMPLE_HEIGHT;
    const frameContext = frameCanvas.getContext("2d", { alpha: false });
    const sampleContext = sampleCanvas.getContext("2d", { alpha: false });
    const atlasContext = atlasCanvas.getContext("2d", { alpha: false });
    if (!frameContext || !sampleContext || !atlasContext) {
      throw new Error("progressive screen rendering is unavailable");
    }

    const generation = ++this.activeGeneration;
    this.atlasCanvas = atlasCanvas;
    this.atlasContext = atlasContext;
    this.captureActive = true;
    this.forceReset = true;
    this.frameCanvas = frameCanvas;
    this.frameContext = frameContext;
    this.packetBudget = Math.max(
      1024,
      Math.min(MAX_SEGMENT_PACKET_BYTES, Math.floor(packetBudget)),
    );
    this.profile = profile;
    this.sampleContext = sampleContext;
    this.tileColumns = Math.ceil(frameCanvas.width / TILE_SIZE);
    this.tileRows = Math.ceil(frameCanvas.height / TILE_SIZE);
    this.tileRefreshAt = new Float64Array(this.tileColumns * this.tileRows);
    this.video = streamVideo(stream);
    this.firstFrameTimer = window.setTimeout(() => {
      if (this.captureActive && generation === this.activeGeneration) {
        this.callbacks.onError(
          "screen capture was authorized, but no progressive frame was produced",
        );
      }
    }, FIRST_FRAME_TIMEOUT_MS);
    const intervalMs = Math.max(
      125,
      Math.round(1000 / Math.max(2, Math.min(8, profile.fps))),
    );
    this.frameTimer = window.setInterval(
      () => void this.captureFrame(generation),
      intervalMs,
    );
  }

  beginPublishing(
    publish: (frame: Blob, meta: FramePublishMeta) => void | Promise<void>,
  ): void {
    this.publish = publish;
    this.previousSample = null;
    this.forceReset = true;
    this.resetRevision += 1;
    void this.captureFrame(this.activeGeneration);
  }

  /**
   * Ask the next tick for a full canvas reset instead of a delta patch. Used
   * when a patch may have been lost, so the receiver's canvas can heal within
   * the same epoch instead of restarting the whole capture.
   */
  requestReset(): void {
    if (!this.captureActive || !this.publish) return;
    this.forceReset = true;
    this.resetRevision += 1;
    void this.captureFrame(this.activeGeneration);
  }

  stop(): void {
    this.activeGeneration += 1;
    this.captureActive = false;
    this.publish = null;
    this.previousSample = null;
    this.processing = false;
    this.forceReset = true;
    this.frameId = 0;
    this.packetBudget = MAX_SEGMENT_PACKET_BYTES;
    this.tileColumns = 0;
    this.tileRows = 0;
    this.tileRefreshAt = new Float64Array(0);
    window.clearTimeout(this.firstFrameTimer);
    window.clearInterval(this.frameTimer);
    this.firstFrameTimer = 0;
    this.frameTimer = 0;
    if (this.video) {
      this.video.pause();
      this.video.srcObject = null;
      this.video.remove();
    }
    this.video = null;
    this.frameCanvas = null;
    this.frameContext = null;
    this.sampleContext = null;
    this.atlasCanvas = null;
    this.atlasContext = null;
    this.profile = null;
  }

  private async captureFrame(generation: number): Promise<void> {
    const video = this.video;
    const frameCanvas = this.frameCanvas;
    const frameContext = this.frameContext;
    const sampleContext = this.sampleContext;
    const profile = this.profile;
    const publish = this.publish;
    if (
      this.processing ||
      !this.captureActive ||
      generation !== this.activeGeneration ||
      !video ||
      !frameCanvas ||
      !frameContext ||
      !sampleContext ||
      !profile ||
      !publish ||
      video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA ||
      video.videoWidth < 1 ||
      video.videoHeight < 1
    ) {
      return;
    }
    this.processing = true;
    try {
      sampleContext.drawImage(
        video,
        0,
        0,
        ATTENTION_SAMPLE_WIDTH,
        ATTENTION_SAMPLE_HEIGHT,
      );
      const sample = sampleContext.getImageData(
        0,
        0,
        ATTENTION_SAMPLE_WIDTH,
        ATTENTION_SAMPLE_HEIGHT,
      ).data;
      const rawChanges = changedScreenTiles(this.previousSample, sample, {
        sampleWidth: ATTENTION_SAMPLE_WIDTH,
        sampleHeight: ATTENTION_SAMPLE_HEIGHT,
        tileColumns: this.tileColumns,
        tileRows: this.tileRows,
      });
      const capturedAt = monotonicNow();
      const resetRevision = this.resetRevision;
      const reset = this.forceReset;
      // Stagger a refresh sweep across rows. Static or below-threshold pieces
      // must be resent too; motion elsewhere cannot postpone their deadlines.
      const dueTiles = new Set(rawChanges);
      for (let tile = 0; tile < this.tileRefreshAt.length; tile += 1) {
        if (capturedAt >= this.tileRefreshAt[tile]!) dueTiles.add(tile);
      }
      const changedTiles = reset
        ? Array.from(
            { length: this.tileColumns * this.tileRows },
            (_, tile) => tile,
          )
        : [...dueTiles];
      if (changedTiles.length === 0) {
        return;
      }

      frameContext.fillStyle = "#05080c";
      frameContext.fillRect(0, 0, frameCanvas.width, frameCanvas.height);
      drawContain(
        frameContext,
        video,
        0,
        0,
        frameCanvas.width,
        frameCanvas.height,
      );
      this.frameId = (this.frameId + 1) >>> 0;
      if (this.frameId === 0) this.frameId = 1;
      const sectors = adaptiveScreenSectors(
        changedTiles,
        this.tileColumns,
        this.tileRows,
      );
      if (
        !screenSectorsMatchTiles(
          sectors,
          changedTiles,
          this.tileColumns,
          this.tileRows,
        )
      ) {
        throw new Error("progressive screen sectors lost grid coverage");
      }
      const encodingStartedAt = monotonicNow();
      const packets = await this.encodePackets(reset, sectors, profile);
      this.callbacks.onEncoded?.({
        rawBytes: this.rawSectorBytes(sectors),
        encodedBytes: packets.reduce(
          (total, packet) => total + packet.blob.size,
          0,
        ),
        durationMs: monotonicNow() - encodingStartedAt,
      });
      if (
        !this.captureActive ||
        generation !== this.activeGeneration ||
        packets.length === 0
      ) {
        return;
      }

      for (const packet of packets) {
        if (
          !this.captureActive ||
          generation !== this.activeGeneration ||
          publish !== this.publish
        ) {
          return;
        }
        await publish(packet.blob, { fullFrame: packet.fullFrame });
      }
      if (
        !this.captureActive ||
        generation !== this.activeGeneration ||
        publish !== this.publish
      ) {
        return;
      }
      this.previousSample = new Uint8ClampedArray(sample);
      for (const tile of changedTiles) {
        const row = Math.floor(tile / this.tileColumns);
        this.tileRefreshAt[tile] =
          capturedAt +
          MAX_TILE_AGE_MS * (reset ? (row + 1) / this.tileRows : 1);
      }
      // A failed delivery can request recovery while publish() is pending.
      // Only consume the reset request that this capture actually observed.
      this.forceReset = this.resetRevision !== resetRevision;
      window.clearTimeout(this.firstFrameTimer);
      this.firstFrameTimer = 0;
    } catch {
      if (this.captureActive && generation === this.activeGeneration) {
        this.callbacks.onError(
          "progressive screen capture could not encode the current frame",
        );
      }
    } finally {
      if (generation === this.activeGeneration) this.processing = false;
    }
  }

  /**
   * Pack only complete spatial segments. The measured wrapped JPEG must stay
   * below a headroom target; a region that does not fit is recursively split
   * before any packet from the generation is published. The first packet of a
   * canvas reset carries `fullFrame` so the queue can rank it as a complete
   * picture ahead of progressive refinements.
   */
  private async encodePackets(
    reset: boolean,
    sectors: readonly ScreenTileSector[],
    profile: QualityProfile,
  ): Promise<EncodedPacket[]> {
    if (!sectors.length) return [];
    const packets: EncodedPacket[] = [];
    const pending = [...sectors];
    const targetBytes = this.packetTargetBytes();
    const qualities = jpegQualitySteps(
      profile,
      this.callbacks.getCompressionPressure?.() ?? 0,
    );
    let batch: ScreenTileSector[] = [];
    let batchPacket: Blob | null = null;
    let nextPacketResetsCanvas = reset;
    while (pending.length) {
      const sector = pending.shift();
      if (!sector) continue;
      const candidate = [...batch, sector];
      const candidatePacket = await this.encodeAtlasPacket(
        nextPacketResetsCanvas,
        candidate,
        qualities[0]!,
      );
      if (candidatePacket && candidatePacket.size <= targetBytes) {
        batch = candidate;
        batchPacket = candidatePacket;
        continue;
      }
      if (batch.length && batchPacket) {
        packets.push({ blob: batchPacket, fullFrame: nextPacketResetsCanvas });
        nextPacketResetsCanvas = false;
        batch = [];
        batchPacket = null;
        pending.unshift(sector);
        continue;
      }
      const compactPacket = await this.encodePacketAtQualities(
        nextPacketResetsCanvas,
        [sector],
        qualities.slice(1),
        targetBytes,
      );
      if (compactPacket) {
        packets.push({
          blob: compactPacket,
          fullFrame: nextPacketResetsCanvas,
        });
        nextPacketResetsCanvas = false;
        continue;
      }
      const split = splitScreenSector(sector);
      if (split.length) {
        pending.unshift(...split);
        continue;
      }
      const fallback = await this.encodeAtlasPacket(
        nextPacketResetsCanvas,
        [sector],
        0.4,
      );
      if (!fallback || fallback.size > this.packetBudget) {
        throw new Error("progressive sector exceeds one transport packet");
      }
      packets.push({ blob: fallback, fullFrame: nextPacketResetsCanvas });
      nextPacketResetsCanvas = false;
    }
    if (batchPacket) {
      packets.push({ blob: batchPacket, fullFrame: nextPacketResetsCanvas });
    }
    return packets;
  }

  private async encodePacketAtQualities(
    reset: boolean,
    sectors: readonly ScreenTileSector[],
    qualities: readonly number[],
    targetBytes: number,
  ): Promise<Blob | null> {
    for (const quality of qualities) {
      const packet = await this.encodeAtlasPacket(reset, sectors, quality);
      if (packet && packet.size <= targetBytes) return packet;
    }
    return null;
  }

  private rawSectorBytes(sectors: readonly ScreenTileSector[]): number {
    return sectors.reduce((total, sector) => {
      const item = this.sectorItem(sector);
      return total + item.destinationWidth * item.destinationHeight * 4;
    }, 0);
  }

  private packetTargetBytes(): number {
    const headroom = Math.max(
      MIN_PACKET_HEADROOM_BYTES,
      Math.min(
        MAX_PACKET_HEADROOM_BYTES,
        Math.ceil(this.packetBudget * PACKET_HEADROOM_RATIO),
      ),
    );
    return Math.max(MIN_PACKET_HEADROOM_BYTES, this.packetBudget - headroom);
  }

  private async encodeAtlasPacket(
    reset: boolean,
    sectors: readonly ScreenTileSector[],
    quality: number,
  ): Promise<Blob | null> {
    const atlas = this.buildAtlas(reset, sectors);
    const jpeg = await encodeJpeg(atlas.canvas, quality);
    if (!jpeg) return null;
    const bytes = encodeProgressiveFrameJpeg(
      new Uint8Array(await jpeg.arrayBuffer()),
      atlas.descriptor,
    );
    if (!bytes.length) return null;
    return new Blob([new Uint8Array(bytes).buffer], { type: "image/jpeg" });
  }

  private buildAtlas(
    reset: boolean,
    sectors: readonly ScreenTileSector[],
  ): AtlasBuild {
    const frameCanvas = this.frameCanvas;
    const atlasCanvas = this.atlasCanvas;
    const atlasContext = this.atlasContext;
    if (!frameCanvas || !atlasCanvas || !atlasContext) {
      throw new Error("progressive screen atlas is unavailable");
    }
    const items: AtlasItem[] = [];
    if (reset && !sectors.length) {
      throw new Error("progressive screen reset has no complete segments");
    }
    for (const sector of sectors) items.push(this.sectorItem(sector));
    if (!items.length) {
      throw new Error("progressive screen atlas has no patches");
    }

    const placements: AtlasPlacement[] = [];
    let x = ATLAS_GUTTER;
    let y = ATLAS_GUTTER;
    let shelfHeight = 0;
    let usedWidth = 0;
    for (const item of items) {
      const prepared = this.prepareAtlasItem(item);
      if (prepared.encodedWidth + ATLAS_GUTTER * 2 > MAX_ATLAS_WIDTH) {
        throw new Error("progressive screen sector is too wide");
      }
      if (
        x > ATLAS_GUTTER &&
        x + prepared.encodedWidth + ATLAS_GUTTER > MAX_ATLAS_WIDTH
      ) {
        x = ATLAS_GUTTER;
        y += shelfHeight + ATLAS_GUTTER;
        shelfHeight = 0;
      }
      placements.push({ ...prepared, atlasX: x, atlasY: y });
      x += prepared.encodedWidth + ATLAS_GUTTER;
      shelfHeight = Math.max(shelfHeight, prepared.encodedHeight);
      usedWidth = Math.max(usedWidth, x);
    }
    const atlasHeight = y + shelfHeight + ATLAS_GUTTER;
    if (atlasHeight > MAX_ATLAS_HEIGHT) {
      throw new Error("progressive screen atlas is too tall");
    }
    atlasCanvas.width = Math.max(1, Math.min(MAX_ATLAS_WIDTH, usedWidth));
    atlasCanvas.height = Math.max(1, atlasHeight);
    atlasContext.fillStyle = "#05080c";
    atlasContext.fillRect(0, 0, atlasCanvas.width, atlasCanvas.height);
    atlasContext.imageSmoothingEnabled = true;
    atlasContext.imageSmoothingQuality = "high";
    const patches: ProgressiveFramePatch[] = [];
    for (const placement of placements) {
      atlasContext.drawImage(
        frameCanvas,
        placement.captureX,
        placement.captureY,
        placement.captureWidth,
        placement.captureHeight,
        placement.atlasX,
        placement.atlasY,
        placement.encodedWidth,
        placement.encodedHeight,
      );
      patches.push({
        segmentId: placement.segmentId,
        sourceX: placement.atlasX + placement.paddingLeft,
        sourceY: placement.atlasY + placement.paddingTop,
        sourceWidth: placement.sourceWidth,
        sourceHeight: placement.sourceHeight,
        destinationX: placement.destinationX,
        destinationY: placement.destinationY,
        destinationWidth: placement.destinationWidth,
        destinationHeight: placement.destinationHeight,
      });
    }
    return {
      canvas: atlasCanvas,
      descriptor: {
        frameId: this.frameId,
        canvasWidth: frameCanvas.width,
        canvasHeight: frameCanvas.height,
        atlasWidth: atlasCanvas.width,
        atlasHeight: atlasCanvas.height,
        reset,
        patches,
      },
    };
  }

  private sectorItem(sector: ScreenTileSector): AtlasItem {
    const frameCanvas = this.frameCanvas;
    if (!frameCanvas)
      throw new Error("progressive screen frame is unavailable");
    const coreX = sector.column * TILE_SIZE;
    const coreY = sector.row * TILE_SIZE;
    const coreRight = Math.min(
      frameCanvas.width,
      (sector.column + sector.columnSpan) * TILE_SIZE,
    );
    const coreBottom = Math.min(
      frameCanvas.height,
      (sector.row + sector.rowSpan) * TILE_SIZE,
    );
    const destinationX = coreX;
    const destinationY = coreY;
    const destinationRight = coreRight;
    const destinationBottom = coreBottom;
    return {
      destinationX,
      destinationY,
      destinationWidth: destinationRight - destinationX,
      destinationHeight: destinationBottom - destinationY,
      segmentId: sector.segmentId,
      sourceWidth: destinationRight - destinationX,
      sourceHeight: destinationBottom - destinationY,
    };
  }

  private prepareAtlasItem(
    item: AtlasItem,
  ): Omit<AtlasPlacement, "atlasX" | "atlasY"> {
    const frameCanvas = this.frameCanvas;
    if (!frameCanvas)
      throw new Error("progressive screen frame is unavailable");
    const scaleX = item.sourceWidth / item.destinationWidth;
    const scaleY = item.sourceHeight / item.destinationHeight;
    // Encode surrounding pixels for JPEG context, then expose only the exact
    // segment core. Padding and atlas gutters can never become visible grid marks.
    const destinationPaddingX = Math.ceil(JPEG_EDGE_PADDING / scaleX);
    const destinationPaddingY = Math.ceil(JPEG_EDGE_PADDING / scaleY);
    const captureX = Math.max(0, item.destinationX - destinationPaddingX);
    const captureY = Math.max(0, item.destinationY - destinationPaddingY);
    const captureRight = Math.min(
      frameCanvas.width,
      item.destinationX + item.destinationWidth + destinationPaddingX,
    );
    const captureBottom = Math.min(
      frameCanvas.height,
      item.destinationY + item.destinationHeight + destinationPaddingY,
    );
    const paddingLeft = Math.round((item.destinationX - captureX) * scaleX);
    const paddingTop = Math.round((item.destinationY - captureY) * scaleY);
    const paddingRight = Math.round(
      (captureRight - item.destinationX - item.destinationWidth) * scaleX,
    );
    const paddingBottom = Math.round(
      (captureBottom - item.destinationY - item.destinationHeight) * scaleY,
    );
    return {
      ...item,
      captureX,
      captureY,
      captureWidth: captureRight - captureX,
      captureHeight: captureBottom - captureY,
      encodedWidth: paddingLeft + item.sourceWidth + paddingRight,
      encodedHeight: paddingTop + item.sourceHeight + paddingBottom,
      paddingLeft,
      paddingTop,
    };
  }
}

function jpegQuality(
  profile: QualityProfile,
  level: number,
  pressure = 0,
): number {
  const levels = [0.52, 0.66, 0.78];
  const profileAdjustment =
    profile.quality === "high" ? 0.04 : profile.quality === "low" ? -0.04 : 0;
  return Math.max(
    0.4,
    Math.min(
      0.84,
      (levels[Math.min(level, levels.length - 1)] ?? 0.52) +
        profileAdjustment -
        Math.max(0, Math.min(1, pressure)) * 0.16,
    ),
  );
}

function jpegQualitySteps(profile: QualityProfile, pressure: number): number[] {
  const preferred = jpegQuality(profile, 2, pressure);
  return Array.from(
    new Set(
      [preferred, preferred - 0.12, preferred - 0.24, 0.4].map((quality) =>
        Math.max(0.4, quality).toFixed(2),
      ),
    ),
    Number,
  );
}

function encodeJpeg(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality),
  );
}
