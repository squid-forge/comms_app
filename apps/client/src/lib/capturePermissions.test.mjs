import assert from "node:assert/strict";
import test from "node:test";
import {
  browserCaptureCapabilities,
  openScreenCapture,
  queryUserCapturePermissions,
} from "../platform/capture.ts";

test("capture capability detection tolerates a missing mediaDevices API", () => {
  assert.deepEqual(browserCaptureCapabilities(null), {
    screen: false,
    camera: false,
    microphone: false,
    systemAudio: false,
    nativeScreenFrames: false,
  });
});

test("capture permission pre-flight reports each requested source", async () => {
  const queried = [];
  const result = await queryUserCapturePermissions(
    { camera: true, microphone: true },
    {
      query: async ({ name }) => {
        queried.push(name);
        return { state: name === "camera" ? "denied" : "granted" };
      },
    },
  );
  assert.deepEqual(queried, ["camera", "microphone"]);
  assert.deepEqual(result, { camera: "denied", microphone: "granted" });
});

test("capture permission pre-flight degrades safely when unsupported", async () => {
  const result = await queryUserCapturePermissions(
    { camera: true, microphone: false },
    { query: async () => Promise.reject(new TypeError("unsupported")) },
  );
  assert.deepEqual(result, {
    camera: "unsupported",
    microphone: "unsupported",
  });
});

test("screen capture invokes the user-agent picker synchronously", async () => {
  let invoked = false;
  const stream = { id: "screen-stream" };
  const request = openScreenCapture(
    { audio: false },
    {
      getDisplayMedia: (options) => {
        invoked = true;
        assert.equal(options.video, true);
        assert.equal(options.audio, false);
        return Promise.resolve(stream);
      },
    },
  );

  assert.equal(invoked, true, "the click activation must not cross an await");
  assert.equal(await request, stream);
});
