import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const activityPath = join(
  repositoryRoot,
  "apps/client/src-tauri/gen/android/app/src/main/java/app/securecomms/client/MainActivity.kt",
);
export function credentialContextFailures(activity, cargoLock) {
  const failures = [];
  // Tao 0.37.3 retains a global application reference and initializes
  // ndk-context in onCreate before invoking the Rust setup callback.
  // Older locked runtimes need a separately reviewed ownership strategy.
  if (!/name = "tao"\s+version = "0\.37\.3"/u.test(cargoLock)) {
    failures.push(
      "review NDK context ownership when changing the locked Tao runtime",
    );
  }
  if (!/^\s*super\.onCreate\(savedInstanceState\)$/mu.test(activity)) {
    failures.push(
      "MainActivity must delegate startup to the context-owning runtime",
    );
  }
  if (
    /initializeNdkContext\s*\(|initialize_android_context\s*\(|import io\.crates\.keyring\.Keyring/u.test(
      activity,
    )
  ) {
    failures.push(
      "MainActivity must not initialize the runtime-owned NDK context twice",
    );
  }
  return failures;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [activity, cargoLock] = await Promise.all([
    readFile(activityPath, "utf8"),
    readFile(join(repositoryRoot, "Cargo.lock"), "utf8"),
  ]);
  const failures = credentialContextFailures(activity, cargoLock);
  if (failures.length) {
    process.stderr.write(
      `Android credential-context policy failed:\n${failures.map((failure) => `- ${failure}`).join("\n")}\n`,
    );
    process.exitCode = 1;
  } else {
    process.stdout.write(
      "Android credential store: NDK context owned by Tao before Rust startup\n",
    );
  }
}
