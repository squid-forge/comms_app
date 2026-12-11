import assert from "node:assert/strict";
import test from "node:test";
import {
  adaptiveRecorderBitrates,
  emptyRemoteShareView,
  mediaQualityProfile,
  remoteShareView,
  selectMediaRecorderMimeType,
} from "./mediaProfiles.ts";

test("media recording prefers the protocol codec and accepts generic WebM fallback", () => {
  const original = globalThis.MediaRecorder;
  try {
    globalThis.MediaRecorder = class MediaRecorder {
      static isTypeSupported(mimeType) {
        return mimeType === "video/webm";
      }
    };
    assert.equal(selectMediaRecorderMimeType(), "video/webm");

    globalThis.MediaRecorder = class MediaRecorder {
      static isTypeSupported(mimeType) {
        return mimeType === "video/webm;codecs=vp8,opus";
      }
    };
    assert.equal(selectMediaRecorderMimeType(), "video/webm;codecs=vp8,opus");
  } finally {
    globalThis.MediaRecorder = original;
  }
});

test("media quality profiles fall back to bounded protocol defaults", () => {
  assert.deepEqual(mediaQualityProfile(undefined, "high"), {
    quality: "high",
    resolution: "720p",
    width: 1280,
    height: 720,
    fps: 24,
    videoBitrate: 220_000,
    audioBitrate: 24_000,
  });
  assert.equal(
    mediaQualityProfile(
      [
        {
          quality: "balanced",
          resolution: "480p",
          width: 0,
          height: 0,
          fps: 0,
          videoBitrate: 0,
          audioBitrate: 0,
        },
      ],
      "unknown",
    ).width,
    854,
  );
});

test("adaptive recorder bitrate preserves quality until congestion requires compression", () => {
  const profile = mediaQualityProfile(undefined, "balanced");
  assert.deepEqual(adaptiveRecorderBitrates(profile, 0), {
    videoBitsPerSecond: 96_000,
    audioBitsPerSecond: 24_000,
    pressure: 0,
  });
  assert.deepEqual(adaptiveRecorderBitrates(profile, 0.6), {
    videoBitsPerSecond: 67_000,
    audioBitsPerSecond: 24_000,
    pressure: 0.6,
  });
  assert.deepEqual(adaptiveRecorderBitrates(profile, 2), {
    videoBitsPerSecond: 48_000,
    audioBitsPerSecond: 24_000,
    pressure: 1,
  });
  assert.deepEqual(adaptiveRecorderBitrates(profile, Number.NaN), {
    videoBitsPerSecond: 96_000,
    audioBitsPerSecond: 24_000,
    pressure: 0,
  });
});

test("remote share metadata is bounded before entering UI state", () => {
  assert.deepEqual(
    remoteShareView({
      video: {
        quality: "high",
        feeds: { screen: true, camera: false },
      },
      audio: { microphoneEnabled: true, systemAudioEnabled: false },
      connection: "relay",
    }),
    {
      remoteScreenEnabled: true,
      remoteCameraEnabled: false,
      remoteMicEnabled: true,
      remoteSystemAudioEnabled: false,
      remoteQuality: "high",
      remoteConnection: "relay",
    },
  );
  assert.deepEqual(remoteShareView({ video: { quality: "extreme" } }), {
    ...emptyRemoteShareView(),
  });
  assert.equal(
    remoteShareView({ connection: "mystery" }).remoteConnection,
    "",
  );
});
