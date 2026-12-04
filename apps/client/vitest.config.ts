import { svelte } from "@sveltejs/vite-plugin-svelte";
import { svelteTesting } from "@testing-library/svelte/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [svelteTesting({ autoCleanup: false }), svelte()],
  test: {
    environment: "jsdom",
    // Node 26's experimental global storage warns before jsdom setup runs.
    // Disable that host global in workers; tests bind to jsdom storage instead.
    execArgv: ["--no-experimental-webstorage"],
    environmentOptions: {
      jsdom: { url: "http://localhost/" },
    },
    include: ["src/**/*.{component,workflow}.test.ts"],
    setupFiles: ["src/test/setup.ts"],
    coverage: {
      provider: "v8",
      include: [
        "src/components/CallPanel.svelte",
        "src/components/ConfirmDialog.svelte",
        "src/islands/clientConnection.ts",
        "src/islands/files.ts",
        "src/islands/fileTransferController.ts",
        "src/lib/fileConsent.ts",
        "src/lib/nativeSessionRecovery.ts",
        "src/lib/transferSync.ts",
        "src/platform/tauri.ts",
      ],
      reporter: ["text", "json-summary"],
      reportsDirectory: "coverage/workflows",
      thresholds: {
        lines: 60,
        functions: 60,
        branches: 50,
        statements: 60,
      },
    },
  },
});
