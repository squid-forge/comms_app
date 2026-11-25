import { defineConfig, devices } from "@playwright/test";

// The project's TypeScript program targets the browser, so declare the one
// Node global this launcher-side config file needs.
declare const process: { env: Record<string, string | undefined> };

// COMMS_APP_BROWSER_NO_SANDBOX=1 opts into unsandboxed launches for containers
// whose Chromium user-namespace sandbox or GPU stack cannot run; sandboxed
// launches remain the default on real hosts.
const chromiumLaunchOptions =
  process.env.COMMS_APP_BROWSER_NO_SANDBOX === "1"
    ? { args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"] }
    : {};

export default defineConfig({
  testDir: "visual",
  testMatch: "**/*.spec.ts",
  fullyParallel: false,
  forbidOnly: true,
  retries: 0,
  reporter: "line",
  use: {
    baseURL: "http://127.0.0.1:4174",
    colorScheme: "dark",
    hasTouch: true,
    screenshot: "only-on-failure",
    trace: "retain-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        hasTouch: true,
        launchOptions: chromiumLaunchOptions,
      },
    },
  ],
  webServer: {
    command:
      "node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 4174 --strictPort",
    url: "http://127.0.0.1:4174/visual/ui-preview.html",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
