import assert from "node:assert/strict";
import test from "node:test";
import { mediaErrorMessage } from "./mediaErrorMessage.ts";

test("media errors become actionable messages without exposing raw details", () => {
  assert.match(mediaErrorMessage("NotAllowedError"), /permission was denied/u);
  assert.match(
    mediaErrorMessage(
      "screen capture request failed: NotAllowedError: permission denied",
      "linux",
    ),
    /system picker.*desktop-doctor/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture request failed: NotAllowedError: permission denied",
      "macos",
    ),
    /System Settings.*Screen Recording/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture request failed: NotAllowedError: permission denied",
      "windows",
    ),
    /Windows.*organization policy/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture request failed: NotAllowedError: permission denied",
      "android",
    ),
    /not supported on Android/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture request failed: NotAllowedError: permission denied",
      "web",
    ),
    /browser picker.*each request/u,
  );
  assert.match(mediaErrorMessage("peer unavailable"), /peer is unavailable/u);
  assert.match(mediaErrorMessage("route congested"), /restarting/u);
  assert.match(
    mediaErrorMessage("Unable to open PipeWire portal"),
    /portal, PipeWire service, and GStreamer/u,
  );
  assert.match(
    mediaErrorMessage(
      "native PipeWire pipeline failed: reason not-negotiated (-4)",
    ),
    /NVIDIA-compatible CPU-copy path/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture was authorized, but the embedded WebView produced no video frames",
      "linux",
    ),
    /native screen-only path/u,
  );
  assert.match(
    mediaErrorMessage("receiver could not decode shared media", "linux"),
    /native frame path.*does not depend on WebM/u,
  );
  assert.match(
    mediaErrorMessage("VP8/Opus WebM recording is unavailable", "linux"),
    /GStreamer base and good plugin sets/u,
  );
  assert.match(
    mediaErrorMessage("VP8/Opus WebM recording is unavailable", "macos"),
    /OS WebView.*VP8\/Opus WebM/u,
  );
  assert.match(
    mediaErrorMessage("secret internal failure"),
    /could not continue/u,
  );
  assert.equal(
    mediaErrorMessage("secret internal failure").includes("secret"),
    false,
  );
});
