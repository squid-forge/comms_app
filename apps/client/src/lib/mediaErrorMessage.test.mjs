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
    /system picker.*browser permissions/u,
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
    /Android screen sharing was not authorized/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture request failed: NotAllowedError: permission denied",
      "web",
    ),
    /browser picker.*each request/u,
  );
  assert.match(
    mediaErrorMessage("receiver could not display a screen frame"),
    /Restart the stream.*receiving browser or OS WebView/u,
  );
  assert.match(mediaErrorMessage("peer unavailable"), /peer is unavailable/u);
  assert.match(mediaErrorMessage("route congested"), /restarting/u);
  assert.match(
    mediaErrorMessage("Unable to open PipeWire portal"),
    /browser.*permissions.*desktop screen picker/u,
  );
  assert.match(
    mediaErrorMessage("PipeWire portal failed: reason not-negotiated (-4)"),
    /Screen sharing could not start/u,
  );
  assert.match(
    mediaErrorMessage(
      "screen capture was authorized, but the embedded WebView produced no video frames",
      "linux",
    ),
    /Screen capture produced no frames.*browser or OS WebView/u,
  );
  assert.match(
    mediaErrorMessage("receiver could not decode shared media", "linux"),
    /Screen-only sharing uses JPEG frames/u,
  );
  assert.match(
    mediaErrorMessage("VP8/Opus WebM recording is unavailable", "linux"),
    /browser or OS WebView.*VP8\/Opus WebM/u,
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
