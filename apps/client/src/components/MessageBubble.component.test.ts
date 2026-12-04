import { fireEvent, render, within } from "@testing-library/svelte";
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

describe("MessageBubble timestamps", () => {
  it.each(["sent", "received"] as const)(
    "shows a semantic timestamp for %s chat messages",
    (direction) => {
      const receivedAt = "2026-08-14T12:00:00.000Z";
      const view = render(MessageBubble, {
        message: {
          messageId: "timestamp-message",
          direction,
          receivedAt,
          fromDisplayName: "Contact",
          payload: { kind: "chat", text: "Hello" },
        },
      });

      const time = view.container.querySelector("time");
      expect(time?.dateTime).toBe(receivedAt);
      expect(time?.parentElement?.textContent?.includes("·")).toBe(
        direction === "sent",
      );
    },
  );
});

describe("MessageBubble file previews", () => {
  it("offers a direct save action for a completed received file", async () => {
    const item = transfer({ outgoing: false, downloadUrl: "/download" });
    const onsave = vi.fn();
    const view = render(MessageBubble, { transfer: item, onsave });

    await fireEvent.click(view.getByRole("button", { name: /^Save file/u }));

    expect(onsave).toHaveBeenCalledWith(item);
  });

  it("puts receive decisions in the file action bar and submits the original commitment", async () => {
    const onreceive = vi.fn();
    const transferId = "file_consent_transfer";
    const message: Message = {
      messageId: "original-offer",
      direction: "received",
      receivedAt: "2026-08-14T12:00:00Z",
      fromDisplayName: "Contact",
      payload: {
        kind: "file_offer",
        transferId,
        contentSha256: "a".repeat(64),
        size: 42,
      },
    };
    const view = render(MessageBubble, {
      message,
      transfer: transfer({
        transferId,
        outgoing: false,
        complete: false,
        receivedChunks: 0,
        previewUrl: "",
      }),
      onreceive,
      canChooseDestination: true,
    });
    expect(view.getByText(/Waiting for your approval/u)).toBeTruthy();
    expect(view.getByText("42 bytes")).toBeTruthy();
    expect(view.queryByRole("progressbar")).toBeNull();
    const actions = within(view.getByRole("group", { name: "File actions" }));
    for (const [name, choice] of [
      ["Open for this session", "sessionMemory"],
      ["Keep encrypted in app", "encryptedCache"],
      ["Save to a file…", "selectedDestination"],
      ["Decline", "decline"],
    ] as const) {
      await fireEvent.click(actions.getByRole("button", { name }));
      expect(onreceive).toHaveBeenLastCalledWith({
        offerId: "original-offer",
        commitment: { transferId, contentSha256: "a".repeat(64), size: 42 },
        choice,
      });
    }
  });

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
    const onreply = vi.fn();
    const message: Message = {
      messageId: "copy-message",
      direction: "received",
      receivedAt: "2026-08-14T12:00:00Z",
      fromDisplayName: "Peer",
      payload: { kind: "chat", body: "Copy me" },
    };
    const view = render(MessageBubble, { message, oncopy, onreply });
    const trigger = view.getByLabelText("Message options");

    await fireEvent.click(view.getByRole("button", { name: "Reply" }));
    expect(onreply).toHaveBeenCalledWith(message);

    await fireEvent.click(trigger);
    const disclosure = trigger.closest("details");
    expect(disclosure?.open).toBe(true);
    await fireEvent.click(view.getByRole("button", { name: "Copy text" }));

    expect(oncopy).toHaveBeenCalledWith("Copy me", undefined);
    expect(disclosure?.open).toBe(false);
  });
});
