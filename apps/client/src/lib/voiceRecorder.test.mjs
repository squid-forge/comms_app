import assert from "node:assert/strict";
import test from "node:test";
import {
  audioFileExtension,
  formatClipDuration,
  pickAudioMimeType,
  VoiceRecorder,
} from "./voiceRecorder.ts";

test("pickAudioMimeType prefers the opus webm container when supported", () => {
  const supported = (mime) => mime === "audio/webm;codecs=opus";
  assert.equal(pickAudioMimeType(supported), "audio/webm;codecs=opus");
});

test("pickAudioMimeType falls through candidates to the first supported one", () => {
  const supported = (mime) => mime === "audio/mp4";
  assert.equal(pickAudioMimeType(supported), "audio/mp4");
});

test("pickAudioMimeType returns an empty string when nothing is supported", () => {
  assert.equal(
    pickAudioMimeType(() => false),
    "",
  );
});

test("audioFileExtension maps common audio mime types", () => {
  assert.equal(audioFileExtension("audio/webm;codecs=opus"), "webm");
  assert.equal(audioFileExtension("audio/mp4"), "m4a");
  assert.equal(audioFileExtension("audio/ogg;codecs=opus"), "ogg");
  assert.equal(audioFileExtension("audio/mpeg"), "mp3");
  assert.equal(audioFileExtension("audio/x-unknown"), "audio");
});

test("formatClipDuration renders minutes and zero-padded seconds", () => {
  assert.equal(formatClipDuration(0), "0:00");
  assert.equal(formatClipDuration(5999), "0:05");
  assert.equal(formatClipDuration(65000), "1:05");
  assert.equal(formatClipDuration(-100), "0:00");
});

test("VoiceRecorder releases the microphone when construction fails", async (t) => {
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  const originalMediaRecorder = Object.getOwnPropertyDescriptor(
    globalThis,
    "MediaRecorder",
  );
  t.after(() => {
    restoreGlobal("navigator", originalNavigator);
    restoreGlobal("MediaRecorder", originalMediaRecorder);
  });

  let stopCalls = 0;
  const stream = {
    getTracks: () => [{ stop: () => (stopCalls += 1) }],
  };
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => stream,
      },
    },
  });
  class FailingMediaRecorder {
    static isTypeSupported() {
      return true;
    }

    constructor() {
      throw new Error("recorder construction failed");
    }
  }
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: FailingMediaRecorder,
  });

  const recorder = new VoiceRecorder();
  await assert.rejects(recorder.start(), /recorder construction failed/);
  assert.equal(stopCalls, 1);
  assert.equal(recorder.active, false);
});

test("VoiceRecorder reports unsupported capture without getUserMedia", async (t) => {
  const originalNavigator = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  const originalMediaRecorder = Object.getOwnPropertyDescriptor(
    globalThis,
    "MediaRecorder",
  );
  t.after(() => {
    restoreGlobal("navigator", originalNavigator);
    restoreGlobal("MediaRecorder", originalMediaRecorder);
  });

  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {},
  });
  Object.defineProperty(globalThis, "MediaRecorder", {
    configurable: true,
    value: class {},
  });

  await assert.rejects(
    new VoiceRecorder().start(),
    /Audio recording is not supported/,
  );
});

function restoreGlobal(name, descriptor) {
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete globalThis[name];
}
