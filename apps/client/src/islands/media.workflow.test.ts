import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/svelte";

const mocks = vi.hoisted(() => ({
  mediaControl: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  mediaPacketBatch: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  openScreenCapture: vi.fn<() => Promise<MediaStream>>(),
  openUserCapture: vi.fn<() => Promise<MediaStream>>(),
  startNativeScreenCapture: vi.fn(),
  stopNativeScreenCapture: vi.fn<() => Promise<void>>(),
}));

vi.mock("../lib/api.js", () => ({
  api: {
    mediaControl: mocks.mediaControl,
    mediaPacketBatch: mocks.mediaPacketBatch,
    mediaSession: vi.fn(),
  },
}));

vi.mock("../platform/index.js", () => ({
  openScreenCapture: mocks.openScreenCapture,
  openUserCapture: mocks.openUserCapture,
}));

vi.mock("../platform/tauri.js", () => ({
  startNativeScreenCapture: mocks.startNativeScreenCapture,
  stopNativeScreenCapture: mocks.stopNativeScreenCapture,
}));

import { bytesToBase64Url } from "../lib/base64";
import { encodeProgressiveFrameJpeg } from "../lib/progressiveFrame";
import type { MediaView, PlatformInfo } from "../lib/types";
import { MediaPipeline } from "./media";

const createObjectUrl = vi.fn(() => "blob:remote-media");
const captureCanvasStream = vi.fn(
  () => new FakeStream([new FakeTrack("video")]),
);

class FakeTrack extends EventTarget {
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

class FakeStream {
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

class FakeRecorder extends EventTarget {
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

const platform: PlatformInfo = {
  runtime: "browser",
  os: "web",
  family: "desktop",
  storage: { directoryScoped: false, configured: false, label: "" },
  capture: {
    screen: true,
    camera: true,
    microphone: true,
    systemAudio: true,
    nativeScreenFrames: false,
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

function createPipeline(
  patches: Partial<MediaView>[],
  platformInfo: PlatformInfo = platform,
) {
  const remoteVideo = document.createElement("video");
  const localPreview = document.createElement("video");
  const remoteFrame = document.createElement("img");
  const localFrame = document.createElement("img");
  const remoteProgressiveFrame = document.createElement("canvas");
  document.body.append(
    remoteVideo,
    localPreview,
    remoteFrame,
    localFrame,
    remoteProgressiveFrame,
  );
  return {
    pipeline: new MediaPipeline({
      elements: {
        remoteVideo,
        localPreview,
        remoteFrame,
        localFrame,
        remoteProgressiveFrame,
      },
      getPeerReady: () => true,
      getPlatform: () => platformInfo,
      getProtocol: () => undefined,
      onState: (patch) => patches.push(patch),
    }),
    remoteVideo,
    remoteFrame,
    remoteProgressiveFrame,
  };
}

function remoteStartControl() {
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

describe("MediaPipeline authenticated streaming", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    FakeRecorder.instances = [];
    sessionStorage.clear();
    restoredSession();
    mocks.mediaControl.mockResolvedValue({ accepted: true });
    mocks.mediaPacketBatch.mockResolvedValue({ accepted: true });
    mocks.startNativeScreenCapture.mockResolvedValue(undefined);
    mocks.stopNativeScreenCapture.mockResolvedValue(undefined);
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
  });

  it("sends recorder data after acceptance and ends source capture cleanly", async () => {
    const patches: Partial<MediaView>[] = [];
    const screenTrack = new FakeTrack("video");
    const microphoneTrack = new FakeTrack("audio");
    mocks.openScreenCapture.mockResolvedValue(
      new FakeStream([screenTrack]) as unknown as MediaStream,
    );
    mocks.openUserCapture.mockResolvedValue(
      new FakeStream([microphoneTrack]) as unknown as MediaStream,
    );
    const { pipeline } = createPipeline(patches);

    await pipeline.startCapture({
      screen: true,
      camera: false,
      microphone: true,
      systemAudio: false,
      quality: "balanced",
    });
    const localStream = patches.find((patch) => patch.localStream)?.localStream;
    expect(localStream?.getVideoTracks()[0]).toBe(screenTrack);
    expect(captureCanvasStream).not.toHaveBeenCalled();
    const recorder = FakeRecorder.instances.at(-1);
    expect(recorder).toBeTruthy();
    recorder?.emitData(new Blob([new Uint8Array([1, 2, 3, 4])]));

    await waitFor(() => expect(mocks.mediaPacketBatch).toHaveBeenCalled());
    const startControl = mocks.mediaControl.mock.calls[0]?.[0] as {
      event: string;
      sessionId: string;
      state: { mediaEpoch: number };
    };
    const packets = mocks.mediaPacketBatch.mock.calls[0]?.[0] as Array<{
      dataBase64: string;
      mediaEpoch: number;
      sessionId: string;
    }>;
    expect(startControl).toMatchObject({
      event: "start",
      sessionId: "media-session",
    });
    expect(packets[0]).toMatchObject({
      sessionId: "media-session",
      mediaEpoch: startControl.state.mediaEpoch,
      standalone: true,
    });
    expect(packets[0]?.dataBase64).not.toBe("");

    pipeline.handlePayload({
      kind: "iroh_media_control",
      control: {
        sessionId: "media-session",
        event: "state",
        error: "standalone_required",
      },
    });
    await waitFor(() => expect(FakeRecorder.instances).toHaveLength(2));

    screenTrack.dispatchEvent(new Event("ended"));
    await waitFor(() =>
      expect(mocks.mediaControl).toHaveBeenCalledWith(
        expect.objectContaining({ event: "stop" }),
      ),
    );
    await waitFor(() =>
      expect(patches.at(-1)).toMatchObject({
        callState: "connected",
        localStream: null,
        lastError: "",
      }),
    );
    expect(patches.some((patch) => patch.lastError?.includes("recorder"))).toBe(
      false,
    );
  });

  it("renders an authenticated standalone segment and marks it ready", () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, remoteVideo } = createPipeline(patches);
    Object.defineProperty(remoteVideo, "readyState", {
      configurable: true,
      value: HTMLMediaElement.HAVE_CURRENT_DATA,
    });
    Object.defineProperties(remoteVideo, {
      videoWidth: { configurable: true, value: 640 },
      videoHeight: { configurable: true, value: 360 },
    });
    pipeline.handlePayload(remoteStartControl());
    pipeline.handlePayload({
      kind: "iroh_media_packet_batch",
      packets: [
        {
          sessionId: "media-session",
          mediaEpoch: 1,
          stream: "muxed",
          packetId: "packet-1",
          sequence: 0,
          chunkIndex: 0,
          chunkCount: 1,
          timestampMs: 1,
          mimeType: "video/webm;codecs=vp8,opus",
          standalone: true,
          dataBase64: "AQIDBA",
        },
      ],
    });

    expect(createObjectUrl).toHaveBeenCalled();
    expect(patches.some((patch) => patch.remoteReady === true)).toBe(true);
  });

  it("renders native JPEG packets without the WebM decoder", () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, remoteFrame, remoteVideo } = createPipeline(patches);
    pipeline.handlePayload(remoteStartControl());
    pipeline.handlePayload({
      kind: "iroh_media_packet_batch",
      packets: [
        {
          sessionId: "media-session",
          mediaEpoch: 1,
          stream: "muxed",
          packetId: "jpeg-1",
          sequence: 0,
          chunkIndex: 0,
          chunkCount: 1,
          timestampMs: 1,
          mimeType: "image/jpeg",
          standalone: true,
          dataBase64: "_9j_2Q",
        },
      ],
    });
    remoteFrame.dispatchEvent(new Event("load"));
    expect(remoteVideo.hidden).toBe(true);
    expect(remoteFrame.hidden).toBe(false);
    expect(patches.some((patch) => patch.remoteReady === true)).toBe(true);
    pipeline.destroy();
  });

  it("reconstructs ordered progressive JPEG layers on the screen canvas", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, remoteProgressiveFrame, remoteVideo } =
      createPipeline(patches);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.resolve({ width: 2, height: 2, close: vi.fn() })),
    );
    const progressiveFrame = encodeProgressiveFrameJpeg(
      new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      {
        frameId: 1,
        reset: true,
        canvasWidth: 8,
        canvasHeight: 8,
        atlasWidth: 2,
        atlasHeight: 2,
        patches: [
          {
            segmentId: 1,
            sourceX: 0,
            sourceY: 0,
            sourceWidth: 2,
            sourceHeight: 2,
            destinationX: 0,
            destinationY: 0,
            destinationWidth: 8,
            destinationHeight: 8,
          },
        ],
      },
    );

    try {
      pipeline.handlePayload(remoteStartControl());
      pipeline.handlePayload({
        kind: "iroh_media_packet_batch",
        packets: [
          {
            sessionId: "media-session",
            mediaEpoch: 1,
            stream: "muxed",
            packetId: "progressive-1",
            sequence: 0,
            chunkIndex: 0,
            chunkCount: 1,
            timestampMs: 1,
            mimeType: "image/jpeg",
            standalone: false,
            dataBase64: bytesToBase64Url(progressiveFrame),
          },
        ],
      });

      await waitFor(() => expect(remoteProgressiveFrame.hidden).toBe(false));
      expect(remoteVideo.hidden).toBe(true);
      expect(remoteProgressiveFrame.width).toBe(8);
      expect(patches.some((patch) => patch.remoteReady === true)).toBe(true);
    } finally {
      pipeline.destroy();
      vi.unstubAllGlobals();
    }
  });

  it("buffers an out-of-order progressive slice instead of forcing a resync", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, remoteProgressiveFrame } = createPipeline(patches);
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(() => Promise.resolve({ width: 2, height: 2, close: vi.fn() })),
    );
    const patchFrame = (frameId: number, reset: boolean) =>
      encodeProgressiveFrameJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        frameId,
        reset,
        canvasWidth: 8,
        canvasHeight: 8,
        atlasWidth: 2,
        atlasHeight: 2,
        patches: [
          {
            segmentId: 1,
            sourceX: 0,
            sourceY: 0,
            sourceWidth: 2,
            sourceHeight: 2,
            destinationX: 0,
            destinationY: 0,
            destinationWidth: 8,
            destinationHeight: 8,
          },
        ],
      });

    try {
      pipeline.handlePayload(remoteStartControl());

      // Sequence 1 completes before sequence 0, as separate capsule streams
      // can overtake each other under transient route pressure.
      pipeline.handlePayload({
        kind: "iroh_media_packet_batch",
        packets: [
          {
            sessionId: "media-session",
            mediaEpoch: 1,
            stream: "muxed",
            packetId: "progressive-1",
            sequence: 1,
            chunkIndex: 0,
            chunkCount: 1,
            timestampMs: 2,
            mimeType: "image/jpeg",
            standalone: false,
            dataBase64: bytesToBase64Url(patchFrame(2, false)),
          },
        ],
      });
      expect(mocks.mediaControl).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "state", error: "resync_required" }),
      );

      // The missing base frame lands and both slices render in order.
      pipeline.handlePayload({
        kind: "iroh_media_packet_batch",
        packets: [
          {
            sessionId: "media-session",
            mediaEpoch: 1,
            stream: "muxed",
            packetId: "progressive-0",
            sequence: 0,
            chunkIndex: 0,
            chunkCount: 1,
            timestampMs: 1,
            mimeType: "image/jpeg",
            standalone: false,
            dataBase64: bytesToBase64Url(patchFrame(1, true)),
          },
        ],
      });

      await waitFor(() => expect(remoteProgressiveFrame.hidden).toBe(false));
      expect(mocks.mediaControl).not.toHaveBeenCalledWith(
        expect.objectContaining({ event: "state", error: "resync_required" }),
      );
      expect(patches.some((patch) => patch.remoteReady === true)).toBe(true);
    } finally {
      pipeline.destroy();
      vi.unstubAllGlobals();
    }
  });

  it("jumps to a reset progressive frame when an atlas packet is lost", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, remoteProgressiveFrame } = createPipeline(patches);
    const decodeAtlas = vi.fn(() =>
      Promise.resolve({ width: 2, height: 2, close: vi.fn() }),
    );
    vi.stubGlobal("createImageBitmap", decodeAtlas);
    const resetFrame = (frameId: number) =>
      encodeProgressiveFrameJpeg(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        frameId,
        reset: true,
        canvasWidth: 8,
        canvasHeight: 8,
        atlasWidth: 2,
        atlasHeight: 2,
        patches: [
          {
            segmentId: 1,
            sourceX: 0,
            sourceY: 0,
            sourceWidth: 2,
            sourceHeight: 2,
            destinationX: 0,
            destinationY: 0,
            destinationWidth: 8,
            destinationHeight: 8,
          },
        ],
      });
    const packet = (sequence: number, frameId: number) => ({
      sessionId: "media-session",
      mediaEpoch: 1,
      stream: "muxed",
      packetId: `progressive-${sequence}`,
      sequence,
      chunkIndex: 0,
      chunkCount: 1,
      timestampMs: sequence + 1,
      mimeType: "image/jpeg",
      standalone: false,
      dataBase64: bytesToBase64Url(resetFrame(frameId)),
    });

    try {
      pipeline.handlePayload(remoteStartControl());
      pipeline.handlePayload({
        kind: "iroh_media_packet_batch",
        packets: [packet(0, 1)],
      });
      await waitFor(() => expect(remoteProgressiveFrame.hidden).toBe(false));

      // Sequence 1 never arrives; the sequence 2 atlas is a full reset, so
      // the receiver jumps to it without asking for a stream restart.
      pipeline.handlePayload({
        kind: "iroh_media_packet_batch",
        packets: [packet(2, 3)],
      });
      await waitFor(() => expect(decodeAtlas).toHaveBeenCalledTimes(2));

      expect(mocks.mediaControl).not.toHaveBeenCalledWith(
        expect.objectContaining({
          event: "state",
          error: "resync_required",
        }),
      );
      expect(remoteProgressiveFrame.hidden).toBe(false);
      expect(patches.some((patch) => patch.remoteReady === true)).toBe(true);
    } finally {
      pipeline.destroy();
      vi.unstubAllGlobals();
    }
  });

  it("advances to newer screen segments when fallback playback gets stuck", async () => {
    vi.useFakeTimers();
    try {
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = createPipeline(patches);
      pipeline.handlePayload(remoteStartControl());
      for (const sequence of [0, 1]) {
        pipeline.handlePayload({
          kind: "iroh_media_packet_batch",
          packets: [
            {
              sessionId: "media-session",
              mediaEpoch: 1,
              stream: "muxed",
              packetId: `packet-${sequence}`,
              sequence,
              chunkIndex: 0,
              chunkCount: 1,
              timestampMs: sequence + 1,
              mimeType: "video/webm;codecs=vp8,opus",
              standalone: true,
              dataBase64: "AQIDBA",
            },
          ],
        });
      }

      expect(createObjectUrl).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(4_000);
      expect(createObjectUrl).toHaveBeenCalledTimes(2);
      pipeline.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses change-driven JPEG frames for browser screen-only sharing", async () => {
    const patches: Partial<MediaView>[] = [];
    const screenTrack = new FakeTrack("video");
    mocks.openScreenCapture.mockResolvedValue(
      new FakeStream([screenTrack]) as unknown as MediaStream,
    );
    const { pipeline } = createPipeline(patches);

    await pipeline.startCapture({
      screen: true,
      camera: false,
      microphone: false,
      systemAudio: false,
      quality: "balanced",
    });
    expect(FakeRecorder.instances).toHaveLength(0);
    const start = mocks.mediaControl.mock.calls[0]?.[0] as {
      state: { video: { codec: string; targetFps: number } };
    };
    expect(start.state.video).toMatchObject({ codec: "jpeg", targetFps: 8 });
    pipeline.destroy();
  });

  it("uses native JPEG frames for Linux screen sharing", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches, {
      ...platform,
      runtime: "tauri",
      os: "linux",
      capture: { ...platform.capture, nativeScreenFrames: true },
    });

    await pipeline.startCapture({
      screen: true,
      camera: false,
      microphone: false,
      systemAudio: false,
      quality: "balanced",
    });
    expect(mocks.openScreenCapture).not.toHaveBeenCalled();
    expect(FakeRecorder.instances).toHaveLength(0);
    const onFrame = mocks.startNativeScreenCapture.mock.calls[0]?.[1] as (
      event: unknown,
    ) => void;
    const frame = {
      type: "frame",
      sequence: 0,
      width: 854,
      height: 480,
      mimeType: "image/jpeg",
      dataBase64: "_9j_2Q",
    };
    onFrame(frame);

    await waitFor(() => expect(mocks.mediaPacketBatch).toHaveBeenCalled());
    const packets = mocks.mediaPacketBatch.mock.calls[0]?.[0] as Array<{
      mimeType: string;
      standalone: boolean;
    }>;
    expect(packets[0]).toMatchObject({
      mimeType: "image/jpeg",
      standalone: true,
    });
    onFrame({ ...frame, sequence: 1 });
    await Promise.resolve();
    expect(mocks.mediaPacketBatch).toHaveBeenCalledTimes(1);
    onFrame({ ...frame, sequence: 2, dataBase64: "_9j_2A" });
    await waitFor(() =>
      expect(mocks.mediaPacketBatch).toHaveBeenCalledTimes(2),
    );
    const start = mocks.mediaControl.mock.calls.find(
      ([value]) => (value as { event?: string }).event === "start",
    )?.[0] as { state: { video: { codec: string } } };
    expect(start.state.video.codec).toBe("jpeg");
    pipeline.destroy();
  });

  it("reports when authorized native capture produces no PipeWire frames", async () => {
    vi.useFakeTimers();
    try {
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = createPipeline(patches, {
        ...platform,
        runtime: "tauri",
        os: "linux",
        capture: { ...platform.capture, nativeScreenFrames: true },
      });

      await pipeline.startCapture({
        screen: true,
        camera: false,
        microphone: false,
        systemAudio: false,
        quality: "balanced",
      });
      await vi.advanceTimersByTimeAsync(8_100);

      expect(
        patches.some((patch) =>
          patch.lastError?.includes("PipeWire produced no frames"),
        ),
      ).toBe(true);
      expect(mocks.mediaControl).toHaveBeenCalledWith(
        expect.objectContaining({ event: "stop" }),
      );
      expect(patches.at(-1)).toMatchObject({
        callState: "connected",
        localStream: null,
      });
      expect(mocks.mediaPacketBatch).not.toHaveBeenCalled();
      pipeline.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("requests compatibility segments when appended media never decodes a frame", async () => {
    vi.useFakeTimers();
    try {
      const patches: Partial<MediaView>[] = [];
      const { pipeline } = createPipeline(patches);

      pipeline.markRemoteReadyWhenPlayable({ fallbackOnTimeout: true });
      await vi.advanceTimersByTimeAsync(4_000);

      expect(mocks.mediaControl).toHaveBeenCalledWith(
        expect.objectContaining({
          event: "state",
          error: "standalone_required",
          sessionId: "media-session",
        }),
      );
      expect(patches.some((patch) => patch.remoteReady === true)).toBe(false);
      pipeline.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not start a recorder when capture ends during stream authorization", async () => {
    const patches: Partial<MediaView>[] = [];
    const screenTrack = new FakeTrack("video");
    mocks.openScreenCapture.mockResolvedValue(
      new FakeStream([screenTrack]) as unknown as MediaStream,
    );
    let authorizeStart: (() => void) | undefined;
    mocks.mediaControl.mockImplementation(async (value: unknown) => {
      if ((value as { event?: string }).event === "start") {
        await new Promise<void>((resolve) => (authorizeStart = resolve));
      }
      return { accepted: true };
    });
    const { pipeline } = createPipeline(patches);

    const starting = pipeline.startCapture({
      screen: true,
      camera: false,
      microphone: false,
      systemAudio: false,
      quality: "balanced",
    });
    await waitFor(() => expect(authorizeStart).toBeTypeOf("function"));
    screenTrack.dispatchEvent(new Event("ended"));
    authorizeStart?.();
    await starting;
    await waitFor(() =>
      expect(patches.at(-1)).toMatchObject({
        callState: "connected",
        localStream: null,
        lastError: "",
      }),
    );

    expect(FakeRecorder.instances).toHaveLength(0);
    expect(patches.some((patch) => Boolean(patch.lastError))).toBe(false);
  });

  it("keeps the presentation live when only the local stream stops", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    pipeline.handlePayload(remoteStartControl());

    await pipeline.stopStreaming();

    expect(patches.at(-1)).toMatchObject({
      callState: "streaming",
      localStream: null,
      lastError: "",
    });
  });
});
