import { fireEvent, render } from "@testing-library/svelte";
import { describe, expect, it, vi } from "vitest";
import type { Message, Transfer } from "../lib/types";
import MessageBubble from "./MessageBubble.svelte";

function transfer(overrides: Partial<Transfer> = {}): Transfer {
  return {
    transferId: "transfer-a",
    fileName: "preview.png",
    totalChunks: 1,
    receivedChunks: 1,
    complete: true,
    outgoing: true,
    previewUrl: "blob:message-preview",
    mimeType: "image/png",
    ...overrides,
  };
}

describe("MessageBubble file previews", () => {
  it("opens a normalized image preview from the thumbnail", async () => {
    const onview = vi.fn();
    const item = transfer({ mimeType: " IMAGE/PNG; charset=binary " });
    const view = render(MessageBubble, { transfer: item, onview });

    expect(view.container.querySelector("img")).toBeTruthy();
    await fireEvent.click(
      view.getByRole("button", { name: "Preview preview.png" }),
    );
    expect(onview).toHaveBeenCalledWith(item);
  });

  it("falls back to a file badge after an image decode failure", async () => {
    const view = render(MessageBubble, { transfer: transfer() });

    await fireEvent.error(view.container.querySelector("img")!);

    expect(view.container.querySelector("img")).toBeNull();
    expect(
      view.queryByRole("button", { name: "Preview preview.png" }),
    ).toBeNull();
    expect(view.getByText("PNG")).toBeTruthy();
  });

  it("renders parameterized audio as an inline player", () => {
    const view = render(MessageBubble, {
      transfer: transfer({
        fileName: "voice.webm",
        mimeType: "audio/webm;codecs=opus",
      }),
    });

    expect(view.getByLabelText("Voice message").tagName).toBe("AUDIO");
  });

  it("uses the local contact name for file authors", () => {
    const view = render(MessageBubble, {
      transfer: transfer({ outgoing: false }),
      authorLabel: "Work laptop",
    });

    expect(
      view.container.querySelector(".message-head strong")?.textContent,
    ).toBe("Work laptop");
  });

  it("uses the durable offer id for actions while its preview is pending", async () => {
    const ondeletefile = vi.fn();
    const message: Message = {
      messageId: "file-message",
      direction: "sent",
      receivedAt: "2026-08-14T12:00:00Z",
      fromDisplayName: "You",
      payload: {
        kind: "file_offer",
        transferId: "allocated-transfer",
        fileName: "preview.png",
      },
    };
    const view = render(MessageBubble, {
      message,
      transfer: transfer({
        transferId: "pending-local-preview",
        complete: false,
        receivedChunks: 0,
      }),
      ondeletefile,
    });

    await fireEvent.click(view.getByLabelText("File options"));
    await fireEvent.click(
      view.getByRole("button", { name: "Delete for both" }),
    );

    expect(ondeletefile).toHaveBeenCalledWith("allocated-transfer");
  });
});

describe("MessageBubble author labels", () => {
  it("shows local aliases for message and reply authors", () => {
    const quoted: Message = {
      messageId: "quoted-message",
      direction: "received",
      receivedAt: "2026-08-14T12:00:00Z",
      fromDisplayName: "Authenticated device name",
      payload: { kind: "chat", body: "Earlier message" },
    };
    const message: Message = {
      messageId: "reply-message",
      direction: "sent",
      receivedAt: "2026-08-14T12:01:00Z",
      fromDisplayName: "Authenticated local name",
      payload: {
        kind: "chat",
        body: "Reply",
        replyTo: "quoted-message",
      },
    };
    const view = render(MessageBubble, {
      message,
      replyTarget: quoted,
      authorLabel: "My device",
      replyAuthorLabel: "Work laptop",
    });

    expect(
      view.container.querySelector(".message-head strong")?.textContent,
    ).toBe("My device");
    expect(
      view.container.querySelector(".reply-quote strong")?.textContent,
    ).toBe("Work laptop");
  });

  it("closes text-message options after an action", async () => {
    const oncopy = vi.fn();
    const message: Message = {
      messageId: "copy-message",
      direction: "received",
      receivedAt: "2026-08-14T12:00:00Z",
      fromDisplayName: "Peer",
      payload: { kind: "chat", body: "Copy me" },
    };
    const view = render(MessageBubble, { message, oncopy });
    const trigger = view.getByLabelText("Message options");

    await fireEvent.click(trigger);
    const disclosure = trigger.closest("details");
    expect(disclosure?.open).toBe(true);
    await fireEvent.click(view.getByRole("button", { name: "Copy text" }));

    expect(oncopy).toHaveBeenCalledWith("Copy me", undefined);
    expect(disclosure?.open).toBe(false);
  });
});
