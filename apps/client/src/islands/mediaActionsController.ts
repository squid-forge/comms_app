import { type MediaView } from "../lib/types";
import { MediaPipeline } from "./media";
import { mediaErrorMessage } from "../lib/mediaErrorMessage";
import { pathStatusLabel } from "../lib/streamPath";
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
      getPathRanking: () => this.host.infrastructureMetrics.view.pathRanking,
      onMetric: (metric) => {
        this.host.infrastructureMetrics.recordMedia(metric);
        if (metric.kind === "path" || metric.kind === "path-active")
          this.syncPathBadge();
      },
      elements: {
        remoteVideo: this.host.remoteVideo,
        localPreview: this.host.localVideo,
        remoteFrame: this.host.remoteFrame,
        remoteProgressiveFrame: this.host.remoteProgressiveFrame,
      },
      onState: (patch: Partial<MediaView>) => {
        const seen = new Set(
          (this.host.mediaState.incoming ?? []).map((entry) => entry.sessionId),
        );
        this.host.mediaState = { ...this.host.mediaState, ...patch };
        if (patch.incoming) {
          // Every ringing request names its caller so several users can call
          // at once without their rings blending together.
          const incoming = patch.incoming.map((entry) => ({
            ...entry,
            callerName:
              entry.callerName ||
              this.host.contacts.find(
                (contact) => contact.pairingId === entry.pairingId,
              )?.nickname ||
              "",
          }));
          this.host.mediaState = { ...this.host.mediaState, incoming };
          for (const entry of incoming) {
            if (seen.has(entry.sessionId)) continue;
            const caller = entry.callerName || "a contact";
            this.host.liveAnnouncement = `Presentation request from ${caller}.`;
            this.host.tell(`Presentation request from ${caller}.`, "info");
          }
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

  /** Mirror the active path's label into the media state for stage badges. */
  private syncPathBadge(): void {
    const view = this.host.infrastructureMetrics.view;
    const active = view.pathRanking.find(
      (entry) => entry.kind === view.activePath,
    );
    this.host.mediaState = {
      ...this.host.mediaState,
      pathLabel: active ? pathStatusLabel(active) : "",
      pathQuality: active ? active.quality : "unknown",
    };
  }
}
