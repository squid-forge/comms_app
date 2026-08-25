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

  it("keeps disabled guidance in the input without reserving a visible row", () => {
    const disabledReason = "Reconnect to the local service before sending.";
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
      disabled: true,
      disabledReason,
    });
    const input = view.getByLabelText("Message") as HTMLTextAreaElement;
    expect(input.placeholder).toBe(disabledReason);
    expect(input.getAttribute("aria-describedby")).toBe(
      "composer-disabled-reason",
    );
    expect(view.container.querySelector(".composer-error")).toBeNull();
    expect(
      view.getByRole("button", { name: "Send message" }).textContent?.trim(),
    ).toBe("");
  });

  it("places the Contacts and Settings controls after the text input", async () => {
    const ontogglecontacts = vi.fn();
    const ontogglesettings = vi.fn();
    const view = render(Composer, {
      onsend: vi.fn(() => Promise.resolve()),
      ontogglecontacts,
      ontogglesettings,
    });
    const input = view.getByLabelText("Message");
    const contacts = view.getByRole("button", { name: "Open contacts" });
    const settings = view.getByRole("button", { name: "Open settings" });
    expect(
      input.compareDocumentPosition(contacts) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    expect(
      input.compareDocumentPosition(settings) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).not.toBe(0);
    await fireEvent.click(contacts);
    await fireEvent.click(settings);
    expect(ontogglecontacts).toHaveBeenCalledTimes(1);
    expect(ontogglesettings).toHaveBeenCalledTimes(1);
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
      "larger than the 64 GiB transfer limit",
    );
    expect(view.getByRole("alert").textContent).not.toContain("empty");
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
});
