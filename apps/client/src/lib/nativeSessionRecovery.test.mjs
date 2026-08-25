import assert from "node:assert/strict";
import test from "node:test";
import {
  recoverNativeSession,
  shouldAttemptNativeSessionRecovery,
} from "./nativeSessionRecovery.ts";

const validBootstrap =
  "http://127.0.0.1:39111/bootstrap#grant=bootstrap_abcdefghijklmnopqrstuvwxyz123456&runtime=tauri-android";

test("native session recovery navigates only to a validated bootstrap", async () => {
  const navigations = [];
  assert.equal(
    await recoverNativeSession(
      async () => validBootstrap,
      (url) => navigations.push(url),
    ),
    true,
  );
  assert.deepEqual(navigations, [validBootstrap]);
});

test("native session recovery leaves browser and invalid responses alone", async () => {
  const navigations = [];
  assert.equal(
    await recoverNativeSession(
      async () => null,
      (url) => navigations.push(url),
    ),
    false,
  );
  assert.equal(
    await recoverNativeSession(
      async () => "https://example.test/bootstrap#grant=secret",
      (url) => navigations.push(url),
    ),
    false,
  );
  assert.deepEqual(navigations, []);
});

test("native session recovery preserves bridge failures for the caller", async () => {
  await assert.rejects(
    recoverNativeSession(
      async () => {
        throw new Error("bridge unavailable");
      },
      () => assert.fail("navigation must not run"),
    ),
    /bridge unavailable/,
  );
});

test("native recovery is reserved for session or settings-channel failures", () => {
  assert.equal(shouldAttemptNativeSessionRecovery("unauthorized", false), true);
  assert.equal(shouldAttemptNativeSessionRecovery("disconnected", false), true);
  assert.equal(shouldAttemptNativeSessionRecovery("degraded", true), true);
  assert.equal(shouldAttemptNativeSessionRecovery("degraded", false), false);
  assert.equal(shouldAttemptNativeSessionRecovery("connected", true), false);
  assert.equal(shouldAttemptNativeSessionRecovery("starting", true), false);
});
