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
      (view.getByRole("button", { name: "Start sharing" }) as HTMLButtonElement)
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
    await fireEvent.click(view.getByRole("button", { name: "Update sharing" }));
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

  it("keeps the full-screen exit button usable while the stage is full screen", () => {
    const view = render(CallPanel, {
      state: { callState: "connected" },
      active: true,
      capabilities: {},
      onready: vi.fn(),
      onshare: vi.fn(),
      fullscreen: true,
    });
    const button = view.getByRole("button", {
      name: "Exit full screen",
    }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
  });

  it("shows stage status badges and grouped control sections", () => {
    const view = render(CallPanel, {
      state: {
        callState: "streaming",
        localStream: {} as MediaStream,
        remoteReady: true,
        screenEnabled: true,
        micEnabled: true,
        remoteCameraEnabled: true,
        remoteQuality: "balanced",
      },
      active: true,
      capabilities: { screen: true, microphone: true },
      onready: vi.fn(),
      onshare: vi.fn(),
    });

    const badges = view.container.querySelector(".call-stage-badges");
    expect(badges).not.toBeNull();
    expect(badges?.classList.contains("with-preview")).toBe(true);
    const chips = [...(badges?.querySelectorAll(".stage-badge") ?? [])].map(
      (chip) => chip.textContent?.trim(),
    );
    expect(chips).toContain("Live");
    expect(chips).toContain("Camera");
    expect(chips).toContain("Balanced · 480p");
    expect(view.getByRole("group", { name: "Share sources" })).toBeTruthy();
    expect(view.getByRole("group", { name: "Stream options" })).toBeTruthy();
  });

  it("hides status badges while the stage is idle", () => {
    const view = renderPanel({ callState: "connected" });
    expect(view.container.querySelector(".call-stage-badges")).toBeNull();
  });

  it("switches which share fills the stage while both sides stream", async () => {
    const view = render(CallPanel, {
      state: {
        callState: "streaming",
        localStream: {} as MediaStream,
        remoteReady: true,
        screenEnabled: true,
        remoteCameraEnabled: true,
      },
      active: true,
      capabilities: { screen: true },
      onready: vi.fn(),
      onshare: vi.fn(),
    });

    const stage = view.container.querySelector(".call-stage");
    const local = view.container.querySelector(
      ".local-preview",
    ) as HTMLVideoElement;
    expect(stage?.classList.contains("featured-local")).toBe(false);
    expect(local.classList.contains("full")).toBe(false);
    expect(local.getAttribute("aria-label")).toBe("Your sharing preview");

    await fireEvent.click(view.getByRole("button", { name: "Show my stream" }));
    expect(stage?.classList.contains("featured-local")).toBe(true);
    expect(local.classList.contains("full")).toBe(true);
    expect(local.getAttribute("aria-label")).toBe("Your sharing stream");
    expect(
      view.getByRole("button", { name: "Show their stream" }),
    ).toBeTruthy();

    await fireEvent.click(
      view.getByRole("button", { name: "Show their stream" }),
    );
    expect(stage?.classList.contains("featured-local")).toBe(false);
    expect(local.classList.contains("full")).toBe(false);
    expect(local.getAttribute("aria-label")).toBe("Your sharing preview");
  });

  it("offers no feed switch unless both sides are streaming", () => {
    const view = render(CallPanel, {
      state: {
        callState: "streaming",
        localStream: {} as MediaStream,
        screenEnabled: true,
      },
      active: true,
      capabilities: { screen: true },
      onready: vi.fn(),
      onshare: vi.fn(),
    });

    expect(view.queryByRole("button", { name: "Show my stream" })).toBeNull();
    expect(
      view.queryByRole("button", { name: "Show their stream" }),
    ).toBeNull();
    // The local share still fills the stage when no incoming share exists.
    expect(
      view.container
        .querySelector(".local-preview")
        ?.classList.contains("full"),
    ).toBe(true);
    expect(
      view.container
        .querySelector(".call-stage")
        ?.classList.contains("featured-local"),
    ).toBe(false);
  });

  it("delegates full screen to the app's own stage", async () => {
    const ontogglefullscreen = vi.fn();
    const props = {
      state: { callState: "streaming", remoteReady: true },
      active: true,
      capabilities: { screen: true },
      onready: vi.fn(),
      onshare: vi.fn(),
      ontogglefullscreen,
    };
    const view = render(CallPanel, props);

    await fireEvent.click(
      view.getByRole("button", { name: "Enter full screen" }),
    );
    expect(ontogglefullscreen).toHaveBeenCalledTimes(1);

    await view.rerender({ ...props, fullscreen: true });
    expect(view.getByRole("button", { name: "Exit full screen" })).toBeTruthy();
    await fireEvent.click(
      view.getByRole("button", { name: "Exit full screen" }),
    );
    expect(ontogglefullscreen).toHaveBeenCalledTimes(2);
  });

  it("returns focus to the control that started a busy action", async () => {
    let finish: (() => void) | undefined;
    const onshare = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const view = render(CallPanel, {
      state: {
        callState: "streaming",
        localStream: {} as MediaStream,
        screenEnabled: true,
        quality: "balanced",
      },
      active: true,
      capabilities: { screen: true, camera: true },
      onready: vi.fn(),
      onshare,
    });

    await fireEvent.click(view.getByRole("checkbox", { name: "Camera" }));
    const share = view.getByRole("button", {
      name: "Update sharing",
    }) as HTMLButtonElement;
    share.focus();
    await fireEvent.click(share);
    await waitFor(() => expect(onshare).toHaveBeenCalledTimes(1));
    // Browsers drop focus to the body while the busy control is disabled.
    share.blur();
    expect(document.activeElement).toBe(document.body);
    finish?.();
    await waitFor(() => expect(document.activeElement).toBe(share));
  });

  function renderStage(props: Record<string, unknown> = {}) {
    return render(CallPanel, {
      state: { callState: "connected" },
      active: true,
      capabilities: {},
      onready: vi.fn(),
      onshare: vi.fn(),
      ...props,
    });
  }

  /** Pointer flows are dispatched generically so jsdom needs no PointerEvent. */
  function pointerGesture(
    target: Element,
    type: "pointerdown" | "pointermove" | "pointerup",
    init: { clientX: number; clientY: number },
  ): Promise<boolean> {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { ...init, button: 0, pointerId: 1 });
    return fireEvent(target, event);
  }

  function stageFor(view: {
    getByRole: (role: string, options: object) => HTMLElement;
  }) {
    const handle = view.getByRole("separator", {
      name: "Resize video window (arrow keys, Home fills)",
    });
    handle.setPointerCapture = () => {};
    handle.hasPointerCapture = () => false;
    handle.releasePointerCapture = () => {};
    const stage = handle.parentElement as HTMLElement;
    stage.getBoundingClientRect = () =>
      ({
        width: Number.parseFloat(stage.style.width) || 800,
        height: Number.parseFloat(stage.style.height) || 300,
      }) as DOMRect;
    return { handle, stage };
  }

  it("resizes the video window with the keyboard grip and fills it again with Home", async () => {
    const view = renderStage();
    const { handle, stage } = stageFor(view);

    await fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(stage.style.width).toBe("824px");
    expect(stage.style.height).toBe("300px");
    await fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(stage.style.height).toBe("364px");
    await fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(stage.style.height).toBe("340px");
    await fireEvent.keyDown(handle, { key: "Home" });
    expect(stage.style.width).toBe("");
    expect(stage.style.height).toBe("");
    expect(stage.classList.contains("sized")).toBe(false);
  });

  it("drags the grip to resize the video window and remembers the size", async () => {
    const view = renderStage();
    const { handle, stage } = stageFor(view);

    await pointerGesture(handle, "pointerdown", { clientX: 100, clientY: 100 });
    await pointerGesture(handle, "pointermove", { clientX: 200, clientY: 150 });
    expect(stage.style.width).toBe("900px");
    expect(stage.style.height).toBe("350px");
    expect(stage.classList.contains("sized")).toBe(true);
    await pointerGesture(handle, "pointerup", { clientX: 200, clientY: 150 });
    expect(
      JSON.parse(localStorage.getItem("sc-call-stage-size") || "{}"),
    ).toEqual({
      width: 900,
      height: 350,
    });

    view.unmount();
    const second = renderStage();
    const restored = second.container.querySelector(
      ".call-stage",
    ) as HTMLElement;
    expect(restored.style.width).toBe("900px");
    expect(restored.style.height).toBe("350px");
    second.unmount();
    localStorage.removeItem("sc-call-stage-size");
  });

  it("pulls a full-screen stage down to a floating window and back to fill", async () => {
    const view = renderStage({ expanded: true, fullscreen: true });
    const { handle, stage } = stageFor(view);
    stage.getBoundingClientRect = () =>
      ({ width: 1024, height: 768 }) as DOMRect;

    await pointerGesture(handle, "pointerdown", { clientX: 500, clientY: 400 });
    await pointerGesture(handle, "pointermove", { clientX: 300, clientY: 260 });
    expect(stage.style.width).toBe("824px");
    expect(stage.style.height).toBe("628px");

    // Dragging the corner back out to the screen edges fills the stage again.
    await pointerGesture(handle, "pointermove", { clientX: 512, clientY: 400 });
    expect(stage.style.width).toBe("");
    expect(stage.style.height).toBe("");
    await pointerGesture(handle, "pointerup", { clientX: 512, clientY: 400 });
    localStorage.removeItem("sc-call-stage-size");
  });

  it("double-clicking the grip fills the stage again", async () => {
    const view = renderStage();
    const { handle, stage } = stageFor(view);

    await fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(stage.classList.contains("sized")).toBe(true);
    await fireEvent.dblClick(handle);
    expect(stage.classList.contains("sized")).toBe(false);
    expect(stage.style.width).toBe("");
  });

  it("leaves the resize grip off on the phone presentation overlay", () => {
    const view = renderStage({ floatingControls: true });
    expect(view.queryByRole("separator")).toBeNull();
  });
});
