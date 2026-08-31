import assert from "node:assert/strict";
import test from "node:test";
import { monotonicNow } from "./monotonicClock.ts";

test("monotonic clock readings are finite and nondecreasing", () => {
  const first = monotonicNow();
  const second = monotonicNow();

  assert.equal(Number.isFinite(first), true);
  assert.equal(Number.isFinite(second), true);
  assert.ok(second >= first);
});
