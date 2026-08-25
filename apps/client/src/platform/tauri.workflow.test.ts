import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  active: false,
  channels: [] as Array<{ onmessage?: (value: unknown) => void }>,
  Channel: class {
    onmessage?: (value: unknown) => void;

    constructor() {
      core.channels.push(this);
    }
  },
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  Channel: core.Channel,
  invoke: core.invoke,
  isTauri: () => core.active,
}));

import {
  androidStorageDirectory,
  copySensitiveText,
  startNativeScreenCapture,
  stopNativeScreenCapture,
  tauriPlatformInfo,
} from "./tauri.js";

interface TestBridge {
  postMessage: ReturnType<typeof vi.fn>;
  onmessage: ((event: MessageEvent<string>) => void) | null;
}

function installBridge(reply: Record<string, unknown>): TestBridge {
  const bridge: TestBridge = {
    onmessage: null,
    postMessage: vi.fn((body: string) => {
      const request = JSON.parse(body) as { requestId: string };
      queueMicrotask(() =>
        bridge.onmessage?.({
          data: JSON.stringify({ requestId: request.requestId, ...reply }),
        } as MessageEvent<string>),
      );
    }),
  };
  Object.defineProperty(window, "SecureCommsAndroid", {
    configurable: true,
    value: bridge,
  });
  return bridge;
}

describe("native platform adapter", () => {
  beforeEach(() => {
    core.active = false;
    core.invoke.mockReset();
    core.channels.length = 0;
    Object.defineProperty(window, "SecureCommsAndroid", {
      configurable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    Object.defineProperty(window, "SecureCommsAndroid", {
      configurable: true,
      value: undefined,
    });
  });

  it("returns safe browser fallbacks when no native runtime exists", async () => {
    vi.useFakeTimers();
    const platform = tauriPlatformInfo();
    await vi.runAllTimersAsync();
    await expect(platform).resolves.toBeNull();
    vi.useRealTimers();
    expect(copySensitiveText("secret")).toBeNull();
    expect(core.invoke).not.toHaveBeenCalled();
  });

  it("waits briefly for a native bridge that becomes available", async () => {
    vi.useFakeTimers();
    core.invoke.mockResolvedValue({
      os: "linux",
      family: "desktop",
      backendPhase: "starting",
    });
    const platform = tauriPlatformInfo();
    await vi.advanceTimersByTimeAsync(100);
    core.active = true;
    await vi.runAllTimersAsync();
    await expect(platform).resolves.toMatchObject({ backendPhase: "starting" });
    vi.useRealTimers();
  });

  it("uses the narrow Android lifecycle command", async () => {
    core.active = true;
    core.invoke.mockImplementation((command: string) =>
      Promise.resolve(
        command === "platform_info"
          ? {
              os: "linux",
              family: "unix",
              backendPhase: "running",
            }
          : undefined,
      ),
    );

    await expect(tauriPlatformInfo()).resolves.toMatchObject({
      backendPhase: "running",
    });
    expect(core.invoke).toHaveBeenCalledWith("platform_info");
  });

  it("streams native capture events through narrow Tauri commands", async () => {
    core.active = true;
    core.invoke.mockResolvedValue(undefined);
    const onEvent = vi.fn();
    await startNativeScreenCapture(
      { width: 854, height: 480, fps: 6, jpegQuality: 60 },
      onEvent,
    );
    expect(core.invoke).toHaveBeenCalledWith("start_native_screen_capture", {
      frames: core.channels[0],
      profile: { width: 854, height: 480, fps: 6, jpegQuality: 60 },
    });
    core.channels[0]?.onmessage?.({ type: "ended" });
    expect(onEvent).toHaveBeenCalledWith({ type: "ended" });
    await stopNativeScreenCapture();
    expect(core.invoke).toHaveBeenCalledWith("stop_native_screen_capture");
  });

  it("correlates Android bridge replies and bounds native labels", async () => {
    const bridge = installBridge({ configured: true, label: "x".repeat(100) });
    await expect(androidStorageDirectory()).resolves.toEqual({
      configured: true,
      label: "x".repeat(80),
    });
    const posted: unknown = bridge.postMessage.mock.calls[0]?.[0];
    expect(typeof posted).toBe("string");
    if (typeof posted !== "string") throw new Error("bridge request missing");
    expect(JSON.parse(posted)).toMatchObject({
      action: "storageDirectory",
    });
  });

  it("rejects an explicit native bridge error", async () => {
    installBridge({ error: "permission denied" });
    await expect(copySensitiveText("secret")).rejects.toThrow(
      "permission denied",
    );
  });
});
