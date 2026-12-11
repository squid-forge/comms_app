import assert from "node:assert/strict";
import test from "node:test";
import {
  WebRtcFallbackPolicy,
  answerSignal,
  candidateSignal,
  isTerminalConnectionState,
  offerSignal,
  parseMediaSignal,
} from "./webrtcSignal.ts";

test("negotiation messages round-trip through the media control shape", () => {
  const offer = offerSignal("v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\n");
  assert.equal(parseMediaSignal({ ...offer })?.sdp, offer.sdp);
  const answer = answerSignal("v=0\r\n");
  assert.equal(parseMediaSignal({ ...answer })?.kind, "answer");
  const candidate = candidateSignal({
    candidate: "candidate:1 1 udp 1 192.168.1.4 5000 typ host",
    sdpMid: "0",
    sdpMLineIndex: 2,
  });
  assert.deepEqual(parseMediaSignal({ ...candidate }), candidate);
});

test("candidate messages are dropped without a candidate line", () => {
  assert.equal(candidateSignal({ candidate: "  " }), null);
  assert.equal(parseMediaSignal({ kind: "candidate", candidate: "" }), null);
  assert.equal(parseMediaSignal({ kind: "offer", sdp: "" }), null);
});

test("oversized or malformed signals never reach the peer connection", () => {
  assert.equal(parseMediaSignal(null), null);
  assert.equal(parseMediaSignal({ kind: "restart" }), null);
  assert.equal(
    parseMediaSignal({ kind: "offer", sdp: "x".repeat(12_289) }),
    null,
  );
  assert.equal(
    parseMediaSignal({
      kind: "candidate",
      candidate: "y".repeat(1025),
      sdpMid: "0",
    }),
    null,
  );
});

test("fallback policy gives the connection one deadline to succeed", async () => {
  const failures = [];
  const policy = new WebRtcFallbackPolicy(() => failures.push(1), 20);
  policy.arm();
  policy.connectionStateChanged("connected");
  assert.equal(policy.wasSettled, true);
  assert.equal(failures.length, 0);
  policy.stop();

  const retry = [];
  const impatient = new WebRtcFallbackPolicy(() => retry.push(1), 5);
  impatient.connectionStateChanged("failed");
  assert.equal(retry.length, 1);
  impatient.giveUp();
  assert.equal(retry.length, 1);

  const waiting = [];
  const patient = new WebRtcFallbackPolicy(() => waiting.push(1), 5);
  patient.connectionStateChanged("disconnected");
  patient.connectionStateChanged("disconnected");
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(waiting.length, 1);
  patient.stop();
});

test("a connection that dies after succeeding still falls back once", () => {
  const fallbacks = [];
  const policy = new WebRtcFallbackPolicy(() => fallbacks.push(1), 20);
  policy.connectionStateChanged("connected");
  policy.connectionStateChanged("failed");
  assert.equal(fallbacks.length, 1);
  policy.connectionStateChanged("closed");
  assert.equal(fallbacks.length, 1);
  policy.stop();
});

test("a deliberate stop never reports a fallback", () => {
  const fallbacks = [];
  const policy = new WebRtcFallbackPolicy(() => fallbacks.push(1), 20);
  policy.connectionStateChanged("connected");
  policy.stop();
  policy.connectionStateChanged("closed");
  assert.equal(fallbacks.length, 0);
});

test("a mid-session blip recovers without shifting when reconnected in time", async () => {
  const fallbacks = [];
  const policy = new WebRtcFallbackPolicy(() => fallbacks.push(1), 15);
  policy.connectionStateChanged("connected");
  policy.connectionStateChanged("disconnected");
  policy.connectionStateChanged("connected");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fallbacks.length, 0);
  policy.stop();
});

test("terminal states are distinct from recoverable disconnects", () => {
  assert.equal(isTerminalConnectionState("failed"), true);
  assert.equal(isTerminalConnectionState("closed"), true);
  assert.equal(isTerminalConnectionState("disconnected"), false);
  assert.equal(isTerminalConnectionState("connecting"), false);
});