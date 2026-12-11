import { fireEvent, render, waitFor } from "@testing-library/svelte";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

function swipe(
  target: EventTarget,
  start: { clientX: number; clientY: number },
  end: { clientX: number; clientY: number },
) {
  const dispatch = (
    type: string,
    touches: Array<{ clientX: number; clientY: number }>,
    changedTouches: Array<{ clientX: number; clientY: number }>,
  ) => {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { touches, changedTouches });
    target.dispatchEvent(event);
  };
  dispatch("touchstart", [start], []);
  dispatch("touchend", [], [end]);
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

  afterEach(() => {
    Reflect.deleteProperty(Element.prototype, "requestFullscreen");
    Reflect.deleteProperty(document, "exitFullscreen");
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
      view.getByRole("button", { name: "Invite to present" }).textContent,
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
    const saveHistory = view.getByRole("button", { name: "Save history" });
    expect(saveHistory.querySelector('svg[aria-hidden="true"]')).not.toBeNull();
    expect(saveHistory.textContent?.trim()).toBe("");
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
    expect(view.getByText("Unverified")).toBeTruthy();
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
          incoming: [{ sessionId: "media-session" }],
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

  it("rings several callers at once and answers each request by id", async () => {
    const onaccept = vi.fn();
    const onreject = vi.fn();
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        callLive: true,
        onaccept,
        onreject,
        mediaState: {
          callState: "incoming",
          incoming: [
            {
              sessionId: "ring-alice",
              pairingId: "pair-alice",
              callerName: "Alice",
            },
            { sessionId: "ring-bob", pairingId: "pair-bob", callerName: "Bob" },
          ],
        },
      },
    });

    expect(view.getByLabelText("Presentation request from Alice")).toBeTruthy();
    expect(view.getByLabelText("Presentation request from Bob")).toBeTruthy();

    await fireEvent.click(
      view.getByRole("button", { name: "Accept call from Alice" }),
    );
    expect(onaccept).toHaveBeenCalledWith("ring-alice");
    await fireEvent.click(
      view.getByRole("button", { name: "Decline call from Bob" }),
    );
    expect(onreject).toHaveBeenCalledWith("ring-bob");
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

  it("escape closes presentation tools before leaving presentation mode", async () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("pointer: coarse"),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        callLive: true,
        mediaState: {
          callState: "streaming",
          localStream: {} as MediaStream,
          remoteReady: true,
          screenEnabled: true,
          quality: "balanced",
        },
      },
    });

    await fireEvent.click(
      view.getByRole("button", { name: "Enter full screen" }),
    );
    const page = view.container.querySelector(".communications-page");
    expect(page?.classList.contains("presentation-mode")).toBe(true);

    const toolsToggle = view.getByRole("button", { name: "Sharing controls" });
    await fireEvent.click(toolsToggle);
    expect(toolsToggle.getAttribute("aria-expanded")).toBe("true");

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(
      view
        .getByRole("button", { name: "Sharing controls" })
        .getAttribute("aria-expanded"),
    ).toBe("false");
    expect(document.activeElement?.getAttribute("aria-label")).toBe(
      "Sharing controls",
    );
    expect(page?.classList.contains("presentation-mode")).toBe(true);

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(page?.classList.contains("presentation-mode")).toBe(false);
  });

  it("expands chat as a sidebar in the app's own full screen", async () => {
    // The stage must use the app's own overlay, never the browser's API.
    const requestFullscreen = vi.fn();
    const exitFullscreen = vi.fn();
    Object.defineProperty(Element.prototype, "requestFullscreen", {
      configurable: true,
      value: requestFullscreen,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitFullscreen,
    });
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        callLive: true,
        mediaState: {
          callState: "streaming",
          localStream: {} as MediaStream,
          remoteReady: true,
          screenEnabled: true,
          quality: "balanced",
        },
      },
    });

    const core = view.container.querySelector(
      ".conversation-core",
    ) as HTMLElement;

    await fireEvent.click(
      view.getByRole("button", { name: "Enter full screen" }),
    );
    await waitFor(() =>
      expect(
        view.container
          .querySelector(".communications-page")
          ?.classList.contains("presentation-mode"),
      ).toBe(true),
    );
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(exitFullscreen).not.toHaveBeenCalled();

    // Chat and its composer stay mounted inside the expanded core as a
    // collapsible sidebar instead of dropping out of the stage.
    const chat = view.container.querySelector("#stream-chat") as HTMLElement;
    expect(core.contains(chat)).toBe(true);
    expect(chat.hidden).toBe(true);
    expect(core.classList.contains("presentation-chat-open")).toBe(false);

    await fireEvent.click(view.getByRole("button", { name: "Open messages" }));
    expect(chat.hidden).toBe(false);
    expect(core.classList.contains("presentation-chat-open")).toBe(true);
    expect(view.getByRole("button", { name: "Close messages" })).toBeTruthy();
    expect(chat.contains(view.getByRole("textbox", { name: "Message" }))).toBe(
      true,
    );

    // Escape collapses the sidebar before leaving the app's full screen.
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(chat.hidden).toBe(true);
    expect(
      view.container
        .querySelector(".communications-page")
        ?.classList.contains("presentation-mode"),
    ).toBe(true);

    await fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(
        view.container
          .querySelector(".communications-page")
          ?.classList.contains("presentation-mode"),
      ).toBe(false),
    );
    expect(requestFullscreen).not.toHaveBeenCalled();
    expect(exitFullscreen).not.toHaveBeenCalled();
  });

  it("leaves full screen automatically when the stream closes", async () => {
    const view = render(ConversationPage, {
      props: {
        ...pageProps([]),
        callLive: true,
        mediaState: {
          callState: "streaming",
          localStream: {} as MediaStream,
          remoteReady: true,
          screenEnabled: true,
          quality: "balanced",
        },
      },
    });

    await fireEvent.click(
      view.getByRole("button", { name: "Enter full screen" }),
    );
    const page = view.container.querySelector(".communications-page");
    await waitFor(() =>
      expect(page?.classList.contains("presentation-mode")).toBe(true),
    );

    // The stream closes while the call is still live: the app's full screen
    // ends by itself instead of trapping the user on an empty stage.
    await view.rerender({
      ...pageProps([]),
      callLive: true,
      mediaState: { callState: "connected" },
    });
    await waitFor(() =>
      expect(page?.classList.contains("presentation-mode")).toBe(false),
    );
  });

  it("opens and closes side panels with touch swipes on drawer viewports", async () => {
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn((query: string) => ({
        matches: query.includes("max-width: 1100px"),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      })),
    });
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 390,
    });
    const togglecontacts = vi.fn();
    const togglesettings = vi.fn();
    const closepanels = vi.fn();
    const props = {
      ...pageProps([]),
      ontogglecontacts: togglecontacts,
      ontogglesettings: togglesettings,
      onclosepanels: closepanels,
    };
    const view = render(ConversationPage, { props });
    const surface = view.container.querySelector(
      ".communications-page",
    ) as HTMLElement;

    // A swipe from the left edge opens Contacts.
    swipe(
      surface,
      { clientX: 8, clientY: 300 },
      { clientX: 220, clientY: 308 },
    );
    expect(togglecontacts).toHaveBeenCalledOnce();

    // A swipe from the right edge opens Settings.
    swipe(
      surface,
      { clientX: 382, clientY: 300 },
      { clientX: 180, clientY: 295 },
    );
    expect(togglesettings).toHaveBeenCalledOnce();

    // With a drawer open, swiping it toward its edge closes the panels.
    await view.rerender({ ...props, contactsOpen: true });
    swipe(
      surface,
      { clientX: 220, clientY: 300 },
      { clientX: 60, clientY: 304 },
    );
    expect(closepanels).toHaveBeenCalledOnce();
  });
});
