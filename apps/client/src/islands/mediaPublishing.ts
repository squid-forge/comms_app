import type { QualityProfile } from "../lib/mediaProfiles.js";
import { shouldShiftPath } from "../lib/streamPath.js";
import type { FramePublishMeta } from "./attentionFrameTransport.js";
import { MediaCallActionsPipeline } from "./mediaCallActions.js";
import type { ActiveShare } from "./mediaSession.js";
import { WebRtcPublisher } from "./webrtcStream.js";

export abstract class MediaPublishingPipeline extends MediaCallActionsPipeline {
  protected abstract mediaState(share: ActiveShare): Record<string, unknown>;
  protected abstract startRecorder(
    profile: QualityProfile,
    mimeType?: string,
  ): void;
  protected abstract queueBlob(
    blob: Blob,
    mimeType: string,
    mediaEpoch: number,
    standalone: boolean,
  ): Promise<void>;

  protected activeProtocol: "app" | "webrtc" = "app";
  /** Last WebRTC route sample: true = direct candidate pair, false = relay. */
  protected webrtcDirect: boolean | null = null;
  /** Cooldown bookkeeping for automatic transport shifts. */
  protected lastTransportShiftAt = 0;

  /** The transport the share currently rides, for the peer's media state. */
  protected streamConnection():
    "direct" | "relay" | "disconnected" | "unknown" {
    if (this.activeProtocol === "webrtc") {
      if (this.webrtcDirect === false) return "relay";
      return this.webrtcDirect === true ? "direct" : "unknown";
    }
    return this.acceptedSessionId ? "relay" : "disconnected";
  }

  /** Announce which transport the share rides so metrics can rank paths. */
  protected reportActivePath(path: "webrtc" | "app" | ""): void {
    this.onMetric({ kind: "path-active", path });
  }

  /**
   * Shift the share off a failing or persistently weak WebRTC path. The
   * ranking lives in the metrics controller; this gate adds the cooldown
   * bookkeeping and executes the transport change through the existing
   * app-stream fallback so the receiver keeps rendering without a gap.
   */
  protected evaluateTransportShift(
    observation: { failed?: boolean },
    fallbackArgs: {
      attentionScreen: boolean;
      profile: QualityProfile;
      recorderMimeType: string;
      captureGeneration: number;
    },
  ): void {
    // Terminal failures reach `fallBackToAppStream` through the fallback
    // policy; this gate covers slow degradation that never fails outright.
    if (observation.failed) return;
    const ranked = this.getPathRanking();
    const decision = shouldShiftPath({
      current: "webrtc",
      ranked,
      lastShiftAt: this.lastTransportShiftAt,
      now: Date.now(),
    });
    if (!decision.shift) return;
    this.lastTransportShiftAt = Date.now();
    void this.fallBackToAppStream(fallbackArgs);
  }

  /**
   * Optional WebRTC publishing: the shared stream travels directly between
   * peers while negotiation rides the control channel. Any failure falls back
   * to the app stream so sharing never stalls on the protocol choice.
   */
  protected beginWebRtcPublishing({
    attentionScreen,
    profile,
    recorderMimeType,
    captureGeneration,
  }: {
    attentionScreen: boolean;
    profile: QualityProfile;
    recorderMimeType: string;
    captureGeneration: number;
  }) {
    const stream = this.outputStream;
    if (!stream) return;
    this.activeProtocol = "webrtc";
    this.webrtcDirect = null;
    this.reportActivePath("webrtc");
    this.onMetric({
      kind: "path",
      observation: {
        kind: "webrtc",
        latencyMs: 0,
        failed: false,
        observedAt: Date.now(),
      },
    });
    const publisher = new WebRtcPublisher({
      stream,
      send: (signal) => this.sendWebRtcSignal(signal, "publisher"),
      onConnected: () => {
        if (captureGeneration === this.captureGeneration)
          this.setState({ lastError: "" });
      },
      onFailed: () => {
        this.onMetric({
          kind: "path",
          observation: {
            kind: "webrtc",
            latencyMs: 0,
            failed: true,
            observedAt: Date.now(),
          },
        });
        void this.fallBackToAppStream({
          attentionScreen,
          profile,
          recorderMimeType,
          captureGeneration,
        });
      },
      onStats: (observation) => {
        if (captureGeneration !== this.captureGeneration) return;
        this.webrtcDirect = observation.direct ?? null;
        this.onMetric({ kind: "path", observation });
        this.evaluateTransportShift(observation, {
          attentionScreen,
          profile,
          recorderMimeType,
          captureGeneration,
        });
      },
    });
    this.webrtcPublisher = publisher;
    void publisher.start().catch(() => {
      publisher.fail();
    });
  }

  protected async fallBackToAppStream({
    attentionScreen,
    profile,
    recorderMimeType,
    captureGeneration,
  }: {
    attentionScreen: boolean;
    profile: QualityProfile;
    recorderMimeType: string;
    captureGeneration: number;
  }) {
    if (
      this.activeProtocol !== "webrtc" ||
      captureGeneration !== this.captureGeneration
    )
      return;
    this.closeWebRtcPublisher();
    this.activeProtocol = "app";
    this.setState({
      lastError: "WebRTC couldn’t connect — continuing on the app stream.",
    });
    await this.sendControl(
      "state",
      null,
      this.sessionId,
      "webrtc_closed",
    ).catch(() => {});
    if (
      captureGeneration !== this.captureGeneration ||
      !this.outputStream ||
      !this.activeShare
    )
      return;
    // A fresh epoch tells the receiver to reset its playback mode before the
    // app stream resumes.
    this.epoch += 1;
    await this.sendControl("start", this.mediaState(this.activeShare)).catch(
      () => {},
    );
    if (captureGeneration !== this.captureGeneration || !this.outputStream)
      return;
    if (attentionScreen) {
      this.attentionFrames.start(this.outputStream, profile);
      const appEpoch = this.epoch;
      this.beginAttentionPublishing((frame, meta) =>
        this.queueBlob(frame, "image/jpeg", appEpoch, meta.fullFrame),
      );
    } else {
      this.startRecorder(profile, recorderMimeType);
    }
  }

  /** Publish attention frames on the app stream and mark the path active. */
  protected beginAttentionPublishing(
    publish: (frame: Blob, meta: FramePublishMeta) => void | Promise<void>,
  ): void {
    this.reportActivePath("app");
    this.attentionFrames.beginPublishing(publish);
  }
}
