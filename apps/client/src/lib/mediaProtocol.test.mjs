import assert from "node:assert/strict";
import test from "node:test";
import {
  isSafeNonNegativeInteger,
  MAX_MEDIA_PACKET_ID_CHARS,
  MAX_PACKET_CHUNKS,
  parseMediaControl,
  parseMediaPacket,
} from "./mediaProtocol.ts";

test("media controls accept explicit ordered captions and reject unknown events", () => {
  assert.deepEqual(
    parseMediaControl({
      sessionId: "call-1",
      event: "caption",
      caption: { sequence: 2, text: "Ready", language: "en" },
    }),
    {
      sessionId: "call-1",
      event: "caption",
      caption: { sequence: 2, text: "Ready", language: "en" },
      error: null,
      signal: null,
      state: null,
    },
  );
  assert.deepEqual(
    parseMediaControl({
      sessionId: "call-1",
      event: "signal",
      signal: {
        kind: "candidate",
        candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
    }),
    {
      sessionId: "call-1",
      event: "signal",
      caption: null,
      error: null,
      signal: {
        kind: "candidate",
        sdp: "",
        candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host",
        sdpMid: "0",
        sdpMLineIndex: 0,
      },
      state: null,
    },
  );
  assert.equal(
    parseMediaControl({ sessionId: "call-1", event: "signal" }),
    null,
  );
  assert.equal(
    parseMediaControl({ sessionId: "call-1", event: "future" }),
    null,
  );
  assert.equal(
    parseMediaControl({ sessionId: "call-1", event: "caption" }),
    null,
  );
  assert.equal(parseMediaControl({ sessionId: "", event: "invite" }), null);
});

test("media packet parsing bounds identifiers, chunk geometry, MIME, and numbers", () => {
  const packet = {
    stream: "muxed",
    packetId: "packet-1",
    sessionId: "call-1",
    mimeType: "video/webm;codecs=vp8,opus",
    sequence: 1,
    timestampMs: 10,
    mediaEpoch: 2,
    chunkCount: 2,
    chunkIndex: 1,
    dataBase64: "YQ",
    standalone: true,
  };
  assert.deepEqual(parseMediaPacket(packet), packet);
  assert.deepEqual(parseMediaPacket({ ...packet, mimeType: "image/jpeg" }), {
    ...packet,
    mimeType: "image/jpeg",
  });
  assert.equal(
    parseMediaPacket({
      ...packet,
      packetId: "x".repeat(MAX_MEDIA_PACKET_ID_CHARS + 1),
    }),
    null,
  );
  assert.equal(
    parseMediaPacket({ ...packet, chunkCount: MAX_PACKET_CHUNKS + 1 }),
    null,
  );
  assert.equal(parseMediaPacket({ ...packet, chunkIndex: 2 }), null);
  assert.equal(parseMediaPacket({ ...packet, sequence: -1 }), null);
  assert.equal(parseMediaPacket({ ...packet, mimeType: "text/html" }), null);
});

test("safe non-negative media counters exclude coercion and unsafe integers", () => {
  assert.equal(isSafeNonNegativeInteger(0), true);
  assert.equal(isSafeNonNegativeInteger(Number.MAX_SAFE_INTEGER), true);
  assert.equal(isSafeNonNegativeInteger(-1), false);
  assert.equal(isSafeNonNegativeInteger("1"), false);
  assert.equal(isSafeNonNegativeInteger(Number.MAX_SAFE_INTEGER + 1), false);
});
