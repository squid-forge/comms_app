import assert from "node:assert/strict";
import test from "node:test";
import {
  LIVE_EDGE_CATCH_UP_RATE,
  callMediaSummary,
  closeMediaSource,
  isAllowedMediaPacketMimeType,
  keepNewestMediaItems,
  livePlaybackAdjustment,
  mediaQueueExceeded,
  shareSourcesChanged,
  takeOldestMediaItem,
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

test("continuous media chunks leave the queue in capture order", () => {
  const queue = [{ sequence: 0 }, { sequence: 1 }, { sequence: 2 }];
  assert.equal(takeOldestMediaItem(queue).sequence, 0);
  assert.equal(takeOldestMediaItem(queue).sequence, 1);
  assert.deepEqual(queue, [{ sequence: 2 }]);
});

test("continuous media congestion is detected before chunks are discarded", () => {
  assert.equal(mediaQueueExceeded(2, 2), false);
  assert.equal(mediaQueueExceeded(3, 2), true);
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
