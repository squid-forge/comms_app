import assert from "node:assert/strict";
import test from "node:test";
import {
  SHIFT_COOLDOWN_MS,
  assessStreamPath,
  classifyPathLatency,
  pathStatusLabel,
  rankStreamPaths,
  shouldShiftPath,
} from "./streamPath.ts";

const at = 1_000_000;

test("latency classification marks clean links good and slow links poor", () => {
  assert.equal(classifyPathLatency(20), "good");
  assert.equal(classifyPathLatency(150), "good");
  assert.equal(classifyPathLatency(300), "fair");
  assert.equal(classifyPathLatency(900), "poor");
  assert.equal(classifyPathLatency(Number.NaN), "unknown");
});

test("ranking lists the best-measured path first and keeps ties stable", () => {
  const ranked = rankStreamPaths(
    [
      { kind: "app", latencyMs: 220, observedAt: at },
      { kind: "webrtc", latencyMs: 40, observedAt: at },
    ],
    at,
  );
  assert.equal(ranked[0]?.kind, "webrtc");
  assert.equal(ranked[0]?.quality, "good");
  assert.equal(ranked[1]?.kind, "app");
  assert.ok(
    (ranked[1]?.score ?? 0) < (ranked[0]?.score ?? 0),
    "the slower path must rank below the faster one",
  );

  const tied = rankStreamPaths(
    [
      { kind: "app", latencyMs: 40, observedAt: at },
      { kind: "webrtc", latencyMs: 40, observedAt: at },
    ],
    at,
  );
  assert.equal(tied[0]?.kind, "webrtc");
});

test("failing paths sink to the bottom with an explanatory reason", () => {
  const ranked = rankStreamPaths(
    [
      { kind: "webrtc", latencyMs: 30, observedAt: at, failed: true },
      { kind: "app", latencyMs: 400, observedAt: at },
    ],
    at,
  );
  assert.equal(ranked[0]?.kind, "app");
  assert.equal(ranked.at(-1)?.kind, "webrtc");
  assert.equal(ranked.at(-1)?.failed, true);
  assert.ok(ranked.at(-1)?.reasons.includes("failing"));
});

test("stale measurements lose to fresh ones", () => {
  const ranked = rankStreamPaths(
    [
      { kind: "webrtc", latencyMs: 10, observedAt: at - 60_000 },
      { kind: "app", latencyMs: 250, observedAt: at },
    ],
    at,
  );
  assert.equal(ranked[0]?.kind, "app");
  assert.equal(ranked[1]?.stale, true);
  assert.equal(assessStreamPath(undefined, at).quality, "unknown");
});

test("shift policy moves off a failing path immediately when an alternative is healthy", () => {
  const ranked = rankStreamPaths(
    [
      { kind: "webrtc", latencyMs: 30, observedAt: at, failed: true },
      { kind: "app", latencyMs: 120, observedAt: at },
    ],
    at,
  );
  const decision = shouldShiftPath({ current: "webrtc", ranked, now: at });
  assert.equal(decision.shift, true);
  assert.match(decision.reason, /failing/);
});

test("a failing path can shift to an unmeasured fallback", () => {
  const ranked = rankStreamPaths(
    [{ kind: "webrtc", latencyMs: 30, observedAt: at, failed: true }],
    at,
  );
  const decision = shouldShiftPath({ current: "webrtc", ranked, now: at });
  assert.equal(decision.shift, true);
  assert.match(decision.reason, /App stream/);
});

test("shift policy demands a clearly better alternative and respects cooldown", () => {
  // Poor but the alternative is barely better: keep the current path.
  const close = rankStreamPaths(
    [
      { kind: "webrtc", latencyMs: 500, observedAt: at },
      { kind: "app", latencyMs: 460, observedAt: at },
    ],
    at,
  );
  assert.equal(
    shouldShiftPath({ current: "webrtc", ranked: close, now: at }).shift,
    false,
  );

  // Clearly better alternative: shift.
  const better = rankStreamPaths(
    [
      { kind: "webrtc", latencyMs: 900, observedAt: at },
      { kind: "app", latencyMs: 60, observedAt: at },
    ],
    at,
  );
  const decision = shouldShiftPath({ current: "webrtc", ranked: better, now: at });
  assert.equal(decision.shift, true);

  // Same decision inside the cooldown window is held back.
  const cooled = shouldShiftPath({
    current: "webrtc",
    ranked: better,
    lastShiftAt: at - SHIFT_COOLDOWN_MS + 1,
    now: at,
  });
  assert.equal(cooled.shift, false);
  assert.match(cooled.reason, /recently shifted/);

  // A healthy active path is never abandoned.
  const healthy = rankStreamPaths(
    [
      { kind: "webrtc", latencyMs: 30, observedAt: at },
      { kind: "app", latencyMs: 35, observedAt: at },
    ],
    at,
  );
  assert.equal(
    shouldShiftPath({ current: "webrtc", ranked: healthy, now: at }).shift,
    false,
  );
});

test("status labels surface latency and weak paths", () => {
  const good = assessStreamPath(
    { kind: "webrtc", latencyMs: 42, observedAt: at, direct: true },
    at,
  );
  assert.equal(pathStatusLabel(good), "Direct WebRTC · 42 ms");
  const relayed = assessStreamPath(
    { kind: "webrtc", latencyMs: 42, observedAt: at, direct: false },
    at,
  );
  assert.equal(pathStatusLabel(relayed), "WebRTC relay · 42 ms");
  const weak = assessStreamPath(
    { kind: "app", latencyMs: 820, observedAt: at },
    at,
  );
  assert.equal(pathStatusLabel(weak), "App stream · 820 ms · weak");
  const dead = assessStreamPath(
    { kind: "webrtc", latencyMs: 42, observedAt: at, failed: true },
    at,
  );
  assert.equal(pathStatusLabel(dead), "WebRTC · failing");
});