import { api } from "../lib/api.js";
import { mediaErrorMessage as errorMessage } from "../lib/mediaFlow.js";
import { parseMediaControl } from "../lib/mediaProtocol.js";
import {
  emptyRemoteShareView,
  remoteShareView,
  type QualityProfile,
} from "../lib/mediaProfiles.js";
import type { MediaTransportMetric } from "../lib/infrastructureMetrics.js";
import {
  hasRenderableVideoFrame,
  RemotePlaybackHandoff,
} from "../lib/remotePlaybackHandoff.js";
import { isRecord } from "../lib/validation.js";
import type {
  MediaStateSnapshot,
  MediaView,
  PlatformInfo,
  ProtocolConfig,
  ShareOptions,
} from "../lib/types.js";
import {
  clearMediaCallSession,
  loadMediaCallSession,
  persistMediaCallSession,
  type PersistedCallState,
} from "./mediaCallSession.js";
import { MediaPacketAssembler } from "./mediaPacketAssembler.js";
import { AttentionFrameTransport } from "./attentionFrameTransport.js";
import { ProgressiveFrameRenderer } from "./progressiveFrameRenderer.js";
import { NativeFrameTransport } from "./nativeFrameTransport.js";

const VERSION = 1;

export interface MediaBlobQueueItem {
  blob: Blob;
  mimeType: string;
  mediaEpoch: number;
  sequence: number;
  capturedAtMs: number;
  standalone: boolean;
  /** Milliseconds since the previous frame of this epoch, for frame streams. */
  frameDeltaMs?: number;
}

export interface MediaElements {
  localPreview: HTMLVideoElement;
  localFrame: HTMLImageElement;
  remoteVideo: HTMLVideoElement;
  remoteFrame: HTMLImageElement;
  remoteProgressiveFrame: HTMLCanvasElement;
}

export interface MediaPipelineOptions {
  elements: MediaElements;
  getPeerReady: () => boolean;
  getPlatform: () => PlatformInfo | null | undefined;
  getProtocol: () => ProtocolConfig | null | undefined;
  onState: (patch: Partial<MediaView>) => void;
  onMetric?: (metric: MediaTransportMetric) => void;
  getCompressionPressure?: () => number;
}

export interface ActiveShare extends Omit<ShareOptions, "quality"> {
  profile: QualityProfile;
}

export interface RemoteSlice {
  bytes: Uint8Array;
  mimeType: string;
  standalone: boolean;
}

export interface StandaloneSegment {
  bytes: Uint8Array;
  mimeType: string;
}

type RemoteEventName = keyof HTMLMediaElementEventMap;

export abstract class MediaSessionPipeline {
  protected readonly attentionFrames: AttentionFrameTransport;
  protected readonly elements: MediaElements;
  protected readonly getPeerReady: () => boolean;
  protected readonly getPlatform: () => PlatformInfo | null | undefined;
  protected readonly getProtocol: () => ProtocolConfig | null | undefined;
  protected readonly getCompressionPressure: () => number;
  protected readonly onMetric: (metric: MediaTransportMetric) => void;
  protected readonly onState: (patch: Partial<MediaView>) => void;
  protected acceptedSessionId: string;
  protected activeShare: ActiveShare | null;
  protected appendQueue: Uint8Array[];
  protected appendingRemoteData: boolean;
  protected readonly canvas: HTMLCanvasElement;
  protected readonly canvasContext: CanvasRenderingContext2D;
  protected captureGeneration: number;
  protected compositionVideos: HTMLVideoElement[];
  protected drawTimer: number;
  protected emptyRecorderSlices: number;
  protected epoch: number;
  protected forceStandaloneSegments: boolean;
  protected latestRemoteSequence: number;
  protected mediaBlobQueue: MediaBlobQueueItem[];
  protected mediaResyncPending: boolean;
  protected mediaSendPromise: Promise<void> | null;
  protected mediaSource: MediaSource | null;
  protected mseDisabledForEpoch: boolean;
  protected nextRemoteSequence: number;
  protected readonly nativeFrames: NativeFrameTransport;
  protected outputStream: MediaStream | null;
  protected readonly progressiveFrames: ProgressiveFrameRenderer;
  protected readonly packetAssembler: MediaPacketAssembler;
  protected pendingIncomingSessionId: string;
  protected recorder: MediaRecorder | null;
  protected recorderRestartPromise: Promise<void> | null;
  protected recorderTimer: number;
  protected remoteEpoch: number;
  protected remotePublishing: boolean;
  protected remoteListeners: Array<[RemoteEventName, EventListener]>;
  protected remoteMimeType: string;
  protected remoteMode: string;
  protected remoteObjectUrl: string;
  protected readonly remotePlaybackHandoff: RemotePlaybackHandoff;
  protected remoteOpening: boolean;
  protected remotePlayBlocked: boolean;
  protected remotePlayableCleanup: (() => void) | null;
  protected remotePlayableLoadId: number;
  protected remoteSlices: Map<number, RemoteSlice>;
  protected remoteStandaloneActive: boolean;
  protected remoteStandaloneQueue: StandaloneSegment[];
  protected remoteStandaloneTimer: number;
  protected remoteVideoLoadId: number;
  protected screenStream: MediaStream | null;
  protected sequence: number;
  protected frameCaptureEpoch: number;
  protected lastFrameCaptureAtMs: number;
  protected sessionId: string;
  protected sourceBuffer: SourceBuffer | null;
  protected userStream: MediaStream | null;

  protected abstract completeStandaloneSegment(): void;
  protected abstract endLocalPublishing(lastError: string): Promise<void>;
  protected abstract followLiveEdge(options?: { force?: boolean }): void;
  protected abstract handlePacket(value: unknown): void;
  protected abstract handleRemoteInterruption(): void;
  protected abstract handleRemotePlaybackError(): void;
  protected abstract hasLocalPublishing(): boolean;
  protected abstract markRemoteReady(): void;
  protected abstract playRemoteVideo(options?: {
    userInitiated?: boolean;
  }): void;
  protected abstract requestMediaResync(): void;
  protected abstract resetRemoteForSession(): void;
  protected abstract resetRemoteSource(
    preserveProgressiveFrame?: boolean,
  ): void;
  protected abstract restartRecorderForPeer(): Promise<void>;
  protected abstract stopCapture(): void;

  constructor({
    getCompressionPressure,
    getPlatform,
    getProtocol,
    getPeerReady,
    onMetric,
    onState,
    elements,
  }: MediaPipelineOptions) {
    this.getCompressionPressure = getCompressionPressure ?? (() => 0);
    this.getPlatform = getPlatform;
    this.getProtocol = getProtocol;
    this.getPeerReady = getPeerReady;
    this.onMetric = onMetric ?? (() => {});
    this.onState = onState;
    this.elements = elements;
    const restored = loadMediaCallSession();
    this.sessionId = restored?.sessionId || "";
    this.acceptedSessionId = restored?.acceptedSessionId || "";
    this.pendingIncomingSessionId = restored?.pendingIncomingSessionId || "";
    this.epoch = restored?.epoch || 0;
    this.sequence = 0;
    this.frameCaptureEpoch = 0;
    this.lastFrameCaptureAtMs = 0;
    this.recorder = null;
    this.recorderTimer = 0;
    this.recorderRestartPromise = null;
    this.forceStandaloneSegments = false;
    this.activeShare = null;
    this.mediaResyncPending = false;
    this.canvas = document.createElement("canvas");
    const canvasContext = this.canvas.getContext("2d", { alpha: false });
    if (!canvasContext) {
      throw new Error("2D canvas rendering is unavailable in this runtime");
    }
    this.canvasContext = canvasContext;
    this.captureGeneration = 0;
    this.compositionVideos = [];
    this.screenStream = null;
    this.userStream = null;
    this.outputStream = null;
    this.attentionFrames = new AttentionFrameTransport({
      getCompressionPressure: () => this.getCompressionPressure(),
      onEncoded: (metric) => this.onMetric({ kind: "encoded", ...metric }),
      onError: (message) => void this.endLocalPublishing(message),
    });
    this.progressiveFrames = new ProgressiveFrameRenderer(
      elements.remoteProgressiveFrame,
      {
        onError: (lastError) => this.setState({ lastError }),
        onReady: () => this.setState({ remoteReady: true, lastError: "" }),
        onResync: () => this.requestMediaResync(),
      },
    );
    this.nativeFrames = new NativeFrameTransport(
      { local: elements.localFrame, remote: elements.remoteFrame },
      {
        onLocalError: (message) => void this.endLocalPublishing(message),
        onRemoteError: (lastError) => this.setState({ lastError }),
        onRemoteReady: () =>
          this.setState({ remoteReady: true, lastError: "" }),
      },
    );
    this.drawTimer = 0;
    this.emptyRecorderSlices = 0;
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.appendQueue = [];
    this.remoteObjectUrl = "";
    this.remotePlaybackHandoff = new RemotePlaybackHandoff(
      elements.remoteVideo,
    );
    this.remoteMimeType = "";
    this.remoteMode = "";
    this.remoteEpoch = 0;
    this.remotePublishing = false;
    this.remoteOpening = false;
    this.remotePlayBlocked = false;
    this.remotePlayableCleanup = null;
    this.remotePlayableLoadId = -1;
    this.mseDisabledForEpoch = false;
    this.appendingRemoteData = false;
    this.remoteVideoLoadId = 0;
    this.remoteStandaloneQueue = [];
    this.remoteStandaloneActive = false;
    this.remoteStandaloneTimer = 0;
    this.remoteSlices = new Map();
    this.nextRemoteSequence = 0;
    this.latestRemoteSequence = -1;
    this.packetAssembler = new MediaPacketAssembler();
    this.remoteListeners = [];
    this.mediaBlobQueue = [];
    this.mediaSendPromise = null;
    this.listenRemote("playing", () => {
      if (hasRenderableVideoFrame(this.elements.remoteVideo)) {
        this.markRemoteReady();
      }
      if (this.remotePlayBlocked) {
        this.remotePlayBlocked = false;
        this.setState({ lastError: "" });
      }
      this.followLiveEdge({ force: true });
    });
    this.listenRemote("timeupdate", () => this.followLiveEdge());
    this.listenRemote("click", () =>
      this.playRemoteVideo({ userInitiated: true }),
    );
    this.listenRemote("waiting", () => this.handleRemoteInterruption());
    this.listenRemote("stalled", () => this.handleRemoteInterruption());
    this.listenRemote("ended", () => this.completeStandaloneSegment());
    this.listenRemote("error", () => this.handleRemotePlaybackError());
    this.listenRemote("pause", () => {
      if (this.remoteMode) this.followLiveEdge({ force: true });
    });
    if (restored?.callState) {
      queueMicrotask(() =>
        this.setState({
          callState: "reconnecting",
          incoming: null,
          lastError: "",
        }),
      );
    }
  }

  async invite() {
    this.ensurePeer();
    await this.ensureMediaSession();
    this.remotePublishing = false;
    await this.sendControl("invite");
    this.acceptedSessionId = "";
    this.persistCallSession("inviting");
    this.setState({ callState: "inviting" });
  }

  async accept(sessionId?: string) {
    const acceptedSessionId = sessionId || this.sessionId;
    this.sessionId = acceptedSessionId;
    this.acceptedSessionId = acceptedSessionId;
    this.pendingIncomingSessionId = "";
    this.resetRemoteForSession();
    this.persistCallSession("connected");
    await this.ensureMediaSession();
    try {
      await this.sendControl("accept", null, acceptedSessionId);
    } catch (error) {
      this.acceptedSessionId = "";
      this.pendingIncomingSessionId = acceptedSessionId;
      this.persistCallSession("incoming");
      throw error;
    }
    this.setState({ callState: "connected", incoming: null, lastError: "" });
  }

  async decline(sessionId?: string) {
    const declinedSessionId = sessionId || this.sessionId;
    if (declinedSessionId)
      await this.sendControl("decline", null, declinedSessionId);
    this.sessionId = "";
    this.acceptedSessionId = "";
    this.pendingIncomingSessionId = "";
    this.remotePublishing = false;
    this.clearCallSession();
    this.setState({
      callState: "idle",
      incoming: null,
      ...emptyRemoteShareView(),
      lastError: "",
    });
  }

  async hangup() {
    const endedSessionId = this.sessionId;
    this.remotePublishing = false;
    this.stopCapture();
    this.packetAssembler.clear();
    this.resetRemoteSource();
    this.setState({
      screenEnabled: false,
      cameraEnabled: false,
      micEnabled: false,
      systemAudioEnabled: false,
      localStream: null,
      nativeScreenActive: false,
      ...emptyRemoteShareView(),
      lastError: "",
    });
    if (endedSessionId) await this.sendControl("hangup", null, endedSessionId);
    this.sessionId = "";
    this.acceptedSessionId = "";
    this.pendingIncomingSessionId = "";
    this.clearCallSession();
    this.setState({
      callState: "idle",
      incoming: null,
      screenEnabled: false,
      cameraEnabled: false,
      micEnabled: false,
      systemAudioEnabled: false,
      localStream: null,
      nativeScreenActive: false,
      ...emptyRemoteShareView(),
      lastError: "",
    });
  }

  destroy() {
    this.stopCapture();
    this.packetAssembler.clear();
    this.resetRemoteSource();
    for (const [event, listener] of this.remoteListeners) {
      this.elements.remoteVideo.removeEventListener(event, listener);
    }
    this.remoteListeners = [];
    this.remotePlaybackHandoff.destroy();
    this.nativeFrames.destroy();
  }

  async reconcileServerState(snapshot: Partial<MediaStateSnapshot>) {
    const active = snapshot?.active === true;
    const serverSessionId =
      typeof snapshot?.sessionId === "string" &&
      snapshot.sessionId.length > 0 &&
      snapshot.sessionId.length <= 160
        ? snapshot.sessionId
        : "";
    if (!active || !serverSessionId || !this.getPeerReady()) {
      if (this.sessionId || this.hasLocalPublishing() || this.remoteMode) {
        this.stopCapture();
        this.packetAssembler.clear();
        this.resetRemoteSource();
      }
      this.sessionId = "";
      this.acceptedSessionId = "";
      this.pendingIncomingSessionId = "";
      this.remotePublishing = false;
      this.clearCallSession();
      this.setState({
        callState: "idle",
        incoming: null,
        screenEnabled: false,
        cameraEnabled: false,
        micEnabled: false,
        systemAudioEnabled: false,
        localStream: null,
        nativeScreenActive: false,
        remoteReady: false,
        ...emptyRemoteShareView(),
        lastError: "",
      });
      return;
    }

    if (this.sessionId && this.sessionId !== serverSessionId) {
      this.stopCapture();
      this.packetAssembler.clear();
      this.resetRemoteForSession();
    }
    this.sessionId = serverSessionId;
    this.epoch = Math.max(
      this.epoch,
      nonNegativeInteger(snapshot.localMediaEpoch),
    );
    this.remoteEpoch = Math.max(
      this.remoteEpoch,
      nonNegativeInteger(snapshot.remoteMediaEpoch),
    );
    const accepted = snapshot.accepted === true;
    this.remotePublishing = accepted && snapshot.remotePublishing === true;
    this.acceptedSessionId = accepted ? serverSessionId : "";
    this.pendingIncomingSessionId =
      snapshot.callState === "incoming" ? serverSessionId : "";

    const incoming = this.pendingIncomingSessionId
      ? {
          version: VERSION,
          sessionId: serverSessionId,
          stream: "control",
          event: "invite",
        }
      : null;
    let callState: "connected" | "incoming" | "inviting" | "streaming" = this
      .pendingIncomingSessionId
      ? "incoming"
      : accepted
        ? snapshot.localPublishing || snapshot.remotePublishing
          ? "streaming"
          : "connected"
        : "inviting";
    this.persistCallSession(
      callState === "streaming" ? "connected" : callState,
    );
    this.setState({ callState, incoming, lastError: "" });

    if (accepted && snapshot.remotePublishing === true && !this.remoteMode) {
      this.requestMediaResync();
    }

    if (
      accepted &&
      snapshot.localPublishing === true &&
      snapshot.owner === true &&
      !this.hasLocalPublishing()
    ) {
      try {
        await this.sendControl("stop", null, serverSessionId);
        callState =
          snapshot.remotePublishing === true ? "streaming" : "connected";
        this.persistCallSession("connected");
        this.setState({
          callState,
          screenEnabled: false,
          cameraEnabled: false,
          micEnabled: false,
          systemAudioEnabled: false,
          localStream: null,
          nativeScreenActive: false,
        });
      } catch (error) {
        this.setState({
          lastError:
            error instanceof Error
              ? `could not clear the previous local stream: ${error.message}`
              : "could not clear the previous local stream",
        });
      }
    }
  }

  protected listenRemote(event: RemoteEventName, listener: EventListener) {
    this.elements.remoteVideo.addEventListener(event, listener);
    this.remoteListeners.push([event, listener]);
  }

  handlePayload(payload: unknown) {
    if (!isRecord(payload)) return;
    if (payload.kind === "iroh_media_control") {
      this.handleControl(payload.control);
    }
    if (payload.kind === "iroh_media_packet") {
      this.handlePacket(payload.packet);
    }
    if (
      payload.kind === "iroh_media_packet_batch" &&
      Array.isArray(payload.packets)
    ) {
      for (const packet of payload.packets) {
        this.handlePacket(packet);
      }
    }
  }

  protected handleControl(value: unknown) {
    const control = parseMediaControl(value);
    if (!control) return;
    if (control.event === "caption") {
      // Retain wire compatibility with older peers without exposing the removed
      // manual-caption feature in the current app.
      return;
    } else if (control.event === "invite") {
      if (this.acceptedSessionId) return;
      this.remotePublishing = false;
      this.sessionId = control.sessionId;
      this.pendingIncomingSessionId = control.sessionId;
      this.persistCallSession("incoming");
      this.setState({
        callState: "incoming",
        incoming: {
          event: control.event,
          sessionId: control.sessionId,
          stream: "control",
          version: VERSION,
        },
      });
    } else if (control.event === "accept") {
      if (control.sessionId !== this.sessionId || this.pendingIncomingSessionId)
        return;
      this.sessionId = control.sessionId;
      this.acceptedSessionId = control.sessionId;
      this.resetRemoteForSession();
      this.persistCallSession("connected");
      this.setState({ callState: "connected", incoming: null });
    } else if (control.event === "start") {
      if (control.sessionId !== this.acceptedSessionId) return;
      this.sessionId = control.sessionId;
      this.remotePublishing = true;
      const nextEpoch = Number(control.state?.mediaEpoch ?? 0);
      let preserveFrame = false;
      let reset = false;
      if (nextEpoch > this.remoteEpoch) {
        preserveFrame = this.remoteMode === "progressive-frame";
        this.remoteEpoch = nextEpoch;
        this.packetAssembler.clear();
        this.remoteSlices.clear();
        this.nextRemoteSequence = 0;
        this.resetRemoteSource(preserveFrame);
        reset = true;
      }
      this.persistCallSession("connected");
      this.setState({
        callState: "streaming",
        incoming: null,
        ...remoteShareView(control.state),
        lastError: "",
        ...(reset && !preserveFrame ? { remoteReady: false } : {}),
      });
    } else if (control.event === "stop") {
      if (control.sessionId !== this.acceptedSessionId) return;
      this.remotePublishing = false;
      this.remoteEpoch += 1;
      this.packetAssembler.clear();
      this.remoteSlices.clear();
      this.nextRemoteSequence = 0;
      this.resetRemoteSource();
      this.persistCallSession("connected");
      this.setState({
        callState: this.hasLocalPublishing() ? "streaming" : "connected",
        remoteReady: false,
        ...emptyRemoteShareView(),
        lastError: "",
      });
    } else if (
      control.event === "state" &&
      control.error === "standalone_required"
    ) {
      if (control.sessionId !== this.acceptedSessionId || !this.activeShare)
        return;
      this.forceStandaloneSegments = true;
      void this.restartRecorderForPeer().catch((error: unknown) => {
        this.setState({
          lastError: errorMessage(error, "media recorder could not restart"),
        });
      });
    } else if (
      control.event === "state" &&
      control.error === "resync_required"
    ) {
      if (control.sessionId !== this.acceptedSessionId || !this.activeShare)
        return;
      void this.restartRecorderForPeer().catch((error: unknown) => {
        this.setState({
          lastError: errorMessage(error, "media recorder could not restart"),
        });
      });
    } else if (["decline", "hangup"].includes(control.event)) {
      if (
        control.sessionId !== this.sessionId &&
        control.sessionId !== this.pendingIncomingSessionId
      )
        return;
      this.remoteEpoch += 1;
      this.remotePublishing = false;
      this.stopCapture();
      this.packetAssembler.clear();
      this.remoteSlices.clear();
      this.nextRemoteSequence = 0;
      this.resetRemoteSource();
      this.setState({
        callState: "idle",
        incoming: null,
        screenEnabled: false,
        cameraEnabled: false,
        micEnabled: false,
        systemAudioEnabled: false,
        localStream: null,
        nativeScreenActive: false,
        ...emptyRemoteShareView(),
        lastError: "",
      });
      this.sessionId = "";
      this.acceptedSessionId = "";
      this.pendingIncomingSessionId = "";
      this.clearCallSession();
    }
  }

  protected async sendControl(
    event: string,
    state: Record<string, unknown> | null = null,
    sessionId = this.sessionId,
    error: string | null = null,
  ) {
    await api.mediaControl({
      version: VERSION,
      sessionId,
      stream: "control",
      event,
      state,
      error,
    });
  }

  ensurePeer() {
    if (!this.getPeerReady()) {
      throw new Error("save a trusted peer before starting a presentation");
    }
  }

  async ensureMediaSession() {
    if (this.sessionId) {
      return;
    }
    const session = await api.mediaSession();
    this.sessionId = session.sessionId;
    this.persistCallSession("inviting");
  }

  protected persistCallSession(callState: PersistedCallState) {
    persistMediaCallSession({
      sessionId: this.sessionId,
      acceptedSessionId: this.acceptedSessionId,
      pendingIncomingSessionId: this.pendingIncomingSessionId,
      epoch: this.epoch,
      callState,
    });
  }

  clearCallSession() {
    clearMediaCallSession();
  }

  protected setState(patch: Partial<MediaView>) {
    this.onState(patch);
  }
}

function nonNegativeInteger(value: unknown): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}
