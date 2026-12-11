import assert from "node:assert/strict";
import test from "node:test";
import {
  grayscaleFrame,
  isPairingLink,
  scanFrameDimensions,
  scanZoomRegion,
} from "./qr.ts";

test("camera frames downscale to the backend scan budget", () => {
  assert.deepEqual(scanFrameDimensions(1280, 720), { width: 480, height: 270 });
  assert.deepEqual(scanFrameDimensions(320, 240), { width: 320, height: 240 });
  assert.deepEqual(scanFrameDimensions(640, 480), { width: 480, height: 360 });
  assert.deepEqual(scanFrameDimensions(10, 10), { width: 21, height: 21 });
});

test("rgba frames convert to base64 luminance", () => {
  const rgba = new Uint8ClampedArray([
    255, 255, 255, 255, // white → 255
    0, 0, 0, 255, // black → 0
    255, 0, 0, 255, // red → 76
  ]);
  const encoded = grayscaleFrame(rgba, 3, 1);
  assert.equal(
    Buffer.from(encoded, "base64").toString("hex"),
    Buffer.from([255, 0, 76]).toString("hex"),
  );
});

test("only contact pairing links pass the scan intake", () => {
  assert.equal(isPairingLink("securecomms://connect?profile=test"), true);
  assert.equal(isPairingLink("  securecomms://connect?profile=a  "), true);
  assert.equal(isPairingLink("https://example.com/connect"), false);
  assert.equal(isPairingLink("securecomms://status?profile=x"), false);
  assert.equal(isPairingLink(""), false);
});

test("scan resize zoom maps centre crops onto the scan budget", () => {
  // At 100% the whole frame downscales into the scan budget.
  const fit = scanZoomRegion(1280, 720, 1);
  assert.deepEqual(fit, {
    sx: 0,
    sy: 0,
    sw: 1280,
    sh: 720,
    dx: 0,
    dy: 0,
    dw: 480,
    dh: 270,
    width: 480,
    height: 270,
  });
  // Above 100% a centred crop is magnified to fill the same budget.
  const magnified = scanZoomRegion(1280, 720, 2);
  assert.deepEqual(
    {
      sx: magnified.sx,
      sy: magnified.sy,
      sw: magnified.sw,
      sh: magnified.sh,
      width: magnified.width,
      height: magnified.height,
    },
    { sx: 320, sy: 180, sw: 640, sh: 360, width: 480, height: 270 },
  );
  // Below 100% a small source shrinks into a smaller frame.
  const shrunk = scanZoomRegion(300, 300, 0.5);
  assert.equal(shrunk.sw, 300);
  assert.equal(shrunk.width, 150);
  assert.equal(shrunk.height, 150);
  // Zoom extremes clamp to the supported 50–300% range.
  const extreme = scanZoomRegion(900, 900, 10);
  assert.equal(extreme.sw, 300);
  const clampedShrink = scanZoomRegion(300, 300, 0.01);
  assert.equal(clampedShrink.width, 150);
});