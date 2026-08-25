import { api } from "../lib/api.js";
import { base64UrlToBytes } from "../lib/base64.js";
import {
  closeMediaSource,
  keepNewestMediaItems,
  livePlaybackAdjustment,
  mediaErrorMessage as errorMessage,
  mediaQueueExceeded,
  takeOldestMediaItem,
} from "../lib/mediaFlow.js";
import {
  isSafeNonNegativeInteger,
  parseMediaControl,
  parseMediaPacket,
} from "../lib/mediaProtocol.js";
import {
  emptyRemoteShareView,
  mediaQualityProfile,
  remoteShareView,
  selectMediaRecorderMimeType,
  type QualityProfile,
} from "../lib/mediaProfiles.js";
import {
  hasRenderableVideoFrame,
  RemotePlaybackHandoff,
} from "../lib/remotePlaybackHandoff.js";
import { isRecord, positiveNumber } from "../lib/validation.js";
import type {
  MediaStateSnapshot,
  MediaView,
  PlatformInfo,
  ProtocolConfig,
  ShareOptions,
} from "../lib/types.js";
import { openScreenCapture, openUserCapture } from "../platform/index.js";
import { drawContain, drawCover, streamVideo } from "./mediaComposition.js";
import { presentationMediaState } from "./mediaControlState.js";
import { sendMediaBlob } from "./mediaPacketSender.js";
import { NativeFrameTransport } from "./nativeFrameTransport.js";

const VERSION = 1;
const FALLBACK_PACKET_BYTES = 48 * 1024;
const FALLBACK_PACKET_BATCH = 1;
const FALLBACK_RECORDER_SLICE_MS = 1000;
const FALLBACK_PARTIAL_PACKETS = 32;
const FALLBACK_REMOTE_QUEUE = 6;
const FALLBACK_PENDING_BLOBS = 2;
const FALLBACK_STANDALONE_QUEUE = 2;
const EMPTY_RECORDER_SLICE_LIMIT = 3;
const REMOTE_FRAME_TIMEOUT_MS = 4_000;
const MAX_ASSEMBLED_PACKET_BYTES = 8 * 1024 * 1024;
const CALL_SESSION_KEY = "secure-comms-call-session";
const MAX_RESTORED_CALL_AGE_MS = 8 * 60 * 60 * 1000;

interface MediaBlobQueueItem {
  blob: Blob;
  mimeType: string;
  mediaEpoch: number;
  sequence: number;
  capturedAtMs: number;
  standalone: boolean;
}

interface MediaElements {
  localPreview: HTMLVideoElement;
  localFrame: HTMLImageElement;
  remoteVideo: HTMLVideoElement;
  remoteFrame: HTMLImageElement;
}

interface MediaPipelineOptions {
  elements: MediaElements;
  getPeerReady: () => boolean;
  getPlatform: () => PlatformInfo | null | undefined;
  getProtocol: () => ProtocolConfig | null | undefined;
  onState: (patch: Partial<MediaView>) => void;
}

interface ActiveShare extends Omit<ShareOptions, "quality"> {
  profile: QualityProfile;
}

interface PartialMediaPacket {
  chunks: Array<string | undefined>;
  encodedBytes?: number;
  mimeType: string;
  received: number;
  sequence: number;
  standalone: boolean;
  timestampMs: number;
}

interface RemoteSlice {
  bytes: Uint8Array;
  mimeType: string;
  standalone: boolean;
}

interface StandaloneSegment {
  bytes: Uint8Array;
  mimeType: string;
}

interface DrawFrameInput {
  camera: boolean;
  cameraVideo: HTMLVideoElement;
  profile: QualityProfile;
  screen: boolean;
  screenVideo: HTMLVideoElement;
}

interface RestoredCallSession {
  acceptedSessionId: string;
  callState: string;
  epoch: number;
  pendingIncomingSessionId: string;
  sessionId: string;
}

type RemoteEventName = keyof HTMLMediaElementEventMap;
type PersistedCallState = "connected" | "idle" | "incoming" | "inviting";

export class MediaPipeline {
  private readonly elements: MediaElements;
  private readonly getPeerReady: () => boolean;
  private readonly getPlatform: () => PlatformInfo | null | undefined;
  private readonly getProtocol: () => ProtocolConfig | null | undefined;
  private readonly onState: (patch: Partial<MediaView>) => void;
  private acceptedSessionId: string;
  private activeShare: ActiveShare | null;
  private appendQueue: Uint8Array[];
  private appendingRemoteData: boolean;
  private readonly canvas: HTMLCanvasElement;
  private readonly canvasContext: CanvasRenderingContext2D;
  private captureGeneration: number;
  private compositionVideos: HTMLVideoElement[];
  private drawTimer: number;
  private emptyRecorderSlices: number;
  private epoch: number;
  private forceStandaloneSegments: boolean;
  private latestRemoteSequence: number;
  private mediaBlobQueue: MediaBlobQueueItem[];
  private mediaResyncPending: boolean;
  private mediaSendActive: boolean;
  private mediaSource: MediaSource | null;
  private mseDisabledForEpoch: boolean;
  private nextRemoteSequence: number;
  private readonly nativeFrames: NativeFrameTransport;
  private outputStream: MediaStream | null;
  private packetParts: Map<string, PartialMediaPacket>;
  private partialPacketBytes: number;
  private pendingIncomingSessionId: string;
  private recorder: MediaRecorder | null;
  private recorderRestartPromise: Promise<void> | null;
  private recorderTimer: number;
  private remoteEpoch: number;
  private remotePublishing: boolean;
  private remoteListeners: Array<[RemoteEventName, EventListener]>;
  private remoteMimeType: string;
  private remoteMode: string;
  private remoteObjectUrl: string;
  private readonly remotePlaybackHandoff: RemotePlaybackHandoff;
  private remoteOpening: boolean;
  private remotePlayBlocked: boolean;
  private remotePlayableCleanup: (() => void) | null;
  private remotePlayableLoadId: number;
  private remoteSlices: Map<number, RemoteSlice>;
  private remoteStandaloneActive: boolean;
  private remoteStandaloneQueue: StandaloneSegment[];
  private remoteStandaloneTimer: number;
  private remoteVideoLoadId: number;
  private screenStream: MediaStream | null;
  private sequence: number;
  private sessionId: string;
  private sourceBuffer: SourceBuffer | null;
  private userStream: MediaStream | null;

  constructor({
    getPlatform,
    getProtocol,
    getPeerReady,
    onState,
    elements,
  }: MediaPipelineOptions) {
    this.getPlatform = getPlatform;
    this.getProtocol = getProtocol;
    this.getPeerReady = getPeerReady;
    this.onState = onState;
    this.elements = elements;
    const restored = this.loadCallSession();
    this.sessionId = restored?.sessionId || "";
    this.acceptedSessionId = restored?.acceptedSessionId || "";
    this.pendingIncomingSessionId = restored?.pendingIncomingSessionId || "";
    this.epoch = restored?.epoch || 0;
    this.sequence = 0;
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
    this.packetParts = new Map();
    this.partialPacketBytes = 0;
    this.remoteListeners = [];
    this.mediaBlobQueue = [];
    this.mediaSendActive = false;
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
    this.clearPartialPackets();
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
    this.clearPartialPackets();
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
        this.clearPartialPackets();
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
      this.clearPartialPackets();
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

  private listenRemote(event: RemoteEventName, listener: EventListener) {
    this.elements.remoteVideo.addEventListener(event, listener);
    this.remoteListeners.push([event, listener]);
  }

  async startCapture({
    screen,
    camera,
    microphone,
    systemAudio = false,
    quality,
  }: ShareOptions) {
    this.ensurePeer();
    if (!this.acceptedSessionId || this.acceptedSessionId !== this.sessionId) {
      throw new Error("wait for the presentation to connect before streaming");
    }
    const capture = this.getPlatform()?.capture;
    const nativeScreen = Boolean(screen && capture?.nativeScreenFrames);
    if (screen && !capture?.screen) {
      throw new Error("screen capture is disabled on this platform");
    }
    if (camera && !capture?.camera) {
      throw new Error("camera capture is disabled on this platform");
    }
    if (microphone && !capture?.microphone) {
      throw new Error("microphone capture is disabled on this platform");
    }
    if (systemAudio && (!screen || !capture?.systemAudio)) {
      throw new Error("system audio capture is disabled on this platform");
    }
    if (nativeScreen && (camera || microphone || systemAudio)) {
      throw new Error(
        "native screen presentation currently supports screen video only; turn off camera, microphone, and system audio",
      );
    }
    const recorderMimeType = nativeScreen ? "" : selectMediaRecorderMimeType();
    if (!nativeScreen && !recorderMimeType) {
      throw new Error("VP8/Opus WebM recording is unavailable in this runtime");
    }

    this.stopCapture();
    const captureGeneration = this.captureGeneration;
    try {
      // Display capture is the least portable MediaRecorder/MSE combination.
      // Send independently decodable clips from the outset so the receiver is
      // not left on a black MSE surface while it negotiates a fallback.
      this.forceStandaloneSegments = screen || this.preferStandaloneSegments();
      this.epoch += 1;
      this.persistCallSession("connected");
      this.sequence = 0;
      const profile = mediaQualityProfile(
        this.getProtocol()?.media?.qualities,
        quality,
      );

      if (nativeScreen) {
        await this.nativeFrames.start(profile);
        this.activeShare = {
          screen: true,
          camera: false,
          microphone: false,
          systemAudio: false,
          profile,
        };
        await this.sendControl("start", this.mediaState(this.activeShare));
        if (
          this.captureGeneration !== captureGeneration ||
          !this.nativeFrames.active
        ) {
          await this.sendControl("stop").catch(() => {});
          return;
        }
        const nativeEpoch = this.epoch;
        this.nativeFrames.beginPublishing((frame) =>
          this.queueBlob(frame, "image/jpeg", nativeEpoch, true),
        );
        this.setState({
          callState: "streaming",
          screenEnabled: true,
          cameraEnabled: false,
          micEnabled: false,
          systemAudioEnabled: false,
          quality: profile.quality,
          localStream: null,
          nativeScreenActive: true,
          lastError: "",
        });
        return;
      }

      // WebKit requires getDisplayMedia to run in the original click's
      // transient-activation task. The accepted-session check above proves the
      // media session already exists, so no backend await may precede this.
      if (screen)
        this.screenStream = await openScreenCapture({ audio: systemAudio });
      if (camera || microphone)
        this.userStream = await openUserCapture({ camera, microphone });
      const capturedSystemAudio = Boolean(
        systemAudio && this.screenStream?.getAudioTracks().length,
      );
      const stopIfCurrent = () => {
        if (this.captureGeneration === captureGeneration)
          void this.stopStreaming();
      };
      this.screenStream
        ?.getVideoTracks()[0]
        ?.addEventListener("ended", stopIfCurrent, { once: true });
      this.userStream?.getVideoTracks()[0]?.addEventListener(
        "ended",
        screen
          ? () => {
              if (this.captureGeneration === captureGeneration) {
                if (this.activeShare) this.activeShare.camera = false;
                this.setState({ cameraEnabled: false });
              }
            }
          : stopIfCurrent,
        { once: true },
      );
      if (!screen && !camera)
        this.userStream
          ?.getAudioTracks()[0]
          ?.addEventListener("ended", stopIfCurrent, { once: true });

      this.outputStream = this.composeOutputStream({
        screen,
        camera,
        microphone,
        systemAudio: capturedSystemAudio,
        profile,
      });
      this.activeShare = {
        screen,
        camera,
        microphone,
        systemAudio: capturedSystemAudio,
        profile,
      };
      this.elements.localPreview.srcObject = this.outputStream;
      this.elements.localPreview.hidden = false;
      this.elements.localPreview.play().catch(() => {});
      await this.sendControl("start", this.mediaState(this.activeShare));
      if (this.captureGeneration !== captureGeneration || !this.outputStream) {
        await this.sendControl("stop").catch(() => {});
        return;
      }
      this.startRecorder(profile, recorderMimeType);
      this.setState({
        callState: "streaming",
        screenEnabled: screen,
        cameraEnabled: camera,
        micEnabled: microphone,
        systemAudioEnabled: capturedSystemAudio,
        quality: profile.quality,
        localStream: this.outputStream,
        nativeScreenActive: false,
        lastError: "",
      });
    } catch (error) {
      const captureEnded = this.captureGeneration !== captureGeneration;
      this.stopCapture();
      this.setState({
        localStream: null,
        screenEnabled: false,
        cameraEnabled: false,
        micEnabled: false,
        systemAudioEnabled: false,
        nativeScreenActive: false,
      });
      if (captureEnded) return;
      throw error;
    }
  }

  async updateQuality(quality: string) {
    const current = this.activeShare;
    if (this.nativeFrames.active) {
      throw new Error(
        "stop native screen presentation before changing quality",
      );
    }
    if (!current || !this.outputStream || !this.acceptedSessionId) {
      throw new Error("start the stream before changing its quality");
    }
    const profile = mediaQualityProfile(
      this.getProtocol()?.media?.qualities,
      quality,
    );
    if (profile.quality === current.profile.quality) return;
    const recorderMimeType = selectMediaRecorderMimeType();
    if (!recorderMimeType) {
      throw new Error("VP8/Opus WebM recording is unavailable in this runtime");
    }

    const share: ActiveShare = { ...current, profile };
    this.epoch += 1;
    const updateEpoch = this.epoch;
    this.sequence = 0;
    this.resetPublishingOutput(false);
    try {
      this.activeShare = share;
      this.outputStream = this.composeOutputStream(share);
      this.elements.localPreview.srcObject = this.outputStream;
      this.elements.localPreview.hidden = false;
      this.elements.localPreview.play().catch(() => {});
      await this.sendControl("start", this.mediaState(share));
      if (this.epoch !== updateEpoch || !this.outputStream) return;
      this.startRecorder(profile, recorderMimeType);
      this.persistCallSession("connected");
      this.setState({
        callState: "streaming",
        quality: profile.quality,
        localStream: this.outputStream,
        lastError: "",
      });
    } catch (error) {
      this.stopCapture();
      this.setState({
        callState: "connected",
        localStream: null,
        nativeScreenActive: false,
        screenEnabled: false,
        cameraEnabled: false,
        micEnabled: false,
        systemAudioEnabled: false,
      });
      throw error;
    }
  }

  stopCapture() {
    this.captureGeneration += 1;
    this.epoch += 1;
    this.resetPublishingOutput(true);
    void this.nativeFrames.stopLocal();
    this.screenStream = null;
    this.userStream = null;
    this.activeShare = null;
    this.elements.localPreview.srcObject = null;
    this.elements.localPreview.hidden = true;
    this.persistCallSession(
      this.acceptedSessionId
        ? "connected"
        : this.sessionId
          ? "inviting"
          : "idle",
    );
  }

  private resetPublishingOutput(stopSources: boolean) {
    this.mediaBlobQueue = [];
    this.emptyRecorderSlices = 0;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    window.clearTimeout(this.recorderTimer);
    this.recorderTimer = 0;
    window.clearInterval(this.drawTimer);
    this.drawTimer = 0;
    for (const video of this.compositionVideos) {
      video.pause();
      video.srcObject = null;
      video.remove();
    }
    this.compositionVideos = [];

    const sourceTracks = new Set([
      ...(this.screenStream?.getTracks() ?? []),
      ...(this.userStream?.getTracks() ?? []),
    ]);
    const tracksToStop = new Set<MediaStreamTrack>();
    for (const track of this.outputStream?.getTracks() ?? []) {
      if (stopSources || !sourceTracks.has(track)) tracksToStop.add(track);
    }
    if (stopSources) {
      for (const track of sourceTracks) tracksToStop.add(track);
    }
    for (const track of tracksToStop) track.stop();
    this.outputStream = null;
  }

  private hasLocalPublishing() {
    return Boolean(this.outputStream || this.nativeFrames.active);
  }

  async stopStreaming() {
    await this.endLocalPublishing("");
  }

  private async endLocalPublishing(lastError: string) {
    const shouldNotifyPeer = Boolean(this.sessionId && this.getPeerReady());
    this.stopCapture();
    if (shouldNotifyPeer) {
      await this.sendControl("stop").catch(() => {});
    }
    this.setState({
      callState: shouldNotifyPeer
        ? this.remotePublishing
          ? "streaming"
          : "connected"
        : "idle",
      screenEnabled: false,
      cameraEnabled: false,
      micEnabled: false,
      systemAudioEnabled: false,
      localStream: null,
      nativeScreenActive: false,
      lastError,
    });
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

  private handleControl(value: unknown) {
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
      let reset = false;
      if (nextEpoch > this.remoteEpoch) {
        this.remoteEpoch = nextEpoch;
        this.clearPartialPackets();
        this.remoteSlices.clear();
        this.nextRemoteSequence = 0;
        this.resetRemoteSource();
        reset = true;
      }
      this.persistCallSession("connected");
      this.setState({
        callState: "streaming",
        incoming: null,
        ...remoteShareView(control.state),
        lastError: "",
        ...(reset ? { remoteReady: false } : {}),
      });
    } else if (control.event === "stop") {
      if (control.sessionId !== this.acceptedSessionId) return;
      this.remotePublishing = false;
      this.remoteEpoch += 1;
      this.clearPartialPackets();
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
      this.clearPartialPackets();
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

  private handlePacket(value: unknown) {
    const packet = parseMediaPacket(value);
    if (!packet) return;
    if (
      !this.acceptedSessionId ||
      packet.sessionId !== this.acceptedSessionId
    ) {
      return;
    }
    const mediaEpoch = Number(packet.mediaEpoch ?? 0);
    if (mediaEpoch < this.remoteEpoch) {
      return;
    }
    if (mediaEpoch > this.remoteEpoch) {
      this.remoteEpoch = mediaEpoch;
      this.clearPartialPackets();
      this.resetRemoteSource();
    }
    const sequence = Number(packet.sequence);
    if (
      sequence < this.nextRemoteSequence ||
      (packet.standalone && sequence < this.latestRemoteSequence)
    ) {
      return;
    }
    if (packet.standalone && sequence > this.latestRemoteSequence) {
      this.latestRemoteSequence = sequence;
      this.dropPartialPacketsBefore(sequence);
      for (const queuedSequence of this.remoteSlices.keys()) {
        if (queuedSequence < sequence) this.remoteSlices.delete(queuedSequence);
      }
    }
    const packetKey = packet.packetId;
    let record = this.packetParts.get(packetKey);
    if (
      record &&
      (record.chunks.length !== packet.chunkCount ||
        record.mimeType !== packet.mimeType ||
        record.sequence !== sequence ||
        record.timestampMs !== packet.timestampMs ||
        record.standalone !== Boolean(packet.standalone))
    )
      return;
    if (!record) {
      this.evictPartialPackets();
      record = {
        chunks: new Array<string | undefined>(packet.chunkCount),
        received: 0,
        mimeType: packet.mimeType,
        sequence,
        timestampMs: packet.timestampMs,
        standalone: Boolean(packet.standalone),
      };
    }
    if (!record.chunks[packet.chunkIndex]) {
      while (
        this.partialPacketBytes + packet.dataBase64.length >
          MAX_ASSEMBLED_PACKET_BYTES &&
        this.packetParts.size
      ) {
        const oldest = this.packetParts.keys().next().value;
        if (oldest === packetKey) {
          this.partialPacketBytes = Math.max(
            0,
            this.partialPacketBytes - (record.encodedBytes || 0),
          );
          this.packetParts.delete(packetKey);
          return;
        }
        this.evictOldestPartialPacket();
      }
      if (
        this.partialPacketBytes + packet.dataBase64.length >
        MAX_ASSEMBLED_PACKET_BYTES
      )
        return;
      record.chunks[packet.chunkIndex] = packet.dataBase64;
      record.received += 1;
      record.encodedBytes =
        (record.encodedBytes || 0) + packet.dataBase64.length;
      this.partialPacketBytes += packet.dataBase64.length;
    }
    if (record.received < packet.chunkCount) {
      this.packetParts.set(packetKey, record);
      return;
    }
    this.packetParts.delete(packetKey);
    this.partialPacketBytes = Math.max(
      0,
      this.partialPacketBytes - (record.encodedBytes || 0),
    );
    if (
      !record.chunks.every((part): part is string => typeof part === "string")
    ) {
      return;
    }
    let parts: Uint8Array[];
    try {
      parts = record.chunks.map(base64UrlToBytes);
    } catch {
      return;
    }
    const total = parts.reduce((sum, bytes) => sum + bytes.length, 0);
    if (total > MAX_ASSEMBLED_PACKET_BYTES) return;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const bytes of parts) {
      merged.set(bytes, offset);
      offset += bytes.length;
    }
    this.receiveRemoteSlice(
      merged,
      record.mimeType,
      record.sequence,
      record.standalone,
    );
  }

  private composeOutputStream({
    screen,
    camera,
    microphone,
    systemAudio,
    profile,
  }: ActiveShare): MediaStream {
    // A single native video track must stay native. WebKitGTK can keep an
    // off-document video element at HAVE_NOTHING, which makes the canvas path
    // publish valid-but-black frames even though capture permission succeeded.
    // Canvas composition is only needed for the screen + camera overlay.
    if (!(screen && camera) || !this.canvas.captureStream) {
      const output = new MediaStream();
      const visualSource = screen
        ? this.screenStream
        : camera
          ? this.userStream
          : null;
      const videoTrack = visualSource?.getVideoTracks?.()[0];
      if (videoTrack) output.addTrack(videoTrack);
      for (const track of this.audioTracks({
        screen,
        microphone,
        systemAudio,
      })) {
        output.addTrack(track);
      }
      return output;
    }
    this.canvas.width = profile.width;
    this.canvas.height = profile.height;
    const stream = this.canvas.captureStream(profile.fps);
    for (const track of this.audioTracks({ screen, microphone, systemAudio })) {
      stream.addTrack(track);
    }
    const screenVideo = streamVideo(this.screenStream);
    const cameraVideo = streamVideo(this.userStream);
    this.compositionVideos.push(screenVideo, cameraVideo);
    const draw = () => {
      this.drawFrame({ screen, camera, screenVideo, cameraVideo, profile });
    };
    draw();
    this.drawTimer = window.setInterval(
      draw,
      Math.max(33, Math.round(1000 / profile.fps)),
    );
    return stream;
  }

  private audioTracks({
    screen,
    microphone,
    systemAudio,
  }: Pick<
    ShareOptions,
    "screen" | "microphone" | "systemAudio"
  >): MediaStreamTrack[] {
    const tracks: MediaStreamTrack[] = [];
    if (screen && systemAudio) {
      tracks.push(...(this.screenStream?.getAudioTracks() ?? []));
    }
    if (microphone) {
      tracks.push(...(this.userStream?.getAudioTracks() ?? []));
    }
    return tracks.slice(0, 2);
  }

  private drawFrame({
    screen,
    camera,
    screenVideo,
    cameraVideo,
    profile,
  }: DrawFrameInput) {
    const ctx = this.canvasContext;
    ctx.fillStyle = "#05080c";
    ctx.fillRect(0, 0, profile.width, profile.height);
    if (screen && screenVideo.readyState >= 2) {
      drawContain(ctx, screenVideo, 0, 0, profile.width, profile.height);
    }
    if (!screen && camera && cameraVideo.readyState >= 2) {
      drawContain(ctx, cameraVideo, 0, 0, profile.width, profile.height);
    }
    if (screen && camera && cameraVideo.readyState >= 2) {
      const overlayW = Math.round(profile.width * 0.24);
      const overlayH = Math.round((overlayW * 9) / 16);
      drawCover(
        ctx,
        cameraVideo,
        profile.width - overlayW - 18,
        profile.height - overlayH - 18,
        overlayW,
        overlayH,
      );
    }
  }

  private startRecorder(profile: QualityProfile, selectedMimeType = "") {
    if (!window.MediaRecorder) {
      throw new Error("media recording is unavailable in this runtime");
    }
    const mimeType = selectedMimeType || selectMediaRecorderMimeType();
    if (!mimeType) {
      throw new Error("VP8/Opus WebM recording is unavailable in this runtime");
    }
    const recorderEpoch = this.epoch;
    const options: MediaRecorderOptions = {
      mimeType,
      videoBitsPerSecond: profile.videoBitrate,
      audioBitsPerSecond: profile.audioBitrate,
    };
    const standalone = this.forceStandaloneSegments;
    if (!this.outputStream) {
      throw new Error("no local media stream is available to record");
    }
    const recorder = new MediaRecorder(this.outputStream, options);
    let producedData = false;
    this.recorder = recorder;
    recorder.addEventListener("dataavailable", (event) => {
      if (event.data.size > 0 && recorderEpoch === this.epoch) {
        producedData = true;
        this.emptyRecorderSlices = 0;
        this.queueBlob(event.data, mimeType, recorderEpoch, standalone);
      }
    });
    recorder.addEventListener("error", (event) => {
      if (
        this.recorder !== recorder ||
        recorderEpoch !== this.epoch ||
        !this.outputStream
      )
        return;
      const recorderError = (event as Event & { error?: unknown }).error;
      this.setState({
        lastError: errorMessage(recorderError, "media recorder stopped"),
      });
    });
    recorder.addEventListener(
      "stop",
      () => {
        if (
          this.recorder !== recorder ||
          recorderEpoch !== this.epoch ||
          !this.outputStream
        )
          return;
        this.recorder = null;
        const hasLiveTrack = this.outputStream
          .getTracks()
          .some((track) => track.readyState === "live");
        if (!hasLiveTrack) return;
        if (standalone) {
          if (!producedData) {
            this.emptyRecorderSlices += 1;
            if (this.emptyRecorderSlices >= EMPTY_RECORDER_SLICE_LIMIT) {
              void this.endLocalPublishing(
                "screen capture was authorized, but the embedded WebView produced no video frames",
              );
              return;
            }
          }
          try {
            this.startRecorder(profile);
          } catch (error) {
            this.setState({
              lastError:
                error instanceof Error
                  ? error.message
                  : "media recorder could not restart",
            });
          }
          return;
        }
        // An unexpected recorder stop is a stream discontinuity. Start a new epoch
        // rather than appending a second WebM initialization segment to this one.
        void this.restartRecorderForPeer().catch((error: unknown) => {
          this.setState({
            lastError:
              error instanceof Error
                ? error.message
                : "media recorder could not restart",
          });
        });
      },
      { once: true },
    );
    if (standalone) {
      recorder.start();
      window.clearTimeout(this.recorderTimer);
      this.recorderTimer = window.setTimeout(() => {
        if (this.recorder === recorder && recorder.state === "recording")
          recorder.stop();
      }, this.recorderSliceMs());
    } else {
      recorder.start(this.recorderSliceMs());
    }
  }

  private queueBlob(
    blob: Blob,
    mimeType: string,
    mediaEpoch: number,
    standalone = false,
  ) {
    const sequence = this.sequence;
    this.sequence += 1;
    const next = {
      blob,
      mimeType,
      mediaEpoch,
      sequence,
      capturedAtMs: Date.now(),
      standalone,
    };
    this.mediaBlobQueue.push(next);
    if (
      standalone &&
      mediaQueueExceeded(this.mediaBlobQueue.length, this.maxPendingBlobs())
    ) {
      keepNewestMediaItems(this.mediaBlobQueue, 1);
      void this.drainMediaSendQueue();
      return;
    }
    if (
      mediaQueueExceeded(this.mediaBlobQueue.length, this.maxPendingBlobs())
    ) {
      // Dropping one chunk from a continuous WebM stream makes all following
      // chunks undecodable. Reset the epoch so the receiver gets fresh init data.
      this.setState({
        lastError: "media route congested; restarting the live stream",
      });
      void this.restartRecorderForPeer().catch((error: unknown) => {
        this.setState({
          lastError:
            error instanceof Error
              ? error.message
              : "media stream could not restart",
        });
      });
      return;
    }
    void this.drainMediaSendQueue();
  }

  async drainMediaSendQueue() {
    if (this.mediaSendActive) {
      return;
    }
    this.mediaSendActive = true;
    try {
      while (this.mediaBlobQueue.length) {
        const next = takeOldestMediaItem<MediaBlobQueueItem>(
          this.mediaBlobQueue,
        );
        if (!next) break;
        if (next.mediaEpoch !== this.epoch) {
          continue;
        }
        try {
          await sendMediaBlob({
            ...next,
            sessionId: this.sessionId,
            durationMs: this.recorderSliceMs(),
            packetBytes: this.packetBytes(),
            packetBatch: this.packetBatchPackets(),
          });
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "media packet could not be sent";
          this.setState({
            lastError: message,
          });
          if (!next.standalone && next.mediaEpoch === this.epoch) {
            // A transient packet timeout invalidates a continuous WebM byte
            // stream, but it must not tear down the user's capture. Restart in
            // self-contained segment mode so a later packet can recover.
            this.forceStandaloneSegments = true;
            void this.restartRecorderForPeer().catch(
              (restartError: unknown) => {
                this.setState({
                  lastError: errorMessage(
                    restartError,
                    "media stream could not recover after congestion",
                  ),
                });
              },
            );
          }
          if (!next.standalone) break;
        }
      }
    } finally {
      this.mediaSendActive = false;
      if (this.mediaBlobQueue.length) {
        void this.drainMediaSendQueue();
      }
    }
  }

  private receiveRemoteSlice(
    bytes: Uint8Array,
    mimeType: string,
    sequence: number,
    standalone = false,
  ) {
    const nextSequence = Number.isFinite(sequence)
      ? sequence
      : this.nextRemoteSequence;
    if (mimeType.split(";", 1)[0]?.trim().toLowerCase() === "image/jpeg") {
      if (nextSequence < this.latestRemoteSequence) return;
      this.latestRemoteSequence = nextSequence;
      this.nextRemoteSequence = nextSequence + 1;
      this.remoteSlices.clear();
      if (this.remoteMode !== "native-frame") {
        this.resetRemotePlayback();
        this.setRemoteMode("native-frame");
      }
      this.nativeFrames.renderRemote(bytes, mimeType);
      return;
    }
    if (
      nextSequence < this.nextRemoteSequence ||
      (standalone && nextSequence < this.latestRemoteSequence)
    ) {
      return;
    }
    this.remoteSlices.set(nextSequence, { bytes, mimeType, standalone });
    while (this.remoteSlices.size > this.maxRemoteQueue()) {
      this.remoteSlices.delete(Math.min(...this.remoteSlices.keys()));
    }
    this.flushRemoteSlices();
  }

  flushRemoteSlices() {
    if (
      !this.remoteSlices.has(this.nextRemoteSequence) &&
      this.remoteSlices.size > 0
    ) {
      const newestSequence = Math.max(...this.remoteSlices.keys());
      const newest = this.remoteSlices.get(newestSequence);
      if (!newest?.standalone) {
        this.remoteSlices.clear();
        this.requestMediaResync();
        return;
      }
      for (const sequence of this.remoteSlices.keys()) {
        if (sequence < newestSequence) this.remoteSlices.delete(sequence);
      }
      this.nextRemoteSequence = newestSequence;
    }
    while (this.remoteSlices.has(this.nextRemoteSequence)) {
      const slice = this.remoteSlices.get(this.nextRemoteSequence);
      this.remoteSlices.delete(this.nextRemoteSequence);
      this.nextRemoteSequence += 1;
      if (!slice) continue;
      if (slice.standalone)
        this.renderStandaloneSegment(slice.bytes, slice.mimeType);
      else this.appendRemoteBytes(slice.bytes, slice.mimeType);
    }
  }

  private renderStandaloneSegment(bytes: Uint8Array, mimeType: string) {
    if (this.remoteMode !== "live-segment") {
      this.resetRemotePlayback();
      this.remoteMode = "live-segment";
    }
    this.remoteStandaloneQueue.push({ bytes, mimeType });
    keepNewestMediaItems(this.remoteStandaloneQueue, FALLBACK_STANDALONE_QUEUE);
    this.playNextStandaloneSegment();
  }

  playNextStandaloneSegment() {
    if (this.remoteMode !== "live-segment" || this.remoteStandaloneActive)
      return;
    const next = this.remoteStandaloneQueue.shift();
    if (!next) return;
    const video = this.elements.remoteVideo;
    const previousUrl = this.remoteObjectUrl;
    this.remotePlaybackHandoff.captureFrame();
    video.pause();
    this.remoteVideoLoadId += 1;
    this.remoteObjectUrl = URL.createObjectURL(
      new Blob([new Uint8Array(next.bytes).buffer], { type: next.mimeType }),
    );
    this.remoteStandaloneActive = true;
    video.src = this.remoteObjectUrl;
    this.prepareRemoteVideo({ attemptPlay: true, markReadyOnLoad: true });
    this.setRemoteMode("live-segment");
    this.remotePlaybackHandoff.retireObjectUrl(previousUrl);
    window.clearTimeout(this.remoteStandaloneTimer);
    const loadId = this.remoteVideoLoadId;
    this.remoteStandaloneTimer = window.setTimeout(
      () => {
        if (loadId === this.remoteVideoLoadId) this.completeStandaloneSegment();
      },
      Math.max(REMOTE_FRAME_TIMEOUT_MS, this.recorderSliceMs() * 3 + 1_000),
    );
  }

  completeStandaloneSegment() {
    if (this.remoteMode !== "live-segment") return;
    window.clearTimeout(this.remoteStandaloneTimer);
    this.remoteStandaloneTimer = 0;
    this.remoteStandaloneActive = false;
    this.playNextStandaloneSegment();
  }

  handleRemoteInterruption() {
    // Blob-backed compatibility segments normally emit waiting while their new
    // decoder is primed. Only ended/error may advance this independent clip.
    if (this.remoteMode === "live-segment") return;
    this.followLiveEdge({ force: true });
  }

  handleRemotePlaybackError() {
    this.remotePlaybackHandoff.releaseRetiredObjectUrls();
    if (this.remoteMode === "live-segment") {
      this.completeStandaloneSegment();
      return;
    }
    if (this.remoteMode.startsWith("mse")) this.requestStandaloneFallback();
  }

  private appendRemoteBytes(bytes: Uint8Array, mimeType: string) {
    const playableMimeType = mimeType || "video/webm";
    if (this.appendQueue.length >= this.maxRemoteQueue()) {
      this.requestStandaloneFallback();
      return;
    }
    if (this.mseDisabledForEpoch) {
      return;
    }
    if (!canUseMediaSource(playableMimeType)) {
      this.requestStandaloneFallback();
      return;
    }
    if (this.mediaSource && this.remoteOpening) {
      this.queueRemoteBytes(bytes);
      this.setRemoteMode("mse-opening");
      return;
    }
    if (this.mediaSource?.readyState === "closed") {
      // A later continuous recorder chunk has no WebM initialization segment and
      // cannot safely open a replacement MediaSource. Ask for a fresh epoch.
      this.requestStandaloneFallback();
      return;
    }
    if (this.mediaSource && this.mediaSource.readyState !== "open") {
      this.queueRemoteBytes(bytes);
      this.setRemoteMode(`mse-${this.mediaSource.readyState}`);
      return;
    }
    if (!this.mediaSource) {
      const mediaSource = new MediaSource();
      this.mediaSource = mediaSource;
      this.remoteOpening = true;
      this.remoteMimeType = playableMimeType;
      // Queue the initialization packet before exposing the opening MediaSource.
      // Later packets can still arrive during sourceopen and must stay behind it.
      this.queueRemoteBytes(bytes);
      this.remotePlaybackHandoff.captureFrame();
      this.remotePlaybackHandoff.retireObjectUrl(this.remoteObjectUrl);
      this.remoteObjectUrl = URL.createObjectURL(mediaSource);
      this.elements.remoteVideo.src = this.remoteObjectUrl;
      this.prepareRemoteVideo({ attemptPlay: true });
      mediaSource.addEventListener(
        "sourceopen",
        () => {
          if (this.mediaSource !== mediaSource) return;
          this.remoteOpening = false;
          try {
            this.sourceBuffer = mediaSource.addSourceBuffer(playableMimeType);
            // MediaRecorder emits one continuous WebM timeline. Preserve its encoded timestamps;
            // forcing "sequence" rewrites them and can make later clusters fail to append.
            this.sourceBuffer.mode = "segments";
            const sourceBuffer = this.sourceBuffer;
            sourceBuffer.addEventListener("updateend", () =>
              this.completeAppendAndFlush(sourceBuffer),
            );
            sourceBuffer.addEventListener("error", () =>
              this.handleSourceBufferError(sourceBuffer),
            );
            this.flushAppendQueue();
            this.setRemoteMode("mse");
          } catch {
            this.requestStandaloneFallback();
          }
        },
        { once: true },
      );
      this.setRemoteMode("mse-opening");
      return;
    }
    if (this.remoteMimeType && this.remoteMimeType !== playableMimeType) {
      this.resetRemoteSource();
      this.appendRemoteBytes(bytes, playableMimeType);
      return;
    }
    this.queueRemoteBytes(bytes);
    this.flushAppendQueue();
  }

  private queueRemoteBytes(bytes: Uint8Array) {
    this.appendQueue.push(bytes);
    // MediaRecorder chunks are sequential WebM data. Dropping an intermediate chunk
    // corrupts the SourceBuffer timeline and makes playback appear to pause permanently.
  }

  flushAppendQueue() {
    if (
      !this.sourceBuffer ||
      this.sourceBuffer.updating ||
      this.appendQueue.length === 0
    ) {
      return;
    }
    if (this.mediaSource?.readyState !== "open") {
      this.setRemoteMode(
        this.mediaSource
          ? `mse-${this.mediaSource.readyState}`
          : this.remoteMode || "",
      );
      return;
    }
    const bytes = this.appendQueue.shift();
    if (!bytes) return;
    try {
      this.appendingRemoteData = true;
      this.sourceBuffer.appendBuffer(new Uint8Array(bytes).buffer);
    } catch {
      this.appendingRemoteData = false;
      this.requestStandaloneFallback();
      return;
    }
    this.setRemoteMode("mse");
  }

  private completeAppendAndFlush(
    sourceBuffer: SourceBuffer | null = this.sourceBuffer,
  ) {
    if (sourceBuffer !== this.sourceBuffer) {
      return;
    }
    if (this.appendingRemoteData) {
      this.appendingRemoteData = false;
      // SourceBuffer updateend means bytes were accepted, not that WebKit
      // decoded a frame. Revealing at this point can expose a permanent black
      // video on runtimes whose advertised MSE path cannot decode the stream.
      this.markRemoteReadyWhenPlayable({ fallbackOnTimeout: true });
      this.followLiveEdge();
    }
    if (this.pruneRemoteBuffer(sourceBuffer)) return;
    this.setRemoteMode("mse");
    this.flushAppendQueue();
    this.flushRemoteSlices();
  }

  private pruneRemoteBuffer(
    sourceBuffer: SourceBuffer | null = this.sourceBuffer,
  ) {
    if (!sourceBuffer || sourceBuffer.updating || !sourceBuffer.buffered.length)
      return false;
    const start = sourceBuffer.buffered.start(0);
    const end = sourceBuffer.buffered.end(sourceBuffer.buffered.length - 1);
    if (end - start <= 10) return false;
    try {
      sourceBuffer.remove(start, Math.max(start, end - 6));
      return true;
    } catch {
      return false;
    }
  }

  private followLiveEdge({ force = false }: { force?: boolean } = {}) {
    // Standalone recorder blobs are already the newest independently decodable
    // segment. Seeking them to their buffered end replays only the final frames
    // and can create the small tail loop this live path is designed to avoid.
    if (!this.remoteMode.startsWith("mse")) return;
    const video = this.elements.remoteVideo;
    if (!video?.buffered?.length) return;
    const liveRange = video.buffered.length - 1;
    const adjustment = livePlaybackAdjustment({
      currentTime: video.currentTime,
      bufferedStart: video.buffered.start(liveRange),
      bufferedEnd: video.buffered.end(liveRange),
      force,
    });
    if (adjustment.seekTime !== null) video.currentTime = adjustment.seekTime;
    video.playbackRate = adjustment.playbackRate;
    if (video.paused) this.playRemoteVideo({ userInitiated: true });
  }

  private handleSourceBufferError(
    sourceBuffer: SourceBuffer | null = this.sourceBuffer,
  ) {
    if (sourceBuffer !== this.sourceBuffer) {
      return;
    }
    this.requestStandaloneFallback();
  }

  private prepareRemoteVideo({
    attemptPlay = false,
    markReadyOnLoad = false,
  }: {
    attemptPlay?: boolean;
    markReadyOnLoad?: boolean;
  } = {}) {
    const video = this.elements.remoteVideo;
    video.autoplay = true;
    video.loop = false;
    video.playsInline = true;
    video.controls = false;
    // Keep the element mounted for WebKit's decoder without exposing its
    // uninitialized black surface. markRemoteReady reveals it after a real
    // decoded frame (non-zero intrinsic dimensions) exists.
    video.hidden = false;
    // Unlike visibility:hidden, near-transparent mounted video continues to
    // decode on embedded WebKit while its first real frame is pending.
    video.style.opacity = "0.001";
    if (markReadyOnLoad) {
      this.markRemoteReadyWhenPlayable();
    }
    if (attemptPlay) {
      this.playRemoteVideo();
    }
  }

  markRemoteReadyWhenPlayable({
    fallbackOnTimeout = false,
  }: { fallbackOnTimeout?: boolean } = {}) {
    const video = this.elements.remoteVideo;
    const loadId = this.remoteVideoLoadId;
    if (this.remotePlayableCleanup && this.remotePlayableLoadId === loadId) {
      return;
    }
    this.clearRemotePlayableWait();
    this.remotePlayableLoadId = loadId;
    let timeout = 0;
    const cleanup = () => {
      video.removeEventListener("loadeddata", markReady);
      video.removeEventListener("canplay", markReady);
      video.removeEventListener("playing", markReady);
      video.removeEventListener("error", markError);
      window.clearTimeout(timeout);
      if (this.remotePlayableCleanup === cleanup) {
        this.remotePlayableCleanup = null;
        this.remotePlayableLoadId = -1;
      }
    };
    const markReady = () => {
      if (loadId !== this.remoteVideoLoadId) {
        cleanup();
        return;
      }
      if (hasRenderableVideoFrame(video)) {
        cleanup();
        this.markRemoteReady();
      }
    };
    const markError = () => {
      cleanup();
      if (loadId !== this.remoteVideoLoadId) {
        return;
      }
      if (fallbackOnTimeout) this.requestStandaloneFallback();
      else
        this.setState({ lastError: "receiver could not load fallback media" });
    };

    if (hasRenderableVideoFrame(video)) {
      markReady();
      return;
    }
    video.addEventListener("loadeddata", markReady);
    video.addEventListener("canplay", markReady);
    video.addEventListener("playing", markReady);
    video.addEventListener("error", markError);
    timeout = window.setTimeout(() => {
      cleanup();
      if (loadId !== this.remoteVideoLoadId) return;
      if (fallbackOnTimeout) this.requestStandaloneFallback();
      else
        this.setState({ lastError: "receiver could not decode shared media" });
    }, REMOTE_FRAME_TIMEOUT_MS);
    this.remotePlayableCleanup = cleanup;
  }

  markRemoteReady() {
    this.clearRemotePlayableWait();
    const video = this.elements.remoteVideo;
    video.hidden = false;
    this.remotePlaybackHandoff.revealVideo();
    this.playRemoteVideo();
    this.setState({
      remoteReady: true,
    });
  }

  private playRemoteVideo({
    userInitiated = false,
  }: { userInitiated?: boolean } = {}) {
    const video = this.elements.remoteVideo;
    if (!video || (!userInitiated && this.remotePlayBlocked) || !video.paused) {
      return;
    }
    if (video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) {
      return;
    }
    video
      .play()
      .then(() => {
        this.remotePlayBlocked = false;
        this.setState({ lastError: "" });
      })
      .catch(() => {
        this.remotePlayBlocked = true;
      });
  }

  resetRemotePlayback() {
    this.clearRemotePlayableWait();
    const video = this.elements.remoteVideo;
    video.pause();
    video.hidden = true;
    video.removeAttribute("src");
    this.appendQueue = [];
    this.appendingRemoteData = false;
    this.remoteStandaloneQueue = [];
    this.remoteStandaloneActive = false;
    window.clearTimeout(this.remoteStandaloneTimer);
    this.remoteStandaloneTimer = 0;
    closeMediaSource(this.mediaSource, this.sourceBuffer);
    this.mediaSource = null;
    this.sourceBuffer = null;
    this.remoteMimeType = "";
    this.remoteOpening = false;
    this.remoteMode = "";
    this.remotePlayBlocked = false;
    this.remoteVideoLoadId += 1;
    this.remotePlaybackHandoff.reset();
    this.nativeFrames.resetRemote();
    if (this.remoteObjectUrl) {
      URL.revokeObjectURL(this.remoteObjectUrl);
      this.remoteObjectUrl = "";
    }
    this.setState({ remoteReady: false });
  }

  private clearRemotePlayableWait() {
    this.remotePlayableCleanup?.();
    this.remotePlayableCleanup = null;
    this.remotePlayableLoadId = -1;
  }

  resetRemoteSource() {
    this.remoteSlices.clear();
    this.nextRemoteSequence = 0;
    this.latestRemoteSequence = -1;
    this.mseDisabledForEpoch = false;
    this.mediaResyncPending = false;
    this.resetRemotePlayback();
  }

  private setRemoteMode(mode: string) {
    this.remoteMode = mode;
  }

  private async sendControl(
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

  requestMediaResync() {
    if (this.mediaResyncPending || !this.acceptedSessionId) return;
    this.mediaResyncPending = true;
    void this.sendControl(
      "state",
      null,
      this.acceptedSessionId,
      "resync_required",
    ).catch((error: unknown) => {
      this.mediaResyncPending = false;
      this.setState({
        lastError: errorMessage(error, "media resynchronization failed"),
      });
    });
  }

  requestStandaloneFallback() {
    if (this.mediaResyncPending || !this.acceptedSessionId) return;
    this.mediaResyncPending = true;
    this.mseDisabledForEpoch = true;
    this.appendQueue = [];
    this.appendingRemoteData = false;
    this.setRemoteMode("compatibility-requested");
    this.setState({ lastError: "" });
    void this.sendControl(
      "state",
      null,
      this.acceptedSessionId,
      "standalone_required",
    ).catch((error: unknown) => {
      this.mediaResyncPending = false;
      this.setState({
        lastError:
          error instanceof Error
            ? error.message
            : "media compatibility request failed",
      });
    });
  }

  async restartRecorderForPeer() {
    if (this.recorderRestartPromise) {
      await this.recorderRestartPromise;
      return;
    }
    const restart = this.performRecorderRestart();
    this.recorderRestartPromise = restart;
    try {
      await restart;
    } finally {
      if (this.recorderRestartPromise === restart)
        this.recorderRestartPromise = null;
    }
  }

  async performRecorderRestart() {
    const share = this.activeShare;
    if (!share || !this.acceptedSessionId) return;
    this.epoch += 1;
    const restartEpoch = this.epoch;
    this.sequence = 0;
    this.mediaBlobQueue = [];
    if (this.nativeFrames.active) {
      await this.sendControl("start", this.mediaState(share));
      if (this.epoch !== restartEpoch || !this.nativeFrames.active) return;
      this.nativeFrames.beginPublishing((frame) =>
        this.queueBlob(frame, "image/jpeg", restartEpoch, true),
      );
      this.persistCallSession("connected");
      this.setState({ lastError: "" });
      return;
    }
    if (!this.outputStream) return;
    const recorder = this.recorder;
    this.recorder = null;
    window.clearTimeout(this.recorderTimer);
    this.recorderTimer = 0;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    await this.sendControl("start", this.mediaState(share));
    if (this.epoch !== restartEpoch || !this.outputStream) return;
    this.startRecorder(share.profile);
    this.persistCallSession("connected");
    this.setState({ lastError: "" });
  }

  resetRemoteForSession() {
    this.forceStandaloneSegments = false;
    this.remotePublishing = false;
    this.remoteEpoch = 0;
    this.clearPartialPackets();
    this.remoteSlices.clear();
    this.nextRemoteSequence = 0;
    this.resetRemoteSource();
  }

  private mediaState(share: ActiveShare): Record<string, unknown> {
    return presentationMediaState(share, this.epoch, this.nativeFrames.active);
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

  private loadCallSession(): RestoredCallSession | null {
    try {
      const value = sessionStorage.getItem(CALL_SESSION_KEY);
      if (!value) return null;
      const saved: unknown = JSON.parse(value);
      const callStates = new Set<string>(["incoming", "inviting", "connected"]);
      if (
        !isRecord(saved) ||
        typeof saved.sessionId !== "string" ||
        saved.sessionId.length === 0 ||
        saved.sessionId.length > 160 ||
        typeof saved.savedAt !== "number" ||
        Date.now() - saved.savedAt > MAX_RESTORED_CALL_AGE_MS ||
        typeof saved.callState !== "string" ||
        !callStates.has(saved.callState)
      ) {
        sessionStorage.removeItem(CALL_SESSION_KEY);
        return null;
      }
      return {
        sessionId: saved.sessionId,
        acceptedSessionId:
          typeof saved.acceptedSessionId === "string"
            ? saved.acceptedSessionId.slice(0, 160)
            : "",
        pendingIncomingSessionId:
          typeof saved.pendingIncomingSessionId === "string"
            ? saved.pendingIncomingSessionId.slice(0, 160)
            : "",
        epoch: isSafeNonNegativeInteger(saved.epoch) ? saved.epoch : 0,
        callState: saved.callState,
      };
    } catch {
      return null;
    }
  }

  private persistCallSession(callState: PersistedCallState) {
    try {
      if (!this.sessionId || callState === "idle") {
        sessionStorage.removeItem(CALL_SESSION_KEY);
        return;
      }
      sessionStorage.setItem(
        CALL_SESSION_KEY,
        JSON.stringify({
          sessionId: this.sessionId,
          acceptedSessionId: this.acceptedSessionId,
          pendingIncomingSessionId: this.pendingIncomingSessionId,
          epoch: this.epoch,
          callState,
          savedAt: Date.now(),
        }),
      );
    } catch {
      // Session continuity is best-effort; media transport remains functional without it.
    }
  }

  clearCallSession() {
    try {
      sessionStorage.removeItem(CALL_SESSION_KEY);
    } catch {
      // Ignore storage restrictions in hardened webviews.
    }
  }

  packetBytes() {
    return Math.min(
      FALLBACK_PACKET_BYTES,
      positiveNumber(
        this.getProtocol()?.media?.packetBytes,
        FALLBACK_PACKET_BYTES,
      ),
    );
  }

  packetBatchPackets() {
    return Math.min(
      16,
      positiveNumber(
        this.getProtocol()?.media?.batchPackets,
        FALLBACK_PACKET_BATCH,
      ),
    );
  }

  recorderSliceMs() {
    return Math.min(
      5_000,
      positiveNumber(
        this.getProtocol()?.media?.recorderSliceMs,
        FALLBACK_RECORDER_SLICE_MS,
      ),
    );
  }

  maxPartialPackets() {
    return Math.min(
      FALLBACK_PARTIAL_PACKETS,
      positiveNumber(
        this.getProtocol()?.media?.maxPartialPackets,
        FALLBACK_PARTIAL_PACKETS,
      ),
    );
  }

  maxPendingBlobs() {
    return Math.min(
      4,
      positiveNumber(
        this.getProtocol()?.media?.maxPendingBlobs,
        FALLBACK_PENDING_BLOBS,
      ),
    );
  }

  maxRemoteQueue() {
    return Math.min(
      16,
      positiveNumber(
        this.getProtocol()?.media?.maxRemoteQueue,
        FALLBACK_REMOTE_QUEUE,
      ),
    );
  }

  private preferStandaloneSegments() {
    const platform = this.getPlatform();
    return platform?.runtime === "tauri" && platform.os === "linux";
  }

  evictPartialPackets() {
    while (this.packetParts.size >= this.maxPartialPackets()) {
      if (!this.evictOldestPartialPacket()) return;
    }
  }

  evictOldestPartialPacket() {
    const oldest = this.packetParts.keys().next().value;
    if (!oldest) return false;
    const record = this.packetParts.get(oldest);
    this.partialPacketBytes = Math.max(
      0,
      this.partialPacketBytes - (record?.encodedBytes || 0),
    );
    this.packetParts.delete(oldest);
    return true;
  }

  clearPartialPackets() {
    this.packetParts.clear();
    this.partialPacketBytes = 0;
  }

  private dropPartialPacketsBefore(sequence: number) {
    for (const [packetId, record] of this.packetParts) {
      if (record.sequence >= sequence) continue;
      this.partialPacketBytes = Math.max(
        0,
        this.partialPacketBytes - (record.encodedBytes || 0),
      );
      this.packetParts.delete(packetId);
    }
  }

  private setState(patch: Partial<MediaView>) {
    this.onState(patch);
  }
}

function nonNegativeInteger(value: unknown): number {
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

function canUseMediaSource(mimeType: string): boolean {
  if (
    !window.MediaSource ||
    !mimeType ||
    !MediaSource.isTypeSupported(mimeType)
  ) {
    return false;
  }
  return true;
}
