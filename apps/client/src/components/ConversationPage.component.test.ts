import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Message } from "../lib/types";
import ConversationPage from "./ConversationPage.svelte";

function message(messageId: string, direction: "sent" | "received"): Message {
  return {
    messageId,
    direction,
    receivedAt: "2026-08-14T12:00:00Z",
    fromDisplayName: direction === "sent" ? "You" : "Peer",
    payload: { kind: "chat", body: `Message ${messageId}` },
  };
}

function pageProps(messages: Message[]) {
  return {
    pairingId: "pair-a",
    relationshipId: "rel-a",
    peerLabel: "Peer",
    peerVerified: true,
    peerActionsReady: true,
    contextAvailable: true,
    messagesReady: true,
    localServiceState: "connected",
    contacts: [
      {
        relationshipId: "rel-a",
        pairingId: "pair-a",
        nickname: "Peer",
        verified: true,
        lastSeenAt: "2026-08-14T12:00:00Z",
      },
    ],
    messages,
    onsend: vi.fn(() => Promise.resolve()),
  };
}

function setScrollableMetrics(element: HTMLElement, height: () => number) {
  Object.defineProperties(element, {
    scrollHeight: { configurable: true, get: height },
    clientHeight: { configurable: true, value: 200 },
  });
}

describe("ConversationPage timeline", () => {
  it("offers contact actions in the body without a disabled message input", async () => {
    const add = vi.fn();
    const contacts = vi.fn();
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        pairingId: "",
        onaddcontact: add,
        ontogglecontacts: contacts,
      },
    });
    expect(view.getByText("Choose a contact")).toBeTruthy();
    expect(view.queryByRole("textbox", { name: "Message" })).toBeNull();
    await fireEvent.click(view.getByRole("button", { name: "Add contact" }));
    await fireEvent.click(view.getByRole("button", { name: "View contacts" }));
    expect(add).toHaveBeenCalledOnce();
    expect(contacts).toHaveBeenCalledOnce();
  });
  beforeEach(() => {
    localStorage.clear();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({
        matches: false,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
  });

  it("keeps reading position in memory while switching contacts", async () => {
    localStorage.setItem(
      "secure-comms-conversation-scroll-v1",
      JSON.stringify({
        version: 1,
        scope: "pair-a",
        scrollTop: 250,
        distanceFromBottom: 550,
        atBottom: false,
      }),
    );
    let contentHeight = 1_000;
    const initialMessages = [message("one", "received")];
    const view = render(ConversationPage, {
      props: { ...pageProps(initialMessages), messagesReady: false },
    });
    const timeline = view.getByLabelText("Conversation messages");
    setScrollableMetrics(timeline, () => contentHeight);

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(timeline.scrollTop).toBe(0);
    await view.rerender(pageProps(initialMessages));
    await waitFor(() => expect(timeline.scrollTop).toBe(800));
    expect(
      localStorage.getItem("secure-comms-conversation-scroll-v1"),
    ).toBeNull();
    timeline.scrollTop = 250;
    await fireEvent.scroll(timeline);
    await view.rerender({
      ...pageProps([message("other", "received")]),
      pairingId: "pair-b",
      relationshipId: "rel-b",
    });
    await waitFor(() => expect(timeline.scrollTop).toBe(800));
    await view.rerender(pageProps(initialMessages));
    await waitFor(() => expect(timeline.scrollTop).toBe(250));
    expect(
      view.getByRole("button", { name: "Jump to latest message" }),
    ).toBeTruthy();

    contentHeight = 1_100;
    await view.rerender({
      ...pageProps([...initialMessages, message("two", "received")]),
    });
    await waitFor(() =>
      expect(
        view.getByRole("button", {
          name: "Jump to latest message, 1 new message",
        }),
      ).toBeTruthy(),
    );
  });

  it("jumps to the tail and follows a newly sent message", async () => {
    let contentHeight = 1_000;
    const initialMessages = [message("one", "received")];
    const view = render(ConversationPage, {
      props: pageProps(initialMessages),
    });
    const timeline = view.getByLabelText("Conversation messages");
    setScrollableMetrics(timeline, () => contentHeight);
    Object.defineProperty(timeline, "scrollTo", {
      configurable: true,
      value: vi.fn(({ top }: ScrollToOptions) => {
        timeline.scrollTop = Number(top);
      }),
    });
    await waitFor(() => expect(timeline.scrollTop).toBe(800));

    timeline.scrollTop = 100;
    await fireEvent.scroll(timeline);
    await fireEvent.click(
      view.getByRole("button", { name: "Jump to latest message" }),
    );
    expect(timeline.scrollTop).toBe(800);

    timeline.scrollTop = 100;
    await fireEvent.scroll(timeline);
    contentHeight = 1_100;
    await view.rerender({
      ...pageProps([...initialMessages, message("two", "sent")]),
    });
    await waitFor(() => expect(timeline.scrollTop).toBe(900));
  });

  it("uses an explicit text label for starting a private stream", () => {
    const view = render(ConversationPage, {
      props: pageProps([]),
    });

    expect(
      view.getByRole("button", { name: "Send presentation request" })
        .textContent,
    ).toContain("Invite to present");
  });

  it("keeps workspace navigation and peer trust state discoverable", async () => {
    const view = render(ConversationPage, {
      props: pageProps([]),
    });

    const composer = view.getByRole("region", { name: "Compose message" });
    const header = view.container.querySelector(".conversation-head");
    expect(
      header?.querySelector('[aria-label="Open contacts"]'),
    ).toBeInstanceOf(HTMLButtonElement);
    expect(
      view.getByRole("button", { name: "Save history" }).textContent,
    ).toContain("Save history");
    expect(
      header?.querySelector('[aria-label="Open settings"]'),
    ).toBeInstanceOf(HTMLButtonElement);
    expect(composer.querySelector('[aria-label="Open contacts"]')).toBeNull();
    expect(composer.querySelector('[aria-label="Open settings"]')).toBeNull();
    expect(view.getByText("Verified")).toBeTruthy();
    expect(view.container.querySelector(".peer-avatar")?.textContent).toBe("P");
    expect(
      view.getByRole("log", { name: "Conversation messages" }),
    ).toBeTruthy();

    await view.rerender({ ...pageProps([]), peerVerified: false });
    expect(view.getByText("Verify contact")).toBeTruthy();
    expect(
      view.container.querySelector(".trust-state-dot")?.classList,
    ).not.toContain("verified");
  });

  it("uses the contact nickname and local identity above chat bubbles", () => {
    const view = render(ConversationPage, {
      props: {
        ...pageProps([
          message("incoming", "received"),
          message("outgoing", "sent"),
        ]),
        peerLabel: "Work laptop",
        identityName: "My desktop",
      },
    });
    const authors = Array.from(
      view.container.querySelectorAll(".message-head strong"),
      (element) => element.textContent,
    );

    expect(view.getByRole("heading", { name: "Work laptop" })).toBeTruthy();
    expect(authors).toEqual(["Work laptop", "My desktop"]);
  });

  it("opens compact stream controls when an invitation becomes connected", async () => {
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        callLive: true,
        mediaState: {
          callState: "incoming",
          incoming: { sessionId: "media-session" },
        },
      },
    });

    await view.rerender({
      ...pageProps([]),
      callLive: true,
      mediaState: { callState: "connected", incoming: null },
    });

    expect(view.getByLabelText("Presentation controls").hidden).toBe(false);
    expect(view.getByRole("button", { name: "Start sharing" })).toBeTruthy();
  });

  it("provides visible controls for closing either sidebar", async () => {
    const close = vi.fn();
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        contactsOpen: true,
        onclosepanels: close,
      },
    });

    const contactsClose = view.container.querySelector(
      "#contacts-sidebar .sidebar-close",
    );
    expect(contactsClose).toBeInstanceOf(HTMLButtonElement);
    await fireEvent.click(contactsClose as HTMLButtonElement);
    expect(close).toHaveBeenCalledTimes(1);

    await view.rerender({
      ...pageProps([]),
      contactsOpen: false,
      settingsOpen: true,
      onclosepanels: close,
    });
    const settingsClose = view.container.querySelector(
      "#settings-sidebar .sidebar-close",
    );
    expect(settingsClose).toBeInstanceOf(HTMLButtonElement);
    await fireEvent.click(settingsClose as HTMLButtonElement);
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("pins a named pairing setup above the conversation and in contacts", async () => {
    const resume = vi.fn();
    const copy = vi.fn();
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        contactsOpen: true,
        pairingSetupActive: true,
        pairingSetupName: "Casey",
        pairingSetupHandshake: "securecomms://connect?profile=mine",
        onresumepairing: resume,
        oncopy: copy,
      },
    });

    expect(view.getByLabelText("Contact pairing setup").textContent).toContain(
      "Finish pairing Casey",
    );
    expect(view.getByText("Pairing setup incomplete")).toBeTruthy();

    await fireEvent.click(
      view.getByRole("button", { name: "Continue pairing" }),
    );
    expect(resume).toHaveBeenCalledTimes(1);

    await fireEvent.click(view.getByRole("button", { name: "Copy my link" }));
    expect(copy).toHaveBeenCalledWith(
      "securecomms://connect?profile=mine",
      "Pairing link copied. Clear your clipboard after sharing.",
    );
  });

  it("labels successful pairing as verification instead of unfinished pairing", () => {
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        pairingSetupActive: true,
        pairingSetupName: "Casey",
        pairingSetupStep: 2,
      },
    });

    expect(view.queryByLabelText("Contact pairing setup")).toBeNull();
    expect(view.getByLabelText("Identity verification").textContent).toContain(
      "Pairing complete · verify Casey",
    );
    expect(view.getByRole("button", { name: "Verify identity" })).toBeTruthy();
  });
});
