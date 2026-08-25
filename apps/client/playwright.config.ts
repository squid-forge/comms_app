import { defineConfig, devices } from "@playwright/test";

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
      use: { ...devices["Desktop Chrome"], hasTouch: true },
    },
  ],
  webServer: {
    command: "npm exec vite -- --host 127.0.0.1 --port 4174 --strictPort",
    url: "http://127.0.0.1:4174/visual/ui-preview.html",
    reuseExistingServer: false,
    timeout: 30_000,
  },
});
