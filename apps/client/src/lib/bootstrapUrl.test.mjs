import assert from "node:assert/strict";
import test from "node:test";
import { settleWithin } from "./bootstrapDeadline.ts";
import { isLoopbackBackendUrl } from "./bootstrapUrl.ts";

test("native bootstrap accepts authenticated app URLs on loopback HTTP", () => {
  assert.equal(
    isLoopbackBackendUrl(
      "http://127.0.0.1:9311/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android",
    ),
    true,
  );
  assert.equal(
    isLoopbackBackendUrl(
      "http://[::1]:9311/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android",
    ),
    true,
  );
});

test("native bootstrap rejects remote, ambiguous, or non-app URLs", () => {
  for (const value of [
    "https://127.0.0.1:9311/app",
    "http://localhost:9311/app",
    "http://127.1:9311/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android",
    "http://127.0.0.1.example/app",
    "http://example.test/app",
    "http://user@127.0.0.1/app",
    "http://127.0.0.1:9311/health",
    "http://127.0.0.1/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android",
    "http://127.0.0.1:0/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android",
    "http://127.0.0.1:9311/bootstrap",
    "http://127.0.0.1:9311/bootstrap#grant=short&runtime=tauri-android",
    "http://127.0.0.1:9311/bootstrap?grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456#runtime=tauri-android",
    "http://127.0.0.1:9311/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android&extra=value",
    "http://127.0.0.1:9311/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&grant=bootstrap_duplicate12345678901234567890&runtime=tauri-android",
    "http://127.0.0.1:9311/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-desktop",
    "http://127.0.0.1:9311/bootstrap#unexpected",
    "not a URL",
  ]) {
    assert.equal(isLoopbackBackendUrl(value), false, value);
  }
});

test("deadline timers are cleared when an operation rejects", async (context) => {
  const originalClearTimeout = globalThis.clearTimeout;
  const cleared = [];
  context.mock.method(globalThis, "clearTimeout", (timer) => {
    cleared.push(timer);
    originalClearTimeout(timer);
  });

  await assert.rejects(
    settleWithin(Promise.reject(new Error("failed")), 60_000),
    /failed/,
  );
  assert.equal(cleared.length, 1);
});

test("native bootstrap operations cannot outlive their remaining deadline", async () => {
  assert.deepEqual(await settleWithin(Promise.resolve("ready"), 100), {
    timedOut: false,
    value: "ready",
  });
  assert.deepEqual(await settleWithin(new Promise(() => {}), 1), {
    timedOut: true,
  });
  assert.deepEqual(await settleWithin(Promise.resolve("late"), 0), {
    timedOut: true,
  });
});
