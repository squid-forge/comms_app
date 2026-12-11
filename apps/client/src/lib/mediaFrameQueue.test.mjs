import assert from "node:assert/strict";
import test from "node:test";
import {
  MediaFrameQueue,
  mediaFrameClass,
} from "./mediaFrameQueue.ts";

function item(sequence, frameClass) {
  return { sequence, mediaEpoch: 1, frameClass, payload: `p${sequence}` };
}

function drain(queue) {
  const taken = [];
  for (;;) {
    const next = queue.take();
    if (next) taken.push(String(next.payload));
    else return taken;
  }
}

test("frame classes separate complete pictures from refinements and streams", () => {
  assert.equal(mediaFrameClass("image/jpeg", false, true), "full");
  assert.equal(mediaFrameClass("image/jpeg", true, true), "full");
  assert.equal(mediaFrameClass("image/jpeg", false, false), "delta");
  assert.equal(mediaFrameClass("video/webm;codecs=vp8", true, false), "segment");
  assert.equal(mediaFrameClass("video/webm", false, false), "stream");
});

test("a newer complete picture supersedes older queued frames", () => {
  const queue = new MediaFrameQueue(4);
  queue.push(item(1, "delta"));
  queue.push(item(2, "delta"));
  const result = queue.push(item(3, "full"));
  assert.equal(result.dropped, 2);
  assert.equal(result.streamRestartRequired, false);
  queue.push(item(4, "delta"));
  assert.deepEqual(drain(queue), ["p3", "p4"]);
});

test("a complete picture supersedes older complete pictures too", () => {
  const queue = new MediaFrameQueue(4);
  assert.equal(queue.push(item(1, "full")).dropped, 0);
  assert.equal(queue.push(item(2, "full")).dropped, 1);
  assert.equal(queue.push(item(3, "full")).dropped, 1);
  assert.deepEqual(drain(queue), ["p3"]);
});

test("a refinement shadowed by a newer picture is dropped on arrival", () => {
  const queue = new MediaFrameQueue(4);
  queue.push(item(3, "full"));
  const shadowed = queue.push(item(2, "delta"));
  assert.equal(shadowed.dropped, 1);
  assert.deepEqual(drain(queue), ["p3"]);
});

test("newer refinements wait behind the complete picture", () => {
  const queue = new MediaFrameQueue(4);
  queue.push(item(1, "full"));
  queue.push(item(2, "delta"));
  queue.push(item(3, "delta"));
  assert.deepEqual(drain(queue), ["p1", "p2", "p3"]);
});

test("overflow drops stale refinements before complete pictures", () => {
  const queue = new MediaFrameQueue(2);
  queue.push(item(1, "delta"));
  queue.push(item(2, "delta"));
  queue.push(item(3, "delta"));
  assert.equal(queue.size, 2);
  assert.deepEqual(drain(queue), ["p2", "p3"]);
});

test("standalone segments keep every clip within capacity", () => {
  const queue = new MediaFrameQueue(3);
  queue.push(item(1, "segment"));
  queue.push(item(2, "segment"));
  queue.push(item(3, "segment"));
  assert.deepEqual(drain(queue), ["p1", "p2", "p3"]);
  queue.push(item(4, "segment"));
  queue.push(item(5, "segment"));
  queue.push(item(6, "segment"));
  const overflow = queue.push(item(7, "segment"));
  assert.equal(overflow.dropped, 1);
  assert.deepEqual(drain(queue), ["p5", "p6", "p7"]);
});

test("continuous stream slices keep strict order and report overflow", () => {
  const queue = new MediaFrameQueue(2);
  assert.equal(queue.push(item(1, "stream")).streamRestartRequired, false);
  assert.equal(queue.push(item(2, "stream")).streamRestartRequired, false);
  const overflow = queue.push(item(3, "stream"));
  assert.equal(overflow.streamRestartRequired, true);
  assert.equal(overflow.dropped, 0);
  assert.deepEqual(drain(queue), ["p1", "p2", "p3"]);
});

test("stream slices survive picture supersession", () => {
  const queue = new MediaFrameQueue(4);
  queue.push(item(1, "stream"));
  queue.push(item(2, "full"));
  assert.deepEqual(drain(queue), ["p1", "p2"]);
});