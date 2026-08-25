import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const activityPath = join(
  repositoryRoot,
  "apps/client/src-tauri/gen/android/app/src/main/java/app/securecomms/client/MainActivity.kt",
);
const keyringPath = join(
  repositoryRoot,
  "apps/client/src-tauri/gen/android/app/src/main/java/io/crates/keyring/Keyring.kt",
);

const [activity, keyring] = await Promise.all([
  readFile(activityPath, "utf8"),
  readFile(keyringPath, "utf8"),
]);
const failures = [];
const requireMatch = (source, pattern, message) => {
  if (!pattern.test(source)) failures.push(message);
};

requireMatch(
  keyring,
  /^package io\.crates\.keyring$/mu,
  "the JNI bridge must keep the upstream keyring package",
);
requireMatch(
  keyring,
  /^\s*System\.loadLibrary\("secure_comms_client_tauri"\)$/mu,
  "the JNI bridge must load the packaged Rust library",
);
requireMatch(
  keyring,
  /^\s*external fun initializeNdkContext\(context: Context\)$/mu,
  "the JNI bridge must expose the upstream initializer signature",
);
requireMatch(
  activity,
  /^import io\.crates\.keyring\.Keyring$/mu,
  "MainActivity must import the keyring bridge",
);

const initializeIndex = activity.search(
  /^\s*Keyring\.initializeNdkContext\(applicationContext\)$/mu,
);
const superIndex = activity.search(
  /^\s*super\.onCreate\(savedInstanceState\)$/mu,
);
if (initializeIndex < 0 || superIndex < 0 || initializeIndex > superIndex) {
  failures.push(
    "MainActivity must initialize the credential context before super.onCreate starts Rust",
  );
}

if (failures.length) {
  process.stderr.write(
    `Android credential-context policy failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}\n`,
  );
  process.exitCode = 1;
} else {
  process.stdout.write(
    "Android credential store: JNI context initialized before Rust startup\n",
  );
}
