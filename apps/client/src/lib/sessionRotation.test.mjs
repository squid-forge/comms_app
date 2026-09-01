import assert from "node:assert/strict";
import test from "node:test";
import { sessionProof } from "./sessionProof.ts";
import { rotateSessionPeriodically } from "./sessionRotation.ts";

test("session rotation replaces the proof and follows the server interval", async () => {
  const callbacks = [];
  const delays = [];
  const proof = `proof_${"r".repeat(40)}`;
  const stop = rotateSessionPeriodically({
    rotateSession: async () => ({
      requestProof: proof,
      absoluteLifetimeSeconds: 30 * 24 * 60 * 60,
      rotateAfterSeconds: 120,
    }),
    setTimeoutFn: (callback, delay) => {
      callbacks.push(callback);
      delays.push(delay);
      return callbacks.length;
    },
    clearTimeoutFn: () => {},
  });

  assert.equal(delays[0], 60_000);
  await callbacks[0]();
  assert.equal(sessionProof(), proof);
  assert.equal(delays[1], 120_000);
  stop();
});

test("session rotation retries safely when replacement credentials fail", async () => {
  const callbacks = [];
  const delays = [];
  rotateSessionPeriodically({
    rotateSession: async () => {
      throw new Error("offline");
    },
    setTimeoutFn: (callback, delay) => {
      callbacks.push(callback);
      delays.push(delay);
      return callbacks.length;
    },
    clearTimeoutFn: () => {},
  });

  await callbacks[0]();
  assert.deepEqual(delays, [60_000, 300_000]);
});

test("session rotation rejects malformed timing data", async () => {
  const callbacks = [];
  const delays = [];
  rotateSessionPeriodically({
    rotateSession: async () => ({
      requestProof: `proof_${"x".repeat(40)}`,
      absoluteLifetimeSeconds: 10_000,
      rotateAfterSeconds: Number.NaN,
    }),
    setTimeoutFn: (callback, delay) => {
      callbacks.push(callback);
      delays.push(delay);
      return callbacks.length;
    },
    clearTimeoutFn: () => {},
  });

  await callbacks[0]();
  assert.deepEqual(delays, [60_000, 300_000]);
});

test("session rotation rejects timer values that browsers would overflow", async () => {
  const callbacks = [];
  const delays = [];
  rotateSessionPeriodically({
    rotateSession: async () => ({
      requestProof: `proof_${"x".repeat(40)}`,
      absoluteLifetimeSeconds: 10_000,
      rotateAfterSeconds: Number.MAX_SAFE_INTEGER,
    }),
    setTimeoutFn: (callback, delay) => {
      callbacks.push(callback);
      delays.push(delay);
      return callbacks.length;
    },
    clearTimeoutFn: () => {},
  });

  await callbacks[0]();
  assert.deepEqual(delays, [60_000, 300_000]);
});
