import assert from "node:assert/strict";
import test from "node:test";
import { SyncPolicy } from "./syncPolicy.ts";

test("visible paired clients synchronize on the periodic interval", async () => {
  let now = 0;
  const reasons = [];
  const policy = new SyncPolicy({
    sync: async (reason) => {
      reasons.push(reason);
      return true;
    },
    isVisible: () => true,
    hasPeer: () => true,
    now: () => now,
    periodicMs: 30,
    staleMs: 300,
  });

  now = 29;
  assert.equal(await policy.poll(), false);
  now = 30;
  assert.equal(await policy.poll(), true);
  assert.deepEqual(reasons, ["periodic"]);
});

test("hidden clients still perform a stale check", async () => {
  let now = 0;
  const reasons = [];
  const policy = new SyncPolicy({
    sync: (reason) => {
      reasons.push(reason);
      return true;
    },
    isVisible: () => false,
    hasPeer: () => true,
    now: () => now,
    periodicMs: 30,
    staleMs: 300,
  });

  now = 300;
  assert.equal(await policy.poll(), true);
  assert.deepEqual(reasons, ["stale"]);
});

test("failures apply bounded backoff before another check", async () => {
  let now = 0;
  let attempts = 0;
  const policy = new SyncPolicy({
    sync: () => {
      attempts += 1;
      return false;
    },
    isVisible: () => true,
    hasPeer: () => true,
    now: () => now,
    periodicMs: 30,
    staleMs: 300,
  });

  now = 30;
  assert.equal(await policy.poll(), false);
  now = 59;
  assert.equal(await policy.poll(), false);
  now = 60;
  assert.equal(await policy.poll(), false);
  assert.equal(attempts, 2);
});

test("visibility regain requests an immediate synchronization", async () => {
  let visible = false;
  const reasons = [];
  const policy = new SyncPolicy({
    sync: (reason) => {
      reasons.push(reason);
      return true;
    },
    isVisible: () => visible,
    hasPeer: () => false,
  });

  assert.equal(await policy.visibilityChanged(), false);
  visible = true;
  assert.equal(await policy.visibilityChanged(), true);
  assert.deepEqual(reasons, ["visibility"]);
});
