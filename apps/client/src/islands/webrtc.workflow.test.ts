import { beforeEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/svelte";
import {
  FakeRecorder,
  FakeStream,
  FakeTrack,
  createPipeline,
  mocks,
  remoteStartControl,
  setupMediaHarness,
} from "../test/mediaHarness";
import type { MediaView } from "../lib/types";
import type { MediaTransportMetric } from "../lib/infrastructureMetrics";
import type { PathAssessment } from "../lib/streamPath";

class FakePeerConnection {
  static instances: FakePeerConnection[] = [];
  connectionState = "new";
  sampled = 0;
  readonly candidates: RTCIceCandidateInit[] = [];
  remoteDescription: { type: string; sdp: string } | null = null;
  onicecandidate: ((event: { candidate: unknown }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  ontrack: ((event: { streams: MediaStream[] }) => void) | null = null;

  constructor() {
    FakePeerConnection.instances.push(this);
  }

  addTrack() {}
  createOffer() {
    return Promise.resolve({ type: "offer", sdp: "v=0\r\noffer" });
  }
  createAnswer() {
    return Promise.resolve({ type: "answer", sdp: "v=0\r\nanswer" });
  }
  setLocalDescription() {
    return Promise.resolve();
  }
  setRemoteDescription(description: { type: string; sdp: string }) {
    this.remoteDescription = description;
    return Promise.resolve();
  }
  addIceCandidate(candidate: RTCIceCandidateInit) {
    if (!this.remoteDescription)
      return Promise.reject(new Error("missing SDP"));
    this.candidates.push(candidate);
    return Promise.resolve();
  }
  getStats() {
    this.sampled += 1;
    return Promise.resolve([
      {
        type: "candidate-pair",
        id: "pair1",
        state: "succeeded",
        nominated: true,
        localCandidateId: "local1",
        currentRoundTripTime: 0.98,
      },
      { type: "local-candidate", id: "local1", candidateType: "host" },
      {
        type: "inbound-rtp",
        kind: "video",
        packetsReceived: 100,
        packetsLost: 0,
      },
    ]);
  }
  close() {
    this.connectionState = "closed";
    this.onconnectionstatechange?.();
  }
  drop() {
    this.connectionState = "failed";
    this.onconnectionstatechange?.();
  }
}

function stream(track: FakeTrack): MediaStream {
  return new FakeStream([track]) as unknown as MediaStream;
}

function signalsSent() {
  return mocks.mediaControl.mock.calls
    .map((call) => call[0] as { event: string; signal?: { kind: string } })
    .filter((control) => control.event === "signal");
}

describe("optional WebRTC streaming", () => {
  beforeEach(() => {
    setupMediaHarness();
    FakePeerConnection.instances = [];
    vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
    return () => vi.unstubAllGlobals();
  });

  it("negotiates over the control channel and falls back to the app stream", async () => {
    mocks.openUserCapture.mockResolvedValue(stream(new FakeTrack("audio")));
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    try {
      await pipeline.startCapture({
        screen: false,
        camera: false,
        microphone: true,
        systemAudio: false,
        quality: "balanced",
        protocol: "webrtc",
      });
      await waitFor(() =>
        expect(
          signalsSent().some((control) => control.signal?.kind === "offer"),
        ).toBe(true),
      );
      // Nothing reaches the app stream while WebRTC is negotiating.
      expect(FakeRecorder.instances).toHaveLength(0);

      FakePeerConnection.instances[0]!.drop();
      await waitFor(() =>
        expect(mocks.mediaControl).toHaveBeenCalledWith(
          expect.objectContaining({ event: "state", error: "webrtc_closed" }),
        ),
      );
      await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
      expect(patches.at(-1)?.lastError).toContain(
        "continuing on the app stream",
      );
    } finally {
      pipeline.destroy();
    }
  });

  it("answers an incoming offer and renders the direct stream", async () => {
    const patches: Partial<MediaView>[] = [];
    const { pipeline, remoteVideo } = createPipeline(patches);
    try {
      pipeline.handlePayload(remoteStartControl());
      pipeline.handlePayload({
        kind: "iroh_media_control",
        control: {
          sessionId: "media-session",
          event: "signal",
          signal: {
            kind: "candidate",
            candidate: "candidate:1 1 udp 1 192.0.2.1 1234 typ host",
            sdpMid: "",
            sdpMLineIndex: 1,
          },
        },
      });
      pipeline.handlePayload({
        kind: "iroh_media_control",
        control: {
          sessionId: "media-session",
          event: "signal",
          signal: {
            kind: "offer",
            sdp: "v=0\r\noffer",
            candidate: "",
            sdpMid: "",
            sdpMLineIndex: 0,
          },
        },
      });
      await waitFor(() =>
        expect(
          signalsSent().some((control) => control.signal?.kind === "answer"),
        ).toBe(true),
      );
      FakePeerConnection.instances[0]!.ontrack?.({
        streams: [stream(new FakeTrack("video"))],
      });
      expect(FakePeerConnection.instances[0]!.candidates).toEqual([
        expect.objectContaining({ sdpMid: null, sdpMLineIndex: 1 }),
      ]);
      await waitFor(() => expect(patches.at(-1)?.remoteReady).toBe(true));
      expect(remoteVideo.srcObject).toBeTruthy();

      // A peer that fell back closes the direct stream cleanly.
      pipeline.handlePayload({
        kind: "iroh_media_control",
        control: {
          sessionId: "media-session",
          event: "state",
          error: "webrtc_closed",
        },
      });
      await waitFor(() =>
        expect(FakePeerConnection.instances[0]!.connectionState).toBe("closed"),
      );
    } finally {
      pipeline.destroy();
    }
  });

  it("shifts to the app stream when the connection dies mid-session", async () => {
    mocks.openUserCapture.mockResolvedValue(stream(new FakeTrack("audio")));
    const patches: Partial<MediaView>[] = [];
    const { pipeline } = createPipeline(patches);
    try {
      await pipeline.startCapture({
        screen: false,
        camera: false,
        microphone: true,
        systemAudio: false,
        quality: "balanced",
        protocol: "webrtc",
      });
      const pc = FakePeerConnection.instances[0]!;
      await waitFor(() =>
        expect(
          signalsSent().some((control) => control.signal?.kind === "offer"),
        ).toBe(true),
      );
      // Connect succeeds, then the route dies without warning.
      pc.connectionState = "connected";
      pc.onconnectionstatechange?.();
      pc.drop();
      await waitFor(() =>
        expect(mocks.mediaControl).toHaveBeenCalledWith(
          expect.objectContaining({ event: "state", error: "webrtc_closed" }),
        ),
      );
      await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
    } finally {
      pipeline.destroy();
    }
  });

  it("shifts a degraded WebRTC path to the better-ranked app stream", async () => {
    mocks.openUserCapture.mockResolvedValue(stream(new FakeTrack("audio")));
    const patches: Partial<MediaView>[] = [];
    const metrics: unknown[] = [];
    const ranked = [
      {
        kind: "webrtc",
        label: "Direct WebRTC",
        quality: "poor",
        latencyMs: 980,
        lossRatio: 0,
        direct: true,
        failed: false,
        stale: false,
        score: 38,
        reasons: ["980 ms round trip"],
      },
      {
        kind: "app",
        label: "App stream",
        quality: "good",
        latencyMs: 45,
        lossRatio: 0,
        direct: null,
        failed: false,
        stale: false,
        score: 96,
        reasons: ["45 ms round trip"],
      },
    ];
    const { pipeline } = createPipeline(patches, undefined, {
      onMetric: (metric: MediaTransportMetric) => metrics.push(metric),
      getPathRanking: () => ranked as PathAssessment[],
    });
    try {
      await pipeline.startCapture({
        screen: false,
        camera: false,
        microphone: true,
        systemAudio: false,
        quality: "balanced",
        protocol: "webrtc",
      });
      await waitFor(() =>
        expect(
          signalsSent().some((control) => control.signal?.kind === "offer"),
        ).toBe(true),
      );
      // The publisher samples stats and the shift gate evaluates the ranking.
      FakePeerConnection.instances[0]!.connectionState = "connected";
      FakePeerConnection.instances[0]!.onconnectionstatechange?.();
      await waitFor(() =>
        expect(FakePeerConnection.instances[0]!.sampled).toBeGreaterThan(0),
      );
      await waitFor(() => expect(FakeRecorder.instances).toHaveLength(1));
      expect(
        metrics.some(
          (metric) => (metric as { kind: string }).kind === "path-active",
        ),
      ).toBe(true);
    } finally {
      pipeline.destroy();
    }
  });
});
