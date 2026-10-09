import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const core = vi.hoisted(() => ({
  active: false,
  invoke: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: core.invoke,
  isTauri: () => core.active,
}));

import {
  androidBackgroundMessaging,
  androidStorageDirectory,
  copySensitiveText,
  tauriPlatformInfo,
} from "./tauri.js";

interface TestBridge {
  postMessage: ReturnType<typeof vi.fn<(body: string) => void>>;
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
  it("uses typed background control and propagates permission denial", async () => {
    const bridge = installBridge({ enabled: true });
    await expect(androidBackgroundMessaging(true)).resolves.toMatchObject({
      enabled: true,
    });
    expect(JSON.parse(bridge.postMessage.mock.calls[0]![0])).toMatchObject({
      action: "setBackgroundMessaging",
      enabled: true,
    });
    installBridge({ error: "Notifications denied" });
    await expect(androidBackgroundMessaging(true)).rejects.toThrow(
      "Notifications denied",
    );
  });
  beforeEach(() => {
    core.active = false;
    core.invoke.mockReset();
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

  it("rejects stale permission requests when the native bridge changes", async () => {
    const oldBridge = installBridge({});
    oldBridge.postMessage.mockImplementation(() => {});
    const pending = androidBackgroundMessaging(true);
    const rejected = expect(pending).rejects.toThrow("services changed");
    const oldListener = oldBridge.onmessage;
    const newBridge = installBridge({ enabled: false });
    const fresh = androidBackgroundMessaging(false);
    const request = JSON.parse(newBridge.postMessage.mock.calls[0]![0]) as {
      requestId: string;
    };
    oldListener?.({
      data: JSON.stringify({ requestId: request.requestId, enabled: true }),
    } as MessageEvent<string>);
    await rejected;
    await expect(fresh).resolves.toMatchObject({ enabled: false });
    expect(oldBridge.onmessage).toBeNull();
  });

  it("rejects an explicit native bridge error", async () => {
    installBridge({ error: "permission denied" });
    await expect(copySensitiveText("secret")).rejects.toThrow(
      "permission denied",
    );
  });
});
