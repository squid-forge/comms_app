import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import CallPanel from "./CallPanel.svelte";

function renderPanel(
  state: { callState: string } = { callState: "connected" },
) {
  return render(CallPanel, {
    state,
    active: true,
    capabilities: {},
    onready: vi.fn(),
    onshare: vi.fn(),
  });
}

describe("CallPanel stream controls", () => {
  it("keeps capture controls unavailable until the presentation connects", () => {
    const view = renderPanel({ callState: "incoming" });
    expect(
      (view.getByRole("button", { name: "Start stream" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
    expect(view.queryByLabelText("Live caption")).toBeNull();
    expect(view.queryByLabelText("Stream panel size")).toBeNull();
  });

  it("updates active sources, quality, and permissions", async () => {
    const onshare = vi.fn<(_: unknown) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const onqualitychange = vi.fn<(_: string) => Promise<void>>(() =>
      Promise.resolve(),
    );
    const onopenpermissions = vi.fn<() => Promise<void>>(() =>
      Promise.resolve(),
    );
    const view = render(CallPanel, {
      state: {
        callState: "streaming",
        localStream: {} as MediaStream,
        screenEnabled: true,
        cameraEnabled: false,
        micEnabled: true,
        systemAudioEnabled: false,
        quality: "balanced",
        lastError: "Camera permission denied",
      },
      active: true,
      capabilities: {
        screen: true,
        camera: true,
        microphone: true,
        systemAudio: true,
      },
      onready: vi.fn(),
      onshare,
      onqualitychange,
      canOpenPermissionSettings: true,
      onopenpermissions,
    });

    await fireEvent.click(view.getByRole("checkbox", { name: "Camera" }));
    await fireEvent.click(view.getByRole("button", { name: "Update stream" }));
    await waitFor(() => expect(onshare).toHaveBeenCalledTimes(1));
    expect(onshare.mock.calls[0]?.[0]).toMatchObject({
      screen: true,
      camera: true,
      microphone: true,
      quality: "balanced",
    });

    await fireEvent.change(view.getByLabelText("Stream quality"), {
      target: { value: "high" },
    });
    await waitFor(() => expect(onqualitychange).toHaveBeenCalledWith("high"));
    await fireEvent.click(
      view.getByRole("button", { name: "Open app settings" }),
    );
    await waitFor(() => expect(onopenpermissions).toHaveBeenCalledTimes(1));
  });

  it("keeps native no-frame recovery inside the app", () => {
    const view = render(CallPanel, {
      state: {
        callState: "connected",
        lastError:
          "native screen capture was authorized, but PipeWire produced no frames",
      },
      active: true,
      capabilities: { screen: true },
      onready: vi.fn(),
      onshare: vi.fn(),
    });

    expect(view.getByText("Built-in screen capture stopped")).toBeTruthy();
    expect(view.queryByText(/browser/iu)).toBeNull();
    expect(view.getByText(/native encrypted capture path/iu)).toBeTruthy();
  });

  it("does not claim a renderer restart can repair WebM playback", () => {
    const view = render(CallPanel, {
      state: {
        callState: "connected",
        lastError: "receiver could not decode shared media",
      },
      active: true,
      capabilities: { screen: true },
      onready: vi.fn(),
      onshare: vi.fn(),
    });

    expect(view.queryByText("Built-in screen capture stopped")).toBeNull();
    expect(view.queryByText(/browser/iu)).toBeNull();
    expect(view.queryByText(/restart.*renderer/iu)).toBeNull();
  });

  it("locks native screen sharing to its supported screen-only source", async () => {
    const view = render(CallPanel, {
      state: { callState: "connected" },
      active: true,
      capabilities: {
        screen: true,
        camera: true,
        microphone: true,
        systemAudio: true,
        nativeScreenFrames: true,
      },
      onready: vi.fn(),
      onshare: vi.fn(),
    });
    await fireEvent.click(view.getByRole("checkbox", { name: "Screen" }));
    expect(
      (view.getByRole("checkbox", { name: "Camera" }) as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (view.getByRole("checkbox", { name: "Mic" }) as HTMLInputElement)
        .disabled,
    ).toBe(true);
  });
});
