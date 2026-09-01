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
      "Preview could not be displayed",
    );
    expect(view.getByRole("alert").textContent).toContain("message actions");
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
});
