import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import type { Transfer } from "../lib/types";
import MediaViewer from "./MediaViewer.svelte";

function previewTransfer(overrides: Partial<Transfer> = {}): Transfer {
  return {
    transferId: "transfer-a",
    fileName: "shared media.png",
    totalChunks: 1,
    receivedChunks: 1,
    complete: true,
    previewUrl: "blob:media-preview",
    mimeType: "image/png",
    ...overrides,
  };
}

describe("MediaViewer", () => {
  it("normalizes parameterized MIME types and closes with Escape", async () => {
    const onclose = vi.fn();
    const view = render(MediaViewer, {
      transfer: previewTransfer({
        fileName: "voice note.webm",
        mimeType: " AUDIO/WEBM; codecs=opus ",
      }),
      onclose,
    });

    expect(view.getByLabelText("Preview of voice note.webm").tagName).toBe(
      "AUDIO",
    );
    await fireEvent.keyDown(view.getByRole("dialog"), { key: "Escape" });
    expect(onclose).toHaveBeenCalledTimes(1);
  });

  it("loads video metadata and exposes native playback controls", () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer({
        fileName: "clip.webm",
        mimeType: "video/webm; codecs=vp8",
      }),
    });

    const video = view.getByLabelText("Preview of clip.webm");
    expect(video.tagName).toBe("VIDEO");
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.hasAttribute("playsinline")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
  });

  it("shows an actionable fallback when media decoding fails", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    await fireEvent.error(view.getByRole("img"));

    expect(view.getByRole("alert").textContent).toContain(
      "Preview unavailable",
    );
    expect(view.getByRole("alert").textContent).toContain(
      "file’s menu to save it",
    );
  });

  it("locks background scrolling, focuses close, and restores both on unmount", async () => {
    const trigger = document.createElement("button");
    document.body.append(trigger);
    trigger.focus();
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    const closeButton = view.getByTitle("Close preview");
    await waitFor(() => expect(document.activeElement).toBe(closeButton));
    expect(document.body.style.overflow).toBe("hidden");

    view.unmount();
    expect(document.body.style.overflow).toBe("");
    expect(document.activeElement).toBe(trigger);
  });

  it("zooms media in and out and resets to fit from the toolbar", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer({
        fileName: "clip.webm",
        mimeType: "video/webm",
      }),
    });

    const video = view.getByLabelText("Preview of clip.webm");
    expect(video.style.width).toBe("");

    await fireEvent.click(view.getByTitle("Zoom in"));
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("125%");
    expect(video.style.width).toBe("125%");

    await fireEvent.click(view.getByTitle("Zoom out"));
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("100%");
    expect(video.style.width).toBe("");

    await fireEvent.click(view.getByTitle("Zoom in"));
    await fireEvent.click(view.getByTitle("Zoom in"));
    await fireEvent.click(view.getByTitle("Reset zoom to fit"));
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("100%");
  });

  it("supports keyboard zoom on the media stage", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    const stage = view.getByRole("region", {
      name: "Preview media, use plus and minus keys to zoom",
    });
    await fireEvent.keyDown(stage, { key: "+" });
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("125%");
    await fireEvent.keyDown(stage, { key: "-" });
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("100%");
    await fireEvent.keyDown(stage, { key: "0" });
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("100%");
  });

  it("pinches to zoom with two pointers and stops when a finger lifts", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    const stage = view.getByRole("region", {
      name: "Preview media, use plus and minus keys to zoom",
    });
    // jsdom does not implement pointer capture; the gesture only needs the
    // bookkeeping calls to exist and report no captured pointer.
    stage.setPointerCapture = vi.fn();
    stage.releasePointerCapture = vi.fn();
    stage.hasPointerCapture = vi.fn(() => false);
    stage.getBoundingClientRect = () =>
      ({ left: 0, top: 0, width: 400, height: 300 }) as DOMRect;

    await fireEvent.pointerDown(stage, {
      pointerId: 1,
      button: 0,
      clientX: 100,
      clientY: 100,
    });
    await fireEvent.pointerDown(stage, {
      pointerId: 2,
      button: 0,
      clientX: 140,
      clientY: 100,
    });

    await fireEvent.pointerMove(stage, {
      pointerId: 1,
      clientX: 80,
      clientY: 100,
    });
    await fireEvent.pointerMove(stage, {
      pointerId: 2,
      clientX: 160,
      clientY: 100,
    });
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("200%");
    expect(view.getByRole("img").style.width).toBe("200%");

    // Lifting either finger ends the pinch; the remaining finger neither
    // zooms further nor falls through into a pan.
    await fireEvent.pointerUp(stage, { pointerId: 1 });
    await fireEvent.pointerMove(stage, {
      pointerId: 2,
      clientX: 320,
      clientY: 100,
    });
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("200%");
    await fireEvent.pointerUp(stage, { pointerId: 2 });
  });

  it("clamps zoom to the supported range", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    const zoomIn = view.getByTitle("Zoom in");
    for (let index = 0; index < 12; index += 1) {
      await fireEvent.click(zoomIn);
    }
    expect(zoomIn.hasAttribute("disabled")).toBe(true);
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("400%");

    const zoomOut = view.getByTitle("Zoom out");
    for (let index = 0; index < 20; index += 1) {
      await fireEvent.click(zoomOut);
    }
    expect(zoomOut.hasAttribute("disabled")).toBe(true);
    expect(view.getByTitle("Reset zoom to fit").textContent).toBe("25%");
  });

  it("omits zoom controls for audio previews", () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer({
        fileName: "voice note.webm",
        mimeType: "audio/webm",
      }),
    });

    expect(view.queryByTitle("Zoom in")).toBeNull();
    expect(view.queryByRole("region")).toBeNull();
  });

  it("resizes the panel with the keyboard handle and resets with Home", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    const handle = view.getByRole("separator", {
      name: "Resize preview (arrow keys, Home resets)",
    });
    const panel = handle.parentElement as HTMLElement;
    panel.getBoundingClientRect = () =>
      ({
        width: Number.parseFloat(panel.style.width) || 800,
        height: Number.parseFloat(panel.style.height) || 600,
      }) as DOMRect;

    await fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(panel.style.width).toBe("824px");
    await fireEvent.keyDown(handle, { key: "ArrowDown", shiftKey: true });
    expect(panel.style.height).toBe("664px");
    await fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(panel.style.height).toBe("640px");
    await fireEvent.keyDown(handle, { key: "Home" });
    expect(panel.style.width).toBe("");
    expect(panel.style.height).toBe("");
  });

  it("persists the resized panel dimensions for the next preview", async () => {
    const view = render(MediaViewer, {
      transfer: previewTransfer(),
    });

    const handle = view.getByRole("separator", {
      name: "Resize preview (arrow keys, Home resets)",
    });
    const panel = handle.parentElement as HTMLElement;
    panel.getBoundingClientRect = () =>
      ({ width: 900, height: 500 }) as DOMRect;
    await fireEvent.keyDown(handle, { key: "ArrowLeft" });
    view.unmount();

    const second = render(MediaViewer, { transfer: previewTransfer() });
    const restored = document.querySelector(".viewer-panel") as HTMLElement;
    expect(restored.style.width).toBe("876px");
    second.unmount();
  });
});
