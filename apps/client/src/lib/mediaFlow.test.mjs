import assert from "node:assert/strict";
import test from "node:test";
import {
  LIVE_EDGE_CATCH_UP_RATE,
  callMediaSummary,
  closeMediaSource,
  isAllowedMediaPacketMimeType,
  keepNewestMediaItems,
  livePlaybackAdjustment,
  shareSourcesChanged,
  stageStatusBadges,
} from "./mediaFlow.ts";
import { hasRenderableVideoFrame } from "./remotePlaybackHandoff.ts";

test("presentation summary reports both sending and receiving state", () => {
  assert.equal(
    callMediaSummary({
      callState: "streaming",
      localStream: {},
      screenEnabled: true,
      micEnabled: true,
      quality: "balanced",
      remoteCameraEnabled: true,
      remoteQuality: "high",
    }),
    "Sending screen + microphone at Balanced · Receiving camera at High",
  );
  assert.equal(
    callMediaSummary({ callState: "connected" }),
    "Choose what to share to start streaming",
  );
});

test("presentation summary names relayed and direct peer routes", () => {
  assert.equal(
    callMediaSummary({
      callState: "streaming",
      remoteReady: true,
      remoteCameraEnabled: true,
      remoteConnection: "relay",
    }),
    "Receiving camera over a relayed route",
  );
  assert.equal(
    callMediaSummary({
      callState: "streaming",
      remoteReady: true,
      remoteCameraEnabled: true,
      remoteConnection: "direct",
    }),
    "Receiving camera over a direct route",
  );
  assert.equal(
    callMediaSummary({
      callState: "streaming",
      remoteReady: true,
      remoteCameraEnabled: true,
      remoteConnection: "unknown",
    }),
    "Receiving camera",
  );
});

test("stage badges summarize the visible share with sources and quality", () => {
  assert.deepEqual(
    stageStatusBadges({
      callState: "streaming",
      localStream: {},
      screenEnabled: true,
      micEnabled: true,
      quality: "balanced",
    }),
    {
      live: "Sharing",
      sources: ["Screen", "Mic"],
      quality: "Balanced · 480p",
      path: "",
    },
  );
  assert.deepEqual(
    stageStatusBadges({
      callState: "streaming",
      remoteReady: true,
      remoteCameraEnabled: true,
      remoteMicEnabled: true,
      remoteSystemAudioEnabled: true,
      remoteQuality: "high",
      screenEnabled: true,
      localStream: {},
      pathLabel: "Direct WebRTC · 30 ms",
    }),
    {
      live: "Live",
      sources: ["Camera", "Mic", "System audio"],
      quality: "High · 720p",
      // The path chip describes the local share; an incoming share owns
      // the stage so the chip stays hidden.
      path: "",
    },
  );
  assert.deepEqual(stageStatusBadges({ callState: "connected" }), {
    live: "",
    sources: [],
    quality: "",
    path: "",
  });
});

test("stage badges surface weak local paths", () => {
  assert.equal(
    stageStatusBadges({
      callState: "streaming",
      localStream: {},
      pathLabel: "WebRTC relay",
      pathQuality: "poor",
    }).path,
    "WebRTC relay · weak",
  );
  assert.equal(
    stageStatusBadges({
      callState: "streaming",
      localStream: {},
      pathLabel: "Direct WebRTC · 32 ms",
      pathQuality: "good",
    }).path,
    "Direct WebRTC · 32 ms",
  );
});

test("stage badges follow the featured feed while both sides share", () => {
  const state = {
    callState: "streaming",
    localStream: {},
    screenEnabled: true,
    quality: "balanced",
    pathLabel: "Direct WebRTC · 30 ms",
    remoteReady: true,
    remoteCameraEnabled: true,
    remoteQuality: "high",
  };
  assert.deepEqual(stageStatusBadges(state, "local"), {
    live: "Sharing",
    sources: ["Screen"],
    quality: "Balanced · 480p",
    path: "Direct WebRTC · 30 ms",
  });
  assert.deepEqual(stageStatusBadges(state, "remote"), {
    live: "Live",
    sources: ["Camera"],
    quality: "High · 720p",
    // The path chip describes the local share and stays hidden while the
    // incoming share owns the stage.
    path: "",
  });
  assert.deepEqual(stageStatusBadges(state), stageStatusBadges(state, "remote"));
  // Featuring the local share keeps describing the local share when no
  // incoming share is live.
  assert.deepEqual(stageStatusBadges({ callState: "streaming", localStream: {} }, "local"), {
    live: "Sharing",
    sources: [],
    quality: "",
    path: "",
  });
});

test("active sharing distinguishes source updates from quality-only changes", () => {
  const state = {
    screenEnabled: true,
    cameraEnabled: false,
    micEnabled: true,
    systemAudioEnabled: false,
  };
  assert.equal(
    shareSourcesChanged(state, {
      screen: true,
      camera: false,
      microphone: true,
      systemAudio: false,
    }),
    false,
  );
  assert.equal(
    shareSourcesChanged(state, {
      screen: true,
      camera: true,
      microphone: true,
      systemAudio: false,
    }),
    true,
  );
});

test("closing a remote media source aborts and detaches its active buffer", () => {
  const calls = [];
  const sourceBuffer = {
    updating: true,
    abort: () => calls.push("abort"),
  };
  const mediaSource = {
    readyState: "open",
    removeSourceBuffer: (buffer) => {
      assert.equal(buffer, sourceBuffer);
      calls.push("remove");
    },
    endOfStream: () => calls.push("end"),
  };

  closeMediaSource(mediaSource, sourceBuffer);

  assert.deepEqual(calls, ["abort", "remove", "end"]);
});

test("compatibility playback keeps only the newest independently decodable segments", () => {
  const queue = [{ sequence: 0 }, { sequence: 1 }, { sequence: 2 }];
  assert.deepEqual(keepNewestMediaItems(queue, 2), [
    { sequence: 1 },
    { sequence: 2 },
  ]);
  assert.deepEqual(queue, [{ sequence: 1 }, { sequence: 2 }]);
});

test("compatibility playback holds only a decoded frame during source handoff", () => {
  assert.equal(
    hasRenderableVideoFrame({
      readyState: 2,
      videoWidth: 1280,
      videoHeight: 720,
    }),
    true,
  );
  assert.equal(
    hasRenderableVideoFrame({
      readyState: 1,
      videoWidth: 1280,
      videoHeight: 720,
    }),
    false,
  );
  assert.equal(
    hasRenderableVideoFrame({ readyState: 4, videoWidth: 0, videoHeight: 0 }),
    false,
  );
});

test("normal startup buffer does not seek playback to a tiny tail", () => {
  assert.deepEqual(
    livePlaybackAdjustment({
      currentTime: 0,
      bufferedStart: 0,
      bufferedEnd: 1,
      force: true,
    }),
    { seekTime: null, playbackRate: 1 },
  );
});

test("large live drift seeks to a safe buffered position", () => {
  assert.deepEqual(
    livePlaybackAdjustment({
      currentTime: 2,
      bufferedStart: 0,
      bufferedEnd: 5,
    }),
    { seekTime: 4.25, playbackRate: 1 },
  );
});

test("moderate drift catches up without a discontinuous seek", () => {
  assert.deepEqual(
    livePlaybackAdjustment({
      currentTime: 3.5,
      bufferedStart: 0,
      bufferedEnd: 5,
    }),
    { seekTime: null, playbackRate: LIVE_EDGE_CATCH_UP_RATE },
  );
});

test("media packet MIME validation uses an explicit essence allow-list", () => {
  assert.equal(
    isAllowedMediaPacketMimeType("video/webm;codecs=vp8,opus"),
    true,
  );
  assert.equal(isAllowedMediaPacketMimeType(" Video/WEBM "), true);
  assert.equal(isAllowedMediaPacketMimeType("image/jpeg"), true);
  assert.equal(isAllowedMediaPacketMimeType("video/mp4"), false);
  assert.equal(isAllowedMediaPacketMimeType("video/webm-malicious"), false);
  assert.equal(isAllowedMediaPacketMimeType("text/html;video/webm"), false);
});
