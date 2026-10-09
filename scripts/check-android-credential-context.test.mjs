import assert from "node:assert/strict";
import { test } from "node:test";
import { credentialContextFailures } from "./check-android-credential-context.mjs";

const lock = '[package]\nname = "tao"\nversion = "0.37.1"\n';
const activity =
  "override fun onCreate(savedInstanceState: Bundle?) {\n  super.onCreate(savedInstanceState)\n}";

test("accepts runtime-owned context before Rust startup", () => {
  assert.deepEqual(credentialContextFailures(activity, lock), []);
});

test("rejects the duplicate keyring initializer that aborts native startup", () => {
  const duplicate = activity.replace(
    "  super.",
    "  Keyring.initializeNdkContext(applicationContext)\n  super.",
  );
  assert.match(credentialContextFailures(duplicate, lock).join("\n"), /twice/u);
});

test("requires ownership review when the native runtime changes", () => {
  assert.match(
    credentialContextFailures(activity, lock.replace("0.37.1", "0.35.3")).join(
      "\n",
    ),
    /review/u,
  );
});

test("rejects startup that does not delegate to the native runtime", () => {
  assert.match(credentialContextFailures("", lock).join("\n"), /delegate/u);
});
