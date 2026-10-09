import { type MediaView } from "../lib/types";
import { MediaPipeline } from "./media";
import { mediaErrorMessage } from "../lib/mediaErrorMessage";
import type { AppRuntime } from "./appRuntime.svelte.js";

export class MediaActionsController {
  constructor(private readonly host: AppRuntime) {}
  startCall = async () => {
    if (this.host.callBusy) return;
    this.host.callBusy = true;
    try {
      await this.host.run(async () => {
        await this.ensureMedia()?.invite();
        this.host.tell("Presentation request sent.", "ok");
      });
    } finally {
      this.host.callBusy = false;
    }
  };
  ready = (
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    incomingFrame: HTMLImageElement,
    incomingProgressiveFrame: HTMLCanvasElement,
  ) => {
    this.host.remoteVideo = remote;
    this.host.localVideo = local;
    this.host.remoteFrame = incomingFrame;
    this.host.remoteProgressiveFrame = incomingProgressiveFrame;
    this.ensureMedia();
  };
  ensureMedia = () => {
    if (
      this.host.media ||
      !this.host.remoteVideo ||
      !this.host.localVideo ||
      !this.host.remoteFrame ||
      !this.host.remoteProgressiveFrame
    )
      return this.host.media;
    this.host.media = new MediaPipeline({
      getPlatform: () => this.host.platform,
      getProtocol: () => this.host.context?.protocol,
      getPeerReady: () => Boolean(this.host.context?.settings?.peer?.pairingId),
      getCompressionPressure: () =>
        this.host.infrastructureMetrics.compressionPressure,
      onMetric: (metric) => this.host.infrastructureMetrics.recordMedia(metric),
      elements: {
        remoteVideo: this.host.remoteVideo,
        localPreview: this.host.localVideo,
        remoteFrame: this.host.remoteFrame,
        remoteProgressiveFrame: this.host.remoteProgressiveFrame,
      },
      onState: (patch: Partial<MediaView>) => {
        const hadIncoming = Boolean(this.host.mediaState.incoming);
        this.host.mediaState = { ...this.host.mediaState, ...patch };
        if (!hadIncoming && patch.incoming) {
          this.host.liveAnnouncement =
            "Your contact has requested a presentation.";
          this.host.tell("Your contact has requested a presentation.", "info");
        }
        if (
          patch.lastError &&
          (patch.lastError !== this.host.lastMediaError ||
            Date.now() - this.host.lastMediaErrorAt > 10000)
        ) {
          this.host.lastMediaError = patch.lastError;
          this.host.lastMediaErrorAt = Date.now();
          this.host.tell(
            mediaErrorMessage(patch.lastError, this.host.platform?.os),
            "error",
            patch.lastError,
          );
        }
        if (patch.lastError === "") this.host.lastMediaError = "";
      },
    });
    if (this.host.pendingMediaSnapshot) {
      const snapshot = this.host.pendingMediaSnapshot;
      this.host.pendingMediaSnapshot = null;
      void this.host.media.reconcileServerState(snapshot).catch((error) => {
        this.host.logUi(
          "warning",
          "media",
          "Presentation-state reconciliation failed",
          error,
        );
      });
    }
    return this.host.media;
  };
}
