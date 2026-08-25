const HAVE_CURRENT_DATA = 2;
/** Bound the retired set so continuous decode errors cannot leak URLs. */
const MAX_RETIRED_OBJECT_URLS = 8;

interface VideoFrameState {
  readyState: number;
  videoHeight: number;
  videoWidth: number;
}

export function hasRenderableVideoFrame({
  readyState,
  videoHeight,
  videoWidth,
}: VideoFrameState): boolean {
  return readyState >= HAVE_CURRENT_DATA && videoWidth > 0 && videoHeight > 0;
}

/** Keeps the last decoded image visible while a segmented stream changes URL. */
export class RemotePlaybackHandoff {
  private readonly canvas: HTMLCanvasElement;
  private readonly retiredObjectUrls = new Set<string>();
  private readonly video: HTMLVideoElement;
  private transition = 0;

  constructor(video: HTMLVideoElement) {
    this.video = video;
    this.canvas = document.createElement("canvas");
    this.canvas.className = "remote-frame-hold";
    this.canvas.hidden = true;
    this.canvas.setAttribute("aria-hidden", "true");
    video.insertAdjacentElement("afterend", this.canvas);
  }

  captureFrame(): boolean {
    if (!hasRenderableVideoFrame(this.video)) return false;
    const context = this.canvas.getContext("2d", { alpha: false });
    if (!context) return false;
    if (this.canvas.width !== this.video.videoWidth) {
      this.canvas.width = this.video.videoWidth;
    }
    if (this.canvas.height !== this.video.videoHeight) {
      this.canvas.height = this.video.videoHeight;
    }
    try {
      context.drawImage(this.video, 0, 0);
    } catch {
      return false;
    }
    // WebKitGTK can suspend decoding a visibility-hidden video. Keep the
    // decoder/compositor path alive without exposing its transition surface.
    this.video.style.opacity = "0.001";
    this.canvas.hidden = false;
    this.transition += 1;
    return true;
  }

  retireObjectUrl(url: string): void {
    if (!url) return;
    this.retiredObjectUrls.add(url);
    if (this.retiredObjectUrls.size > MAX_RETIRED_OBJECT_URLS) {
      const oldest = this.retiredObjectUrls.values().next().value;
      if (oldest) {
        this.retiredObjectUrls.delete(oldest);
        URL.revokeObjectURL(oldest);
      }
    }
  }

  revealVideo(): void {
    this.video.style.removeProperty("opacity");
    if (this.canvas.hidden) {
      this.releaseRetiredObjectUrls();
      return;
    }
    const transition = this.transition;
    const finish = () => {
      if (transition !== this.transition) return;
      this.canvas.hidden = true;
      this.releaseRetiredObjectUrls();
    };
    if (typeof this.video.requestVideoFrameCallback === "function") {
      this.video.requestVideoFrameCallback(finish);
    } else {
      window.requestAnimationFrame(finish);
    }
  }

  releaseRetiredObjectUrls(): void {
    for (const url of this.retiredObjectUrls) URL.revokeObjectURL(url);
    this.retiredObjectUrls.clear();
  }

  reset(): void {
    this.transition += 1;
    this.video.style.removeProperty("opacity");
    this.canvas.hidden = true;
    this.releaseRetiredObjectUrls();
    this.canvas.width = 1;
    this.canvas.height = 1;
  }

  destroy(): void {
    this.reset();
    this.canvas.remove();
  }
}
