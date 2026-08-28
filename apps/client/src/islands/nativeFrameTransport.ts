import { base64UrlToBytes } from "../lib/base64.js";
import type { QualityProfile } from "../lib/mediaProfiles.js";
import {
  startNativeScreenCapture,
  stopNativeScreenCapture,
  type NativeCaptureEvent,
} from "../platform/tauri.js";

const FIRST_FRAME_TIMEOUT_MS = 8_000;
const MAX_ENCODED_FRAME_CHARS = 700_000;
const MAX_FRAME_BYTES = 512 * 1024;

interface NativeFrameElements {
  local: HTMLImageElement;
  remote: HTMLImageElement;
}

interface NativeFrameCallbacks {
  onLocalError: (message: string) => void;
  onRemoteError: (message: string) => void;
  onRemoteReady: () => void;
}

export class NativeFrameTransport {
  private activeGeneration = 0;
  private firstFrameTimer = 0;
  private localActive = false;
  private localUrl = "";
  private latestFrame: Blob | null = null;
  private latestFrameData = "";
  private publish: ((frame: Blob) => void) | null = null;
  private remoteUrl = "";
  private stopPromise: Promise<void> | null = null;

  constructor(
    private readonly elements: NativeFrameElements,
    private readonly callbacks: NativeFrameCallbacks,
  ) {
    elements.remote.onload = () => {
      if (!this.remoteUrl) return;
      elements.remote.hidden = false;
      callbacks.onRemoteReady();
    };
    elements.remote.onerror = () => {
      if (this.remoteUrl)
        callbacks.onRemoteError(
          "receiver could not display a native screen frame",
        );
    };
  }

  get active(): boolean {
    return this.localActive;
  }

  async start(profile: QualityProfile): Promise<void> {
    await this.stopLocal();
    const generation = ++this.activeGeneration;
    this.localActive = true;
    this.firstFrameTimer = window.setTimeout(() => {
      if (this.localActive && generation === this.activeGeneration)
        this.callbacks.onLocalError(
          "native screen capture was authorized, but PipeWire produced no frames",
        );
    }, FIRST_FRAME_TIMEOUT_MS);
    try {
      await startNativeScreenCapture(nativeProfile(profile), (event) =>
        this.handleCaptureEvent(event, generation),
      );
      if (!this.localActive || generation !== this.activeGeneration) {
        await stopNativeScreenCapture().catch(() => {});
        throw new Error("native screen capture was cancelled");
      }
    } catch (error) {
      if (generation === this.activeGeneration) this.resetLocal();
      throw error;
    }
  }

  beginPublishing(publish: (frame: Blob) => void): void {
    this.publish = publish;
    if (this.latestFrame) publish(this.latestFrame);
  }

  async stopLocal(): Promise<void> {
    const wasActive = this.localActive;
    this.resetLocal();
    if (wasActive && !this.stopPromise) {
      const stopping = stopNativeScreenCapture().catch(() => {});
      this.stopPromise = stopping;
      void stopping.finally(() => {
        if (this.stopPromise === stopping) this.stopPromise = null;
      });
    }
    if (this.stopPromise) await this.stopPromise;
  }

  renderRemote(bytes: Uint8Array, mimeType: string): boolean {
    if (mimeType.split(";", 1)[0]?.trim().toLowerCase() !== "image/jpeg")
      return false;
    if (!bytes.length || bytes.length > MAX_FRAME_BYTES) {
      this.callbacks.onRemoteError(
        "receiver rejected an invalid native screen frame",
      );
      return true;
    }
    const nextUrl = URL.createObjectURL(
      new Blob([new Uint8Array(bytes).buffer], { type: "image/jpeg" }),
    );
    const previous = this.remoteUrl;
    this.remoteUrl = nextUrl;
    this.elements.remote.src = nextUrl;
    if (previous) URL.revokeObjectURL(previous);
    return true;
  }

  resetRemote(): void {
    this.elements.remote.hidden = true;
    this.elements.remote.removeAttribute("src");
    if (this.remoteUrl) URL.revokeObjectURL(this.remoteUrl);
    this.remoteUrl = "";
  }

  destroy(): void {
    void this.stopLocal();
    this.resetRemote();
    this.elements.remote.onload = null;
    this.elements.remote.onerror = null;
  }

  private handleCaptureEvent(
    event: NativeCaptureEvent,
    generation: number,
  ): void {
    if (!this.localActive || generation !== this.activeGeneration) return;
    if (event.type === "error") {
      this.callbacks.onLocalError(event.message);
      return;
    }
    if (event.type === "ended") {
      this.callbacks.onLocalError("native screen capture ended unexpectedly");
      return;
    }
    if (
      event.mimeType !== "image/jpeg" ||
      event.width < 1 ||
      event.height < 1 ||
      event.dataBase64.length > MAX_ENCODED_FRAME_CHARS
    ) {
      this.callbacks.onLocalError(
        "native screen capture produced an invalid frame",
      );
      return;
    }
    let bytes: Uint8Array;
    try {
      bytes = base64UrlToBytes(event.dataBase64);
    } catch {
      this.callbacks.onLocalError(
        "native screen capture produced a malformed frame",
      );
      return;
    }
    if (!bytes.length || bytes.length > MAX_FRAME_BYTES) {
      this.callbacks.onLocalError(
        "native screen capture produced an oversized frame",
      );
      return;
    }
    window.clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = 0;
    if (event.dataBase64 === this.latestFrameData) return;
    this.latestFrameData = event.dataBase64;
    const frame = new Blob([new Uint8Array(bytes).buffer], {
      type: "image/jpeg",
    });
    this.latestFrame = frame;
    this.showLocal(frame);
    this.publish?.(frame);
  }

  private showLocal(frame: Blob): void {
    const nextUrl = URL.createObjectURL(frame);
    const previous = this.localUrl;
    this.localUrl = nextUrl;
    this.elements.local.src = nextUrl;
    this.elements.local.hidden = false;
    if (previous) URL.revokeObjectURL(previous);
  }

  private resetLocal(): void {
    this.activeGeneration += 1;
    this.localActive = false;
    this.publish = null;
    this.latestFrame = null;
    this.latestFrameData = "";
    window.clearTimeout(this.firstFrameTimer);
    this.firstFrameTimer = 0;
    this.elements.local.hidden = true;
    this.elements.local.removeAttribute("src");
    if (this.localUrl) URL.revokeObjectURL(this.localUrl);
    this.localUrl = "";
  }
}

function nativeProfile(profile: QualityProfile) {
  const quality =
    profile.quality === "high" ? 70 : profile.quality === "low" ? 50 : 60;
  return {
    width: Math.max(320, Math.min(1280, Math.round(profile.width))),
    height: Math.max(180, Math.min(720, Math.round(profile.height))),
    fps: Math.max(2, Math.min(8, Math.round(profile.fps))),
    jpegQuality: quality,
  };
}
