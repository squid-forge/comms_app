import assert from "node:assert/strict";
import test from "node:test";
import { sampleWebRtcStats, webRtcObservation } from "./webrtcStats.ts";

const at = 2_000_000;

const report = [
  {
    type: "candidate-pair",
    id: "pair1",
    state: "succeeded",
    nominated: true,
    localCandidateId: "local1",
    currentRoundTripTime: 0.042,
  },
  {
    type: "local-candidate",
    id: "local1",
    candidateType: "host",
  },
  {
    type: "inbound-rtp",
    kind: "video",
    packetsReceived: 950,
    packetsLost: 50,
  },
];

test("a selected candidate pair yields latency, loss, and route", () => {
  const observation = webRtcObservation(report, at);
  assert.ok(Math.abs((observation?.latencyMs ?? 0) - 42) < 0.001);
  assert.ok(Math.abs((observation?.lossRatio ?? 0) - 0.05) < 0.001);
  assert.equal(observation?.direct, true);
  assert.equal(observation?.failed, false);
  assert.equal(observation?.observedAt, at);
});

test("relay candidate pairs are marked as relayed", () => {
  const relayed = webRtcObservation(
    report.map((entry) =>
      entry.id === "local1" ? { ...entry, candidateType: "relay" } : entry,
    ),
    at,
  );
  assert.equal(relayed?.direct, false);
});

test("browser Map reports use the selected transport pair and sender feedback", () => {
  const selected = { ...report[0], id: "selected", nominated: false,
    remoteCandidateId: "remote", currentRoundTripTime: 0.1 };
  const browserReport = new Map([
    ["pair1", report[0]],
    ["selected", selected],
    ["local1", report[1]],
    ["remote", { id: "remote", type: "remote-candidate", candidateType: "relay" }],
    ["transport", { type: "transport", selectedCandidatePairId: "selected" }],
    ["feedback", { type: "remote-inbound-rtp", kind: "video", fractionLost: 0.15 }],
  ]);
  const observation = webRtcObservation(browserReport, at);
  assert.equal(observation?.latencyMs, 100);
  assert.equal(observation?.direct, false);
  assert.equal(observation?.lossRatio, 0.15);
});

test("reports without a selected pair are ignored", () => {
  assert.equal(
    webRtcObservation(
      [{ type: "candidate-pair", id: "p", state: "in-progress" }],
      at,
    ),
    null,
  );
  assert.equal(webRtcObservation([], at), null);
});

test("non-numeric stats fields never poison the observation", () => {
  const broken = webRtcObservation(
    [
      {
        type: "candidate-pair",
        id: "pair1",
        state: "succeeded",
        localCandidateId: "gone",
        currentRoundTripTime: "slow",
      },
    ],
    at,
  );
  assert.equal(broken?.latencyMs, 0);
  assert.equal(broken?.lossRatio, 0);
  assert.equal(broken?.direct, undefined);
});

test("sampling tolerates connections without getStats", async () => {
  assert.equal(await sampleWebRtcStats({}, at), null);
  assert.equal(
    await sampleWebRtcStats({ getStats: () => Promise.reject(new Error("x")) }, at),
    null,
  );
  const sampled = await sampleWebRtcStats({ getStats: () => report }, at);
  assert.equal(sampled?.kind, "webrtc");
});

test("byte counters prefer the candidate pair and fall back to other stats", () => {
  // Candidate-pair counters win when the runtime reports them.
  const pairFirst = webRtcObservation(
    report.map((entry) =>
      entry.id === "pair1"
        ? { ...entry, bytesSent: 1_000, bytesReceived: 500 }
        : entry,
    ),
    at,
  );
  assert.equal(pairFirst?.bytesSent, 1_000);
  assert.equal(pairFirst?.bytesReceived, 500);

  // Without pair counters the transport totals count.
  const transportNext = webRtcObservation(
    [...report, { type: "transport", bytesSent: 4_000, bytesReceived: 2_000 }],
    at,
  );
  assert.equal(transportNext?.bytesSent, 4_000);
  assert.equal(transportNext?.bytesReceived, 2_000);

  // RTP stream sums are the last resort when only the streams report bytes.
  const streamSums = webRtcObservation(
    [
      ...report,
      { type: "outbound-rtp", kind: "video", bytesSent: 700 },
      { type: "outbound-rtp", kind: "audio", bytesSent: 300 },
      { type: "inbound-rtp", kind: "audio", bytesReceived: 150 },
    ],
    at,
  );
  assert.equal(streamSums?.bytesSent, 1_000);
  assert.equal(streamSums?.bytesReceived, 150);

  // Reports without any byte counters omit the fields entirely.
  const withoutBytes = webRtcObservation(report, at);
  assert.equal("bytesSent" in (withoutBytes ?? {}), false);
  assert.equal("bytesReceived" in (withoutBytes ?? {}), false);
});
