import assert from "node:assert/strict";
import test from "node:test";
import {
  encodeProgressiveFrameJpeg,
  isProgressiveFrameJpeg,
  parseProgressiveFrameJpeg,
} from "./progressiveFrame.ts";

const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
const descriptor = {
  frameId: 7,
  canvasWidth: 1280,
  canvasHeight: 720,
  atlasWidth: 320,
  atlasHeight: 180,
  reset: true,
  patches: [
    {
      segmentId: 42,
      sourceX: 0,
      sourceY: 0,
      sourceWidth: 320,
      sourceHeight: 180,
      destinationX: 0,
      destinationY: 0,
      destinationWidth: 1280,
      destinationHeight: 720,
    },
  ],
};

test("progressive JPEG descriptors round-trip with bounded patch geometry", () => {
  const encoded = encodeProgressiveFrameJpeg(jpeg, descriptor);
  const parsed = parseProgressiveFrameJpeg(encoded);

  assert.equal(isProgressiveFrameJpeg(encoded), true);
  assert.deepEqual(
    {
      ...parsed,
      jpegBytes: undefined,
    },
    { ...descriptor, jpegBytes: undefined },
  );
  assert.deepEqual(Array.from(encoded.slice(-2)), [0xff, 0xd9]);
});

test("ordinary JPEGs and malformed or out-of-bounds descriptors are rejected", () => {
  assert.equal(isProgressiveFrameJpeg(jpeg), false);
  assert.equal(parseProgressiveFrameJpeg(jpeg), null);
  assert.throws(() =>
    encodeProgressiveFrameJpeg(jpeg, {
      ...descriptor,
      patches: [
        {
          ...descriptor.patches[0],
          sourceX: 319,
          sourceWidth: 2,
        },
      ],
    }),
  );

  const truncated = encodeProgressiveFrameJpeg(jpeg, descriptor).slice(0, 18);
  assert.equal(parseProgressiveFrameJpeg(truncated), null);
});
