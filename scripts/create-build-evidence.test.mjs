import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const script = await readFile(
  new URL("./create-build-evidence.mjs", import.meta.url),
);

for (const [label, cache, target] of [
  ["default cache", "", ""],
  ["custom cache", "build-cache", ""],
  ["custom target", "build-cache", "rust-output"],
]) {
  test(`release evidence finds the runner's ${label}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "comms-evidence-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const targetPath = target || `${cache || ".cache"}/target`;
    const executable = `${targetPath}/release/secure-comms-backend`;
    await mkdir(join(root, targetPath, "release"), { recursive: true });
    await mkdir(join(root, "apps/client/dist"), { recursive: true });
    await mkdir(join(root, "scripts"), { recursive: true });
    await writeFile(join(root, "scripts/create-build-evidence.mjs"), script);
    await writeFile(join(root, executable), "fixture executable");
    await writeFile(join(root, "apps/client/dist/app.html"), "fixture UI");
    await writeFile(join(root, "source.txt"), "fixture source");
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "source.txt"], { cwd: root });
    const result = spawnSync(
      process.execPath,
      ["scripts/create-build-evidence.mjs"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          COMMS_APP_CACHE_ROOT: cache,
          COMMS_APP_CARGO_TARGET_DIR: target,
        },
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const manifest = await readFile(join(root, "bundle.sha256"), "utf8");
    assert.ok(manifest.includes(`  ${executable}\n`));
    assert.ok(manifest.includes("  apps/client/dist/app.html\n"));
    assert.match(
      await readFile(join(root, "source.sha256"), "utf8"),
      /^[a-f0-9]{64}  source.txt\n$/u,
    );
  });
}
