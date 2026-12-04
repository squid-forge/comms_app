<script lang="ts">
  import { onMount, tick } from "svelte";
  import "./ConversationPage.css";
  import "./ConversationNotifications.css";
  import CallPanel from "./CallPanel.svelte";
  import Composer from "./Composer.svelte";
  import ConversationHeader from "./ConversationHeader.svelte";
  import ContactsSidebar from "./ContactsSidebar.svelte";
  import FirstRunDialog from "./FirstRunDialog.svelte";
  import type { FileReceiveDecision } from "../lib/fileConsent";
  import Icon from "./Icon.svelte";
  import MessageBubble from "./MessageBubble.svelte";
  import SettingsSidebar from "./SettingsSidebar.svelte";
  import type { Contact } from "../lib/contacts";
  import {
    DEFAULT_APPEARANCE,
    type Accent,
    type ContrastMode,
    type ThemeMode,
    type UiScale,
  } from "../lib/appearance";
  import { findReplyTarget } from "../lib/replyState";
  import { callMediaSummary } from "../lib/mediaFlow";
  import {
    createConversationScrollSnapshot,
    isNearConversationBottom,
    newReceivedMessageCount,
    restoredConversationScrollTop,
    shouldFollowConversationTail,
    type ConversationScrollSnapshot,
  } from "../lib/conversationScroll";
  import {
    emptyInfrastructureMetrics,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import { DRAWER_VIEWPORT_QUERY } from "../lib/uiLayout";
  import type { FileTransferPresentation } from "../lib/transferSync";
  import type { UiLogEntry } from "../lib/uiDiagnostics";
  import type {
    CaptureCapabilities,
    MediaView,
    Message,
    Notice,
    PlatformInfo,
    ShareOptions,
    Transfer,
  } from "../lib/types";
  export let peerLabel = "Not paired";
  export let relationshipId = "";
  export let pairingId = "";
  export let peerVerified = false;
  export let peerActionsReady = false;
  export let notice: Notice = null;
  export let localServiceState = "starting";
  export let contextAvailable = false;
  export let callLive = false;
  export let mediaState: MediaView = { callState: "idle" };
  export let capabilities: Partial<CaptureCapabilities> = {};
  export let storageConfigured = false;
  export let canChooseDestination = false;
  export let historyTrimmed = false;
  export let messages: Message[] = [];
  export let messagesReady = false;
  export let fileTransferPresentation: FileTransferPresentation = {
    byMessageId: new Map(),
    unlinked: [],
  };
  export let conversationBusy = false;
  export let callBusy = false;
  export let contacts: Contact[] = [];
  export let contactsOpen = false;
  export let settingsOpen = false;
  export let uiLogs: UiLogEntry[] = [];
  export let localStatusOk = false;
  export let localStatusLabel = "";
  export let identityName = "";
  export let identityConfigured = true;
  export let identityBusy = false;
  export let peerStatus = "";
  export let storageLabel = "";
  export let platform: PlatformInfo | null = null;
  export let storageBusy = "";
  export let callStateLabel = "";
  export let infrastructureMetrics: InfrastructureMetricsView =
    emptyInfrastructureMetrics();
  export let themeMode: ThemeMode = DEFAULT_APPEARANCE.theme;
  export let accent: Accent = DEFAULT_APPEARANCE.accent;
  export let customBase = "";
  export let customAccent = "";
  export let contrastMode: ContrastMode = DEFAULT_APPEARANCE.contrast;
  export let uiScale: UiScale = DEFAULT_APPEARANCE.scale;
  export let removeFileMetadata = true;
  export let unpairBusy = false;
  export let conversationClearBusy: "" | "local" | "both" = "";
  export let replyingTo: Message | null = null;
  export let pairingSetupActive = false;
  export let pairingSetupName = "";
  export let pairingSetupStep: 1 | 2 = 1;
  export let pairingSetupHandshake = "";
  export let ontogglecontacts: () => void = () => {};
  export let ontogglesettings: () => void = () => {};
  export let onclosepanels: () => void = () => {};
  export let ondismissnotice: () => void = () => {};
  export let onaddcontact: () => void = () => {};
  export let onresumepairing: () => void = () => {};
  export let onselectcontact: (contact: Contact) => void = () => {};
  export let onremovecontact: (contact: Contact) => void = () => {};
  export let onclearlogs: () => void = () => {};
  export let oncopylogs: () => void = () => {};
  export let onsaveidentity: () => boolean | Promise<boolean> = () => false;
  export let onchoosedirectory: () => void | Promise<unknown> = () => {};
  export let oncleardirectory: () => void | Promise<unknown> = () => {};
  export let onappearancechange: () => void = () => {};
  export let onfileprivacychange: () => void = () => {};
  export let onclearlocalchat: () => void | Promise<unknown> = () => {};
  export let onclearbothchat: () => void | Promise<unknown> = () => {};
  export let onclearkeys: () => void | Promise<unknown> = () => {};
  export let onendsession: (() => Promise<void>) | undefined = undefined;
  export let endingSession = false;
  export let onsaveconversation: () => void | Promise<unknown> = () => {};
  export let onstartcall: () => void | Promise<unknown> = () => {};
  export let onready: (
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    remoteFrame: HTMLImageElement,
    remoteProgressiveFrame: HTMLCanvasElement,
  ) => void = () => {};
  export let onaccept: () => void | Promise<unknown> = () => {};
  export let onreject: () => void | Promise<unknown> = () => {};
  export let onhangup: () => void | Promise<unknown> = () => {};
  export let onshare: (
    options: ShareOptions,
  ) => void | Promise<unknown> = () => {};
  export let onstopshare: () => void | Promise<unknown> = () => {};
  export let onqualitychange: (
    quality: string,
  ) => void | Promise<unknown> = () => {};
  export let onopenpermissions: () => void | Promise<unknown> = () => {};
  export let onretry: () => void | Promise<unknown> = () => {};
  export let onview: (transfer: Transfer) => void = () => {};
  export let onreceivefile:
    ((decision: FileReceiveDecision) => void | Promise<unknown>) | null = null;
  export let oncopy: (
    value: string,
    message?: string,
  ) => void | Promise<unknown> = () => {};
  export let onsavefile: (
    transfer: Transfer,
  ) => void | Promise<unknown> = () => {};
  export let onremovefile: (id: string) => void | Promise<unknown> = () => {};
  export let onpausefile: (
    transfer: Transfer,
    paused: boolean,
  ) => void | Promise<unknown> = () => {};
  export let ondeletemessage: (
    id: string,
  ) => void | Promise<unknown> = () => {};
  export let ondeletefile: (id: string) => void | Promise<unknown> = () => {};
  export let onattachnote: (
    id: string,
    note: string,
  ) => void | Promise<unknown> = () => {};
  export let onreply: (message: Message) => void = () => {};
  export let onjumptoreply: (messageId: string) => void = () => {};
  export let onattach: (file: File) => Promise<void> = async () => {};
  export let onsend: (
    body: string,
    file: File | null,
    replyTo: string,
  ) => Promise<void>;
  export let oncancelreply: () => void = () => {};
  let messagesElement: HTMLElement;
  let drawerViewport = false;
  let callPanelOpen = false;
  let observedCallState = mediaState.callState;
  let incomingCallAction = "";
  let ongoingCallAction = "";
  let activeScrollScope = "";
  const scrollPositions = new Map<string, ConversationScrollSnapshot>();
  let storedScroll: ConversationScrollSnapshot | null = null;
  let scrollRestorePending = false;
  let renderedMessageIds = new Set<string>();
  let scrollRenderSequence = 0;
  let atLatestMessage = true;
  let showJumpToLatest = false;
  let newMessagesBelow = 0;
  $: drawerOpen = drawerViewport && (contactsOpen || settingsOpen);
  $: if (!callLive || mediaState.callState === "idle") callPanelOpen = false;
  $: if (
    mediaState.callState === "streaming" ||
    mediaState.remoteReady ||
    mediaState.localStream
  )
    callPanelOpen = true;
  $: synchronizeCallPanelAfterStateChange(mediaState.callState);
  $: if (!mediaState.incoming) incomingCallAction = "";
  $: if (!callLive) ongoingCallAction = "";
  $: ongoingCallDetail = callMediaSummary(mediaState);
  $: synchronizeConversationScroll(
    pairingId,
    messagesReady,
    messages,
    fileTransferPresentation.unlinked,
  );
  function synchronizeCallPanelAfterStateChange(callState: string) {
    if (callState === observedCallState) return;
    if (
      callState === "connected" &&
      (observedCallState === "incoming" || observedCallState === "inviting")
    ) {
      callPanelOpen = true;
    }
    observedCallState = callState;
  }
  function messageAuthor(message: Message | null): string {
    if (!message) return "";
    if (message.direction === "received") return peerLabel;
    return identityName.trim() || message.fromDisplayName || "You";
  }
  function scrollMetrics() {
    return {
      scrollTop: messagesElement?.scrollTop || 0,
      scrollHeight: messagesElement?.scrollHeight || 0,
      clientHeight: messagesElement?.clientHeight || 0,
    };
  }
  function refreshScrollControls() {
    if (!messagesElement) return;
    atLatestMessage = isNearConversationBottom(scrollMetrics());
    showJumpToLatest =
      (messages.length > 0 || fileTransferPresentation.unlinked.length > 0) &&
      !atLatestMessage;
    if (atLatestMessage) newMessagesBelow = 0;
  }
  function setScrollTop(top: number, smooth = false) {
    if (!messagesElement) return;
    const boundedTop = Math.max(
      0,
      Math.min(
        top,
        messagesElement.scrollHeight - messagesElement.clientHeight,
      ),
    );
    if (smooth && typeof messagesElement.scrollTo === "function") {
      messagesElement.scrollTo({ top: boundedTop, behavior: "smooth" });
    } else {
      messagesElement.scrollTop = boundedTop;
    }
    handleMessagesScroll();
  }
  function jumpToLatest() {
    newMessagesBelow = 0;
    setScrollTop(messagesElement?.scrollHeight || 0, true);
  }
  function handleMessagesScroll() {
    refreshScrollControls();
  }

  function activateScrollScope(scope: string) {
    if (scope === activeScrollScope) return false;
    if (activeScrollScope && messagesElement && !scrollRestorePending) {
      scrollPositions.delete(activeScrollScope);
      scrollPositions.set(
        activeScrollScope,
        createConversationScrollSnapshot(scrollMetrics()),
      );
      if (scrollPositions.size > 64) {
        const oldest = scrollPositions.keys().next().value;
        if (oldest !== undefined) scrollPositions.delete(oldest);
      }
    }
    activeScrollScope = scope;
    storedScroll = scrollPositions.get(scope) ?? null;
    scrollRestorePending = Boolean(scope);
    renderedMessageIds = new Set();
    newMessagesBelow = 0;
    showJumpToLatest = false;
    atLatestMessage = true;
    return true;
  }

  function synchronizeConversationScroll(
    scope: string,
    available: boolean,
    nextMessages: Message[],
    nextTransfers: Transfer[],
  ) {
    const scopeChanged = activateScrollScope(scope);
    const wasNearBottom =
      scopeChanged ||
      !messagesElement ||
      isNearConversationBottom(scrollMetrics());
    const addedMessages = scopeChanged
      ? []
      : nextMessages.filter(
          (message) => !renderedMessageIds.has(message.messageId),
        );
    renderedMessageIds = new Set(
      nextMessages.map((message) => message.messageId),
    );
    const hasItems = nextMessages.length > 0 || nextTransfers.length > 0;
    const sequence = ++scrollRenderSequence;

    void tick().then(() => {
      if (sequence !== scrollRenderSequence || scope !== activeScrollScope)
        return;
      if (!messagesElement) return;

      if (scrollRestorePending) {
        if (!available || !hasItems) {
          refreshScrollControls();
          return;
        }
        scrollRestorePending = false;
        const top = storedScroll
          ? restoredConversationScrollTop(scrollMetrics(), storedScroll)
          : messagesElement.scrollHeight;
        storedScroll = null;
        setScrollTop(top);
        return;
      }

      if (!hasItems) {
        newMessagesBelow = 0;
        setScrollTop(0);
        return;
      }

      if (
        addedMessages.length > 0 &&
        shouldFollowConversationTail(wasNearBottom, addedMessages)
      ) {
        setScrollTop(messagesElement.scrollHeight);
        return;
      }

      newMessagesBelow = Math.min(
        99,
        newMessagesBelow + newReceivedMessageCount(addedMessages),
      );
      refreshScrollControls();
    });
  }

  async function actOnIncomingCall(
    name: string,
    action: () => void | Promise<unknown>,
  ) {
    if (incomingCallAction) return;
    incomingCallAction = name;
    try {
      await action();
    } finally {
      incomingCallAction = "";
    }
  }

  async function actOnOngoingCall(
    name: string,
    action: () => void | Promise<unknown>,
  ) {
    if (ongoingCallAction) return;
    ongoingCallAction = name;
    try {
      await action();
    } finally {
      ongoingCallAction = "";
    }
  }

  function closeDrawers() {
    const returnFocusId = settingsOpen
      ? "conversation-settings-toggle"
      : "conversation-contacts-toggle";
    onclosepanels();
    void tick().then(() => document.getElementById(returnFocusId)?.focus());
  }

  function handleDrawerKeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" || !drawerOpen) return;
    event.preventDefault();
    closeDrawers();
  }

  onMount(() => {
    try {
      localStorage.removeItem("secure-comms-conversation-scroll-v1");
    } catch {
      // The browser can disable local storage.
    }
    const media = window.matchMedia(DRAWER_VIEWPORT_QUERY);
    const sync = () => (drawerViewport = media.matches);
    sync();
    media.addEventListener("change", sync);
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            if (scrollRestorePending) return;
            if (atLatestMessage && messagesElement)
              setScrollTop(messagesElement.scrollHeight);
            else refreshScrollControls();
          });
    if (messagesElement) resizeObserver?.observe(messagesElement);
    return () => {
      media.removeEventListener("change", sync);
      resizeObserver?.disconnect();
    };
  });
</script>

<svelte:window onkeydown={handleDrawerKeydown} />

<main class="communications-page">
  <ConversationHeader
    {peerLabel}
    {pairingId}
    {peerVerified}
    {peerStatus}
    {peerActionsReady}
    {notice}
    {contactsOpen}
    {settingsOpen}
    {conversationBusy}
    {storageConfigured}
    hasMessages={messages.length > 0}
    {callLive}
    {callBusy}
    {ondismissnotice}
    {ontogglecontacts}
    {ontogglesettings}
    {onsaveconversation}
    {onstartcall}
    {infrastructureMetrics}
  />

  <div
    class="conversation-workspace"
    class:contacts-open={contactsOpen}
    class:settings-open={settingsOpen}
  >
    {#if contactsOpen}
      <ContactsSidebar
        {contacts}
        drawerMode={drawerViewport}
        activeRelationshipId={relationshipId}
        pendingContactName={pairingSetupStep === 1 && pairingSetupActive
          ? pairingSetupName
          : ""}
        onadd={onaddcontact}
        {onresumepairing}
        onselect={onselectcontact}
        onremove={onremovecontact}
        onclose={closeDrawers}
      />
    {/if}

    {#if drawerOpen}
      <button
        class="conversation-drawer-backdrop"
        aria-label="Close side panel"
        onclick={closeDrawers}
      ></button>
    {/if}

    <div class="conversation-core" inert={drawerOpen}>
      {#if pairingSetupActive || mediaState.incoming || callLive}
        <div class="conversation-notifications">
          {#if pairingSetupActive}
            <section
              class="conversation-notification pairing-notification"
              role="status"
              aria-label={pairingSetupStep === 2
                ? "Identity verification"
                : "Contact pairing setup"}
            >
              <span class="pairing-notification-icon" aria-hidden="true">
                <Icon name={pairingSetupStep === 2 ? "shield" : "user-plus"} />
              </span>
              <div class="conversation-notification__copy">
                <strong>
                  {pairingSetupStep === 2
                    ? `Pairing complete · verify ${pairingSetupName || "contact"}`
                    : `Finish pairing ${pairingSetupName || "new contact"}`}
                </strong>
                <span>
                  {pairingSetupStep === 2
                    ? "Pairing is complete. Verify the contact’s identity before sending."
                    : "The contact name and pasted link are retained while this app stays open."}
                </span>
              </div>
              <div class="conversation-notification__actions">
                <button
                  class="icon-label"
                  disabled={!pairingSetupHandshake}
                  onclick={() =>
                    oncopy(
                      pairingSetupHandshake,
                      "Pairing link copied. Clear your clipboard after sharing.",
                    )}
                >
                  <Icon name="copy" />Copy my link
                </button>
                <button class="primary icon-label" onclick={onresumepairing}>
                  <Icon name="user-plus" />{pairingSetupStep === 2
                    ? "Verify identity"
                    : "Continue pairing"}
                </button>
              </div>
            </section>
          {/if}

          {#if mediaState.incoming}
            <section
              class="conversation-notification incoming-call-notification"
              role="alert"
              aria-label="Presentation request"
            >
              <span class="call-live-dot" aria-hidden="true"></span>
              <div class="conversation-notification__copy">
                <strong>Presentation request</strong>
                <span>Accept to view or share screen, camera, or audio.</span>
              </div>
              <div class="conversation-notification__actions">
                <button
                  class="primary icon-label"
                  disabled={Boolean(incomingCallAction)}
                  onclick={() => actOnIncomingCall("accept", onaccept)}
                >
                  <Icon name="monitor" />{incomingCallAction === "accept"
                    ? "Accepting…"
                    : "Accept"}
                </button>
                <button
                  class="icon-label"
                  disabled={Boolean(incomingCallAction)}
                  onclick={() => actOnIncomingCall("reject", onreject)}
                >
                  <Icon name="close" />{incomingCallAction === "reject"
                    ? "Declining…"
                    : "Reject"}
                </button>
              </div>
            </section>
          {:else if callLive}
            <section
              class="conversation-notification ongoing-call-notification"
              aria-label="Active presentation"
            >
              <span class="call-live-dot" aria-hidden="true"></span>
              <div
                class="conversation-notification__copy"
                role="status"
                aria-live="polite"
              >
                <strong>{callStateLabel}</strong>
                <span>{ongoingCallDetail}</span>
              </div>
              <div class="conversation-notification__actions">
                <button
                  class="icon-label"
                  aria-pressed={callPanelOpen}
                  disabled={Boolean(ongoingCallAction)}
                  onclick={() => (callPanelOpen = !callPanelOpen)}
                >
                  <Icon name="monitor" />{callPanelOpen
                    ? "Hide stream panel"
                    : "Show stream panel"}
                </button>
                <button
                  class="danger-button icon-label"
                  disabled={Boolean(ongoingCallAction)}
                  onclick={() => actOnOngoingCall("hangup", onhangup)}
                >
                  <Icon name="close" />{ongoingCallAction === "hangup"
                    ? "Ending…"
                    : "End presentation"}
                </button>
              </div>
            </section>
          {/if}
        </div>
      {/if}

      <CallPanel
        state={mediaState}
        active={callPanelOpen}
        {capabilities}
        {onready}
        {onshare}
        {onstopshare}
        {onqualitychange}
        canOpenPermissionSettings={platform?.os === "android"}
        {onopenpermissions}
      />

      <section class="timeline">
        <h2 class="visually-hidden">Messages</h2>

        <div
          class="messages"
          bind:this={messagesElement}
          role="log"
          aria-label="Conversation messages"
          aria-live="polite"
          aria-relevant="additions"
          onscroll={handleMessagesScroll}
        >
          {#if historyTrimmed && contextAvailable}
            <p class="empty">
              Earlier messages were cleared from this conversation.
            </p>
          {/if}
          {#if localServiceState === "starting"}
            <p class="empty">Loading conversation…</p>
          {:else if !contextAvailable}
            <div class="empty-state">
              <span class="empty-state-icon" aria-hidden="true">
                <Icon name="refresh" size={24} />
              </span>
              <strong>Conversation unavailable</strong>
              <span>Reconnect to the local service to load messages.</span>
              <button class="icon-label" onclick={onretry}>
                <Icon name="refresh" />Retry connection
              </button>
            </div>
          {:else if messages.length === 0 && fileTransferPresentation.unlinked.length === 0}
            <div class="empty-state">
              <span class="empty-state-icon" aria-hidden="true">
                <Icon name={pairingId ? "message" : "user-plus"} size={24} />
              </span>
              <strong>
                {pairingId ? "No messages yet" : "Choose a contact"}
              </strong>
              <span>
                {pairingId
                  ? "Write a message or attach a file to begin."
                  : "Add a trusted contact or open your contacts to start a conversation."}
              </span>
              {#if !pairingId}
                <div class="empty-state-actions">
                  <button class="primary icon-label" onclick={onaddcontact}>
                    <Icon name="user-plus" />Add contact
                  </button>
                  <button
                    class="icon-label"
                    onclick={() => {
                      if (!contactsOpen) ontogglecontacts();
                    }}
                  >
                    <Icon name="contacts" />View contacts
                  </button>
                </div>
              {/if}
            </div>
          {/if}

          {#each messages as message (message.messageId)}
            {@const replyTarget = findReplyTarget(
              messages,
              message.payload.replyTo,
            )}
            {#if message.payload?.kind === "file_offer"}
              <MessageBubble
                {message}
                authorLabel={messageAuthor(message)}
                {replyTarget}
                replyAuthorLabel={messageAuthor(replyTarget)}
                transfer={fileTransferPresentation.byMessageId.get(
                  message.messageId,
                ) || null}
                {onview}
                onreceive={onreceivefile}
                {canChooseDestination}
                {oncopy}
                canPeerActions={peerActionsReady}
                onsave={onsavefile}
                onremove={onremovefile}
                onpause={onpausefile}
                {ondeletefile}
                onnote={onattachnote}
                {onreply}
                {onjumptoreply}
              />
            {:else}
              <MessageBubble
                {message}
                authorLabel={messageAuthor(message)}
                replyAuthorLabel={messageAuthor(replyTarget)}
                {oncopy}
                ondelete={ondeletemessage}
                canPeerActions={peerActionsReady}
                {onreply}
                {onjumptoreply}
                {replyTarget}
              />
            {/if}
          {/each}

          {#each fileTransferPresentation.unlinked as transfer (`${transfer.outgoing ? "sent" : "received"}:${transfer.transferId}`)}
            <MessageBubble
              {transfer}
              authorLabel={transfer.outgoing
                ? identityName.trim() || "You"
                : peerLabel}
              timestamp={transfer.observedAt
                ? new Date(transfer.observedAt).toISOString()
                : ""}
              {onview}
              {oncopy}
              onsave={onsavefile}
              onremove={onremovefile}
              onpause={onpausefile}
            />
          {/each}
        </div>
        {#if showJumpToLatest}
          <button
            class="jump-to-latest"
            aria-label={newMessagesBelow > 0
              ? `Jump to latest message, ${newMessagesBelow} new ${newMessagesBelow === 1 ? "message" : "messages"}`
              : "Jump to latest message"}
            title="Jump to latest message"
            onclick={jumpToLatest}
          >
            <Icon name="chevron-down" />
            {#if newMessagesBelow > 0}<span aria-hidden="true">
                {newMessagesBelow}
              </span>{/if}
          </button>
        {/if}
      </section>

      {#if pairingId}
        <Composer
          {onsend}
          {onattach}
          {replyingTo}
          {oncancelreply}
          {removeFileMetadata}
          disabled={!peerActionsReady}
          disabledReason={!pairingId
            ? "Open Contacts and add a contact before sending."
            : !peerVerified
              ? "Open this contact's details and verify it before sending."
              : "Reconnect to the local service before sending."}
        />
      {/if}
    </div>

    {#if settingsOpen}
      <SettingsSidebar
        drawerMode={drawerViewport}
        {localStatusOk}
        {localStatusLabel}
        {localServiceState}
        bind:identityName
        {identityBusy}
        {storageLabel}
        {platform}
        {storageBusy}
        bind:themeMode
        bind:accent
        bind:customBase
        bind:customAccent
        bind:contrastMode
        bind:uiScale
        bind:removeFileMetadata
        entries={uiLogs}
        hasConversation={Boolean(pairingId)}
        canClearBoth={peerActionsReady}
        {conversationClearBusy}
        {unpairBusy}
        {onsaveidentity}
        {onchoosedirectory}
        {oncleardirectory}
        {onappearancechange}
        {onfileprivacychange}
        {onclearlocalchat}
        {onclearbothchat}
        {onclearkeys}
        {onendsession}
        {endingSession}
        {infrastructureMetrics}
        onclear={onclearlogs}
        {oncopylogs}
        onclose={closeDrawers}
      />
    {/if}
  </div>
</main>

{#if contextAvailable && !identityConfigured}
  <FirstRunDialog
    bind:name={identityName}
    busy={identityBusy}
    onsave={onsaveidentity}
  />
{/if}
