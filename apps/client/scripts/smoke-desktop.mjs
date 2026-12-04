import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

// Stage the same executable + adjacent web directory as the desktop archive.
// Run from another directory to exercise the installed asset lookup.
if (!process.argv[2])
  throw new Error("Pass the desktop-release executable path.");
const binary = resolve(process.argv[2]);
const client = fileURLToPath(new URL("../", import.meta.url));
process.env.PLAYWRIGHT_BROWSERS_PATH ??= resolve(
  client,
  "../../.cache/playwright",
);
const { chromium } = await import("@playwright/test");
const stage = await mkdtemp(join(tmpdir(), "secure-comms-smoke-"));
const executable = join(
  stage,
  process.platform === "win32" ? "Secure Comms.exe" : "secure-comms",
);
let browser;
let backend;
let stopped;
try {
  await copyFile(binary, executable);
  await cp(join(client, "dist"), join(stage, "web"), { recursive: true });
  browser = await chromium.launch();
  const profile = join(stage, "profile");
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("COMMS_APP_"),
    ),
  );
  env.COMMS_APP_STATE_KEY = randomBytes(32).toString("base64url");
  backend = spawn(
    executable,
    ["--port", "0", "--no-browser", "--no-diagnostics", "--state-dir", profile],
    {
      cwd: tmpdir(),
      env,
      stdio: "ignore",
      windowsHide: true,
    },
  );
  stopped = once(backend, "close");
  // Install the error handler before polling so a spawn failure is reported.
  const earlyExit = stopped.then(() => {
    throw new Error("Desktop backend stopped during startup.");
  });
  const startup = async () => {
    let bootstrap;
    const deadline = Date.now() + 30_000;
    while (!bootstrap && Date.now() < deadline) {
      try {
        bootstrap = JSON.parse(
          await readFile(join(profile, "boot-credentials.json"), "utf8"),
        ).bootstrapUrl;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        await delay(100);
      }
    }
    if (!bootstrap)
      throw new Error("Desktop backend did not issue its startup link.");
    const url = new URL(bootstrap);
    if (
      url.protocol !== "http:" ||
      url.hostname !== "127.0.0.1" ||
      url.pathname !== "/bootstrap" ||
      !url.port
    )
      throw new Error("Invalid local bootstrap address.");
    const page = await browser.newPage();
    // The one-use grant must never appear in CI logs, including navigation errors.
    await page.goto(bootstrap).catch(() => {
      throw new Error("Could not open the desktop bootstrap page.");
    });
    await page.getByRole("dialog", { name: "Set your display name" }).waitFor();
    if (page.url() !== url.origin + "/app")
      throw new Error("Bootstrap did not reach the authenticated app.");
    await page.getByLabel("Your name").fill("Smoke test");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page.getByRole("log", { name: "Conversation messages" }).waitFor();
    await page
      .getByRole("dialog", { name: "Set your display name" })
      .waitFor({ state: "detached" });
  };
  await Promise.race([startup(), earlyExit]);
  console.log("Desktop startup, session exchange, and identity setup passed.");
} finally {
  if (backend && backend.exitCode === null && backend.signalCode === null)
    backend.kill("SIGKILL");
  await stopped?.catch(() => {});
  try {
    await browser?.close();
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}
