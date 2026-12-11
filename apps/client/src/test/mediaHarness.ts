import { vi } from "vitest";

const mocks = vi.hoisted(() => ({
  mediaControl: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  mediaState: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  mediaPacketBatch: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  openScreenCapture: vi.fn<() => Promise<MediaStream>>(),
  openUserCapture: vi.fn<() => Promise<MediaStream>>(),
}));

export { mocks };

vi.mock("../lib/api.js", () => ({
  api: {
    mediaControl: mocks.mediaControl,
    mediaState: mocks.mediaState,
    mediaPacketBatch: mocks.mediaPacketBatch,
    mediaSession: vi.fn(),
  },
}));

vi.mock("../platform/index.js", () => ({
  openScreenCapture: mocks.openScreenCapture,
  openUserCapture: mocks.openUserCapture,
}));

import type { MediaView, PlatformInfo } from "../lib/types";
import { MediaPipeline } from "../islands/media";

export const createObjectUrl = vi.fn(() => "blob:remote-media");
export const captureCanvasStream = vi.fn(
  () => new FakeStream([new FakeTrack("video")]),
);

export class FakeTrack extends EventTarget {
  readonly kind: "audio" | "video";
  readyState: MediaStreamTrackState = "live";

  constructor(kind: "audio" | "video") {
    super();
    this.kind = kind;
  }

  stop() {
    this.readyState = "ended";
  }
}

export class FakeStream {
  private readonly tracks: FakeTrack[];

  constructor(tracks: FakeTrack[] = []) {
    this.tracks = [...tracks];
  }

  addTrack(track: FakeTrack) {
    this.tracks.push(track);
  }

  getTracks() {
    return [...this.tracks];
  }

  getVideoTracks() {
    return this.tracks.filter((track) => track.kind === "video");
  }

  getAudioTracks() {
    return this.tracks.filter((track) => track.kind === "audio");
  }
}

export class FakeRecorder extends EventTarget {
  static instances: FakeRecorder[] = [];
  static isTypeSupported(mimeType: string) {
    return mimeType === "video/webm;codecs=vp8,opus";
  }

  state: RecordingState = "inactive";
  timeslice: number | undefined;

  constructor() {
    super();
    FakeRecorder.instances.push(this);
  }

  start(timeslice?: number) {
    this.state = "recording";
    this.timeslice = timeslice;
  }

  stop() {
    this.state = "inactive";
    const error = new Event("error") as Event & { error?: Error };
    error.error = new Error("recorder ended with its source");
    this.dispatchEvent(error);
    this.dispatchEvent(new Event("stop"));
  }

  emitData(data: Blob) {
    const event = new Event("dataavailable") as Event & { data: Blob };
    event.data = data;
    this.dispatchEvent(event);
  }
}

export const platform: PlatformInfo = {
  runtime: "browser",
  os: "web",
  family: "desktop",
  storage: { directoryScoped: false, configured: false, label: "" },
  capture: {
    screen: true,
    camera: true,
    microphone: true,
    systemAudio: true,
  },
};

function restoredSession() {
  sessionStorage.setItem(
    "secure-comms-call-session",
    JSON.stringify({
      sessionId: "media-session",
      acceptedSessionId: "media-session",
      pendingIncomingSessionId: "",
      epoch: 0,
      callState: "connected",
      savedAt: Date.now(),
    }),
  );
}

export function createPipeline(
  patches: Partial<MediaView>[],
  platformInfo: PlatformInfo = platform,
  extraOptions: Partial<ConstructorParameters<typeof MediaPipeline>[0]> = {},
) {
  const remoteVideo = document.createElement("video");
  const localPreview = document.createElement("video");
  const remoteFrame = document.createElement("img");
  const remoteProgressiveFrame = document.createElement("canvas");
  document.body.append(
    remoteVideo,
    localPreview,
    remoteFrame,
    remoteProgressiveFrame,
  );
  return {
    pipeline: new MediaPipeline({
      elements: {
        remoteVideo,
        localPreview,
        remoteFrame,
        remoteProgressiveFrame,
      },
      getPeerReady: () => true,
      getPlatform: () => platformInfo,
      getProtocol: () => undefined,
      onState: (patch) => patches.push(patch),
      ...extraOptions,
    }),
    remoteVideo,
    remoteFrame,
    remoteProgressiveFrame,
  };
}

export function remoteStartControl() {
  return {
    kind: "iroh_media_control",
    control: {
      sessionId: "media-session",
      event: "start",
      state: {
        mediaEpoch: 1,
        video: {
          feeds: { screen: true, camera: false },
          quality: "balanced",
        },
        audio: {
          microphoneEnabled: false,
          systemAudioEnabled: false,
        },
      },
    },
  };
}

export function setupMediaHarness() {
  vi.clearAllMocks();
  FakeRecorder.instances = [];
  sessionStorage.clear();
  restoredSession();
  mocks.mediaControl.mockResolvedValue({ accepted: true });
  mocks.mediaState.mockResolvedValue({
    active: true,
    sessionId: "media-session",
    accepted: true,
    localPublishing: true,
  });
  mocks.mediaPacketBatch.mockResolvedValue({ accepted: true });
  Object.defineProperty(globalThis, "MediaStream", {
    configurable: true,
    value: FakeStream,
  });
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: FakeRecorder,
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    value: vi.fn(() => ({
      beginPath: vi.fn(),
      clearRect: vi.fn(),
      clip: vi.fn(),
      drawImage: vi.fn(),
      fillRect: vi.fn(),
      restore: vi.fn(),
      roundRect: vi.fn(),
      save: vi.fn(),
      fillStyle: "",
    })),
  });
  Object.defineProperty(HTMLCanvasElement.prototype, "captureStream", {
    configurable: true,
    value: captureCanvasStream,
  });
  Object.defineProperty(HTMLMediaElement.prototype, "pause", {
    configurable: true,
    value: vi.fn(),
  });
  Object.defineProperty(URL, "createObjectURL", {
    configurable: true,
    value: createObjectUrl,
  });
  Object.defineProperty(URL, "revokeObjectURL", {
    configurable: true,
    value: vi.fn(),
  });
}
