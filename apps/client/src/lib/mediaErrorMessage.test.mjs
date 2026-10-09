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
    /Screen sharing was not authorized on Android/u,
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
    /Restart sharing.*Android System WebView.*their device/u,
  );
  assert.match(mediaErrorMessage("peer unavailable"), /contact is unavailable/u);
  assert.match(mediaErrorMessage("route congested"), /Restarting/u);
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
    /Screen sharing has no video.*browser or Android System WebView/u,
  );
  assert.match(
    mediaErrorMessage("receiver could not decode shared media", "linux"),
    /sharing only the screen, without camera or audio/u,
  );
  assert.match(
    mediaErrorMessage("VP8/Opus WebM recording is unavailable", "linux"),
    /cannot record.*video format.*browser or Android System WebView/u,
  );
  assert.match(
    mediaErrorMessage("VP8/Opus WebM recording is unavailable", "macos"),
    /cannot record.*video format.*Android System WebView/u,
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
