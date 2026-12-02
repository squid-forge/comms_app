import { access, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  startAppPageMemorySampling,
  trackAppBlobUrls,
} from "./measure-app-page-memory.mjs";

const require = createRequire(
  new URL("../apps/client/package.json", import.meta.url),
);
const { chromium } = require("playwright");
const run = process.env.SECURE_COMMS_MEASUREMENT_RUN;
const executablePath = process.env.SECURE_COMMS_MEASUREMENT_CHROME;
const tabCount = Number(process.env.SECURE_COMMS_MEASUREMENT_TABS || 1);
if (!run || !executablePath) throw new Error("Use measure-desktop-memory.ps1.");
if (!Number.isInteger(tabCount) || tabCount < 1 || tabCount > 4)
  throw new Error("Use one to four measurement tabs.");
const stop = join(run, "stop");

function samplingStopped() {
  return access(stop).then(
    () => true,
    () => false,
  );
}

async function waitForStop() {
  const deadline = performance.now() + 200_000;
  while (performance.now() < deadline) {
    if (await samplingStopped()) return;
    await delay(100);
  }
  throw new Error("Measurement deadline expired.");
}

async function probeAuthenticatedReads(page) {
  return page.evaluate(async () => {
    const proof = sessionStorage.getItem("secure-comms-session-proof");
    const instance = sessionStorage.getItem("secure-comms-client-instance");
    if (!proof || !instance) throw new Error("Measurement tab is not ready.");
    const endpoints = [
      "/api/client/settings",
      "/api/client/messages",
      "/api/files/resume",
    ];
    await Promise.all(
      endpoints.map(async (endpoint) => {
        const response = await fetch(endpoint, {
          cache: "no-store",
          headers: {
            "x-secure-comms-session-proof": proof,
            "x-secure-comms-client-instance": instance,
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (!response.ok) throw new Error("Authenticated read failed.");
        await response.json();
      }),
    );
    return endpoints.length;
  });
}

async function endTemporarySession(page) {
  const status = await page.evaluate(async () => {
    const response = await fetch("/api/client/session/end", {
      method: "POST",
      headers: {
        "x-secure-comms-session-proof":
          sessionStorage.getItem("secure-comms-session-proof") || "",
        "x-secure-comms-client-instance":
          sessionStorage.getItem("secure-comms-client-instance") || "",
      },
      signal: AbortSignal.timeout(8_000),
    });
    return response.status;
  });
  if (status !== 204) throw new Error("The temporary session did not end.");
}

let stage = "reading startup credentials";
try {
  let startup = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    startup += chunk;
    if (startup.length > 512) throw new Error("Invalid startup handoff.");
  }
  const bootstrapUrl = startup.trimEnd();
  if (
    !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/bootstrap#grant=bootstrap_[\w-]+&runtime=browser$/u.test(
      bootstrapUrl,
    )
  ) {
    throw new Error("Invalid local startup URL.");
  }
  stage = "launching isolated Chromium";
  const browser = await chromium.launch({
    channel: "chromium",
    executablePath,
  });
  try {
    const context = await browser.newContext();
    await trackAppBlobUrls(context);
    const page = await context.newPage();
    stage = "opening and authenticating the local UI";
    await page.goto(bootstrapUrl);
    await page.waitForURL(/^http:\/\/127\.0\.0\.1:\d+\/app$/u);
    await page.getByLabel("Your name", { exact: true }).fill("Memory fixture");
    await page.getByRole("button", { name: "Continue", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Set your display name" })
      .waitFor({ state: "hidden" });
    await page
      .getByRole("button", { name: "Open settings", exact: true })
      .waitFor();
    const tabs = [page];
    stage = "opening the extra authenticated tabs";
    for (let index = 1; index < tabCount; index += 1) {
      const popup = page.waitForEvent("popup", { timeout: 10_000 });
      await page.evaluate(() => void window.open("/app", "_blank"));
      const tab = await popup;
      await tab
        .getByRole("button", { name: "Open settings", exact: true })
        .waitFor();
      await tab.waitForFunction(() =>
        Boolean(sessionStorage.getItem("secure-comms-client-instance")),
      );
      tabs.push(tab);
    }
    const stopSampling = await startAppPageMemorySampling([tabs]);
    await writeFile(join(run, "ready"), "authenticated\n", { flag: "wx" });
    if (tabCount === 1) {
      stage = "waiting for sampling to finish";
      await waitForStop();
    } else {
      stage = "sampling authenticated reads";
      const deadline = performance.now() + 200_000;
      let reads = 0;
      while (!(await samplingStopped())) {
        if (performance.now() >= deadline)
          throw new Error("Measurement deadline expired.");
        const round = await Promise.all(tabs.map(probeAuthenticatedReads));
        reads += round.reduce((total, count) => total + count, 0);
        await delay(350);
      }
      await writeFile(join(run, "requests"), String(reads), { flag: "wx" });
    }
    stage = "verifying the app page memory samples";
    const pageMemory = await stopSampling();
    await writeFile(
      join(run, "app-page-memory.json"),
      JSON.stringify(pageMemory),
      { flag: "wx" },
    );
    stage = "ending the temporary session";
    await endTemporarySession(page);
  } finally {
    await browser.close();
  }
} catch {
  // Playwright failures can contain the one-use URL. Keep the output generic.
  await writeFile(join(run, "failed"), stage, { flag: "wx" });
  process.exitCode = 1;
}
