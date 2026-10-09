import { fireEvent, render } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_FILE_TRANSFER_BYTES } from "../lib/fileLimits";
import type { Message } from "../lib/types";
import { VoiceRecorder } from "../lib/voiceRecorder";
import Composer from "./Composer.svelte";

const createObjectUrl = vi.fn(() => "blob:attachment-preview");
const revokeObjectUrl = vi.fn();

const reply: Message = {
  messageId: "reply-a",
  direction: "received",
  receivedAt: "2026-08-14T12:00:00Z",
  fromDisplayName: "Peer",
  payload: { kind: "chat", body: "Original message" },
};

describe("Composer quality-of-life behavior", () => {
  beforeEach(() => {
    createObjectUrl.mockClear();
    revokeObjectUrl.mockClear();
    vi.stubGlobal("URL", {
      createObjectURL: createObjectUrl,
      revokeObjectURL: revokeObjectUrl,
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("keeps the disabled placeholder short and exposes the full accessible reason", () => {
    const disabledReason = "Reconnect to the local service before sending.";
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
      disabled: true,
      disabledReason,
    });
    const input = view.getByLabelText("Message") as HTMLTextAreaElement;
    expect(input.placeholder).toBe("Messaging unavailable");
    expect(input.title).toBe(disabledReason);
    expect(view.getByText(disabledReason)).toBeTruthy();
    expect(input.getAttribute("aria-describedby")).toBe(
      "composer-disabled-reason",
    );
    expect(view.container.querySelector(".composer-error")).toBeNull();
    expect(
      view.getByRole("button", { name: "Send message" }).textContent?.trim(),
    ).toBe("");
  });

  it("keeps workspace navigation out of the message-creation controls", () => {
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
    });
    expect(view.getByLabelText("Message")).toBeTruthy();
    expect(
      view.getByRole("button", { name: "Record a voice message" }),
    ).toBeTruthy();
    expect(view.queryByRole("button", { name: "Open contacts" })).toBeNull();
    expect(view.queryByRole("button", { name: "Open settings" })).toBeNull();
  });

  it("cancels a reply with Escape without discarding the draft", async () => {
    const oncancelreply = vi.fn();
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
      replyingTo: reply,
      oncancelreply,
    });
    const input = view.getByLabelText("Message") as HTMLTextAreaElement;
    await fireEvent.input(input, { target: { value: "Keep this draft" } });
    await fireEvent.keyDown(input, { key: "Escape" });
    expect(oncancelreply).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("Keep this draft");
  });

  it("reports the actual oversized-file limit instead of calling it empty", async () => {
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
    });
    const input =
      view.container.querySelector<HTMLInputElement>('input[type="file"]');
    expect(input).not.toBeNull();
    const file = new File(["x"], "oversized.bin");
    Object.defineProperty(file, "size", {
      configurable: true,
      value: MAX_FILE_TRANSFER_BYTES + 1,
    });
    await fireEvent.change(input!, { target: { files: [file] } });
    expect(view.getByRole("alert").textContent).toContain(
      "exceeds the 64 GiB transfer limit",
    );
    expect(view.getByRole("alert").textContent).not.toContain("empty");
  });

  it("inspects an attachment before the user sends it", async () => {
    const onattach = vi.fn(async () => {});
    const onsend = vi.fn(async () => {});
    const view = render(Composer, { onattach, onsend });
    const file = new File(["private"], "attachment.txt", {
      type: "text/plain",
    });
    await fireEvent.change(
      view.container.querySelector('input[type="file"]')!,
      { target: { files: [file] } },
    );
    expect(onattach).toHaveBeenCalledWith(file);
    expect(onsend).not.toHaveBeenCalled();
  });

  it("shows a selected image and revokes its local preview when removed", async () => {
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
    });
    const input =
      view.container.querySelector<HTMLInputElement>('input[type="file"]');
    const file = new File(["image"], "holiday photo.png", {
      type: "image/png",
    });

    await fireEvent.change(input!, { target: { files: [file] } });

    const preview = view.container.querySelector<HTMLImageElement>(
      "img.attachment-thumbnail",
    );
    expect(preview?.src).toBe("blob:attachment-preview");
    expect(view.getByText("holiday photo.png")).toBeTruthy();

    await fireEvent.click(
      view.getByRole("button", { name: "Remove attachment" }),
    );
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:attachment-preview");
    expect(view.queryByText("holiday photo.png")).toBeNull();
  });

  it("resets the recording controls when microphone access ends", async () => {
    vi.useFakeTimers();
    let active = true;
    vi.spyOn(VoiceRecorder.prototype, "start").mockResolvedValue();
    vi.spyOn(VoiceRecorder.prototype, "active", "get").mockImplementation(
      () => active,
    );
    const view = render(Composer, { onsend: vi.fn(async () => {}) });
    try {
      await fireEvent.click(
        view.getByRole("button", { name: "Record a voice message" }),
      );
      active = false;
      await vi.advanceTimersByTimeAsync(250);
      expect(
        view.getByRole("button", { name: "Record a voice message" }),
      ).toBeTruthy();
      expect(view.getByRole("alert").textContent).toContain(
        "Microphone access ended",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores dropped files while a voice recording is active", async () => {
    vi.spyOn(VoiceRecorder.prototype, "start").mockResolvedValue();
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
    });
    await fireEvent.click(
      view.getByRole("button", { name: "Record a voice message" }),
    );
    const section = view.getByRole("region", { name: "Compose message" });
    await fireEvent.drop(section, {
      dataTransfer: {
        files: [new File(["x"], "unexpected.txt", { type: "text/plain" })],
      },
    });
    expect(view.queryByText("unexpected.txt")).toBeNull();
    expect(view.getByText("Recording voice message…")).toBeTruthy();
  });

  it("cancels voice capture when Android backgrounds the app", async () => {
    vi.spyOn(VoiceRecorder.prototype, "start").mockResolvedValue();
    const cancel = vi.spyOn(VoiceRecorder.prototype, "cancel");
    const view = render(Composer, { onsend: vi.fn(() => Promise.resolve()) });
    await fireEvent.click(
      view.getByRole("button", { name: "Record a voice message" }),
    );
    await fireEvent(window, new Event("secure-comms-background"));
    expect(cancel).toHaveBeenCalledOnce();
    expect(view.queryByText("Recording voice message…")).toBeNull();
    expect(
      view.queryByRole("button", { name: "Remove attachment" }),
    ).toBeNull();
  });
});
