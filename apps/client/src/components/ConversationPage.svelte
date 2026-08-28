<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import "./ConversationPage.css";
  import CallPanel from "./CallPanel.svelte";
  import Composer from "./Composer.svelte";
  import ContactsSidebar from "./ContactsSidebar.svelte";
  import FirstRunDialog from "./FirstRunDialog.svelte";
  import Icon from "./Icon.svelte";
  import MessageBubble from "./MessageBubble.svelte";
  import SettingsSidebar from "./SettingsSidebar.svelte";
  import type { Contact } from "../lib/contacts";
  import type {
    Accent,
    ContrastMode,
    ThemeMode,
    UiScale,
  } from "../lib/appearance";
  import { findReplyTarget } from "../lib/replyState";
  import { callMediaSummary } from "../lib/mediaFlow";
  import {
    createConversationScrollSnapshot,
    isNearConversationBottom,
    newReceivedMessageCount,
    readConversationScrollSnapshot,
    restoredConversationScrollTop,
    shouldFollowConversationTail,
    writeConversationScrollSnapshot,
    type ConversationScrollSnapshot,
  } from "../lib/conversationScroll";
  import { DRAWER_VIEWPORT_QUERY } from "../lib/uiLayout";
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
  export let messages: Message[] = [];
  export let messagesReady = false;
  export let offerTransfersByMessageId = new Map<string, Transfer>();
  export let unlinkedTransfers: Transfer[] = [];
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
  export let themeMode: ThemeMode = "system";
  export let accent: Accent = "blue";
  export let contrastMode: ContrastMode = "standard";
  export let uiScale: UiScale = "comfortable";
  export let removeFileMetadata = true;
  export let unpairBusy = false;
  export let conversationClearBusy: "" | "local" | "both" = "";
  export let replyingTo: Message | null = null;
  export let ontogglecontacts: () => void = () => {};
  export let ontogglesettings: () => void = () => {};
  export let onclosepanels: () => void = () => {};
  export let ondismissnotice: () => void = () => {};
  export let onaddcontact: () => void = () => {};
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
  export let onsaveconversation: () => void | Promise<unknown> = () => {};
  export let onstartcall: () => void | Promise<unknown> = () => {};
  export let onready: (
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    remoteFrame: HTMLImageElement,
    localFrame: HTMLImageElement,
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
  let storedScroll: ConversationScrollSnapshot | null = null;
  let scrollRestorePending = false;
  let renderedMessageIds = new Set<string>();
  let scrollRenderSequence = 0;
  let scrollSaveTimer = 0;
  let atLatestMessage = true;
  let showJumpToLatest = false;
  let newMessagesBelow = 0;
  $: drawerOpen = drawerViewport && (contactsOpen || settingsOpen);
  $: if (!callLive || mediaState.callState === "idle") callPanelOpen = false;
  $: if (
    mediaState.callState === "streaming" ||
    mediaState.remoteReady ||
    mediaState.localStream ||
    mediaState.nativeScreenActive
  )
    callPanelOpen = true;
  $: synchronizeCallPanelAfterStateChange(mediaState.callState);
  $: if (!mediaState.incoming) incomingCallAction = "";
  $: if (!callLive) ongoingCallAction = "";
  $: ongoingCallDetail = callMediaSummary(mediaState);
  $: peerInitial = [...peerLabel.trim()][0]?.toLocaleUpperCase() || "?";
  $: synchronizeConversationScroll(
    pairingId,
    messagesReady,
    messages,
    unlinkedTransfers,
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

  function persistScrollPosition(scope = activeScrollScope) {
    if (!scope || !messagesElement || scrollRestorePending) return;
    writeConversationScrollSnapshot(
      localStorage,
      createConversationScrollSnapshot(scope, scrollMetrics()),
    );
  }

  function scheduleScrollPositionSave() {
    if (scrollSaveTimer || scrollRestorePending) return;
    scrollSaveTimer = window.setTimeout(() => {
      scrollSaveTimer = 0;
      persistScrollPosition();
    }, 120);
  }

  function refreshScrollControls() {
    if (!messagesElement) return;
    atLatestMessage = isNearConversationBottom(scrollMetrics());
    showJumpToLatest =
      (messages.length > 0 || unlinkedTransfers.length > 0) && !atLatestMessage;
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
    refreshScrollControls();
    scheduleScrollPositionSave();
  }

  function jumpToLatest() {
    newMessagesBelow = 0;
    setScrollTop(messagesElement?.scrollHeight || 0, true);
  }

  function handleMessagesScroll() {
    refreshScrollControls();
    scheduleScrollPositionSave();
  }

  function activateScrollScope(scope: string) {
    if (scope === activeScrollScope) return false;
    if (scrollSaveTimer) {
      clearTimeout(scrollSaveTimer);
      scrollSaveTimer = 0;
    }
    persistScrollPosition(activeScrollScope);
    activeScrollScope = scope;
    storedScroll = scope
      ? readConversationScrollSnapshot(localStorage, scope)
      : null;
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
      scheduleScrollPositionSave();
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
      ? "composer-settings-toggle"
      : "composer-contacts-toggle";
    onclosepanels();
    void tick().then(() => document.getElementById(returnFocusId)?.focus());
  }

  function handleDrawerKeydown(event: KeyboardEvent) {
    if (event.key !== "Escape" || !drawerOpen) return;
    event.preventDefault();
    closeDrawers();
  }

  onMount(() => {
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

  onDestroy(() => {
    if (scrollSaveTimer) clearTimeout(scrollSaveTimer);
    persistScrollPosition();
  });
</script>

<svelte:window onkeydown={handleDrawerKeydown} />

<main class="communications-page">
  <header class="conversation-head">
    <div class="titlebar-identity">
      <span class="peer-avatar" aria-hidden="true">{peerInitial}</span>
      <div class="conversation-title">
        <h1><bdi>{peerLabel}</bdi></h1>
        <p class="muted">
          <span
            class:online={peerVerified}
            class="presence-dot"
            aria-hidden="true"
          ></span>
          <span class="peer-status-copy"
            >{pairingId ? peerStatus : "Pair a device to begin messaging"}</span
          >
          {#if pairingId}<span class:verified={peerVerified} class="trust-pill"
              ><Icon name="shield" size={12} />{peerVerified
                ? "Verified"
                : "Verify contact"}</span
            >{/if}
        </p>
      </div>
    </div>
    {#if notice}
      <output
        class={`notice titlebar-notice ${notice.level}`}
        role={notice.level === "error" ? "alert" : "status"}
        ><span>{notice.message}</span><button
          class="notice-dismiss"
          aria-label="Dismiss notification"
          title="Dismiss"
          onclick={ondismissnotice}><Icon name="close" size={14} /></button
        ></output
      >
    {/if}
    <div class="conversation-actions">
      <button
        class="toolbar-button icon-label"
        disabled={!peerActionsReady ||
          conversationBusy ||
          !storageConfigured ||
          messages.length === 0}
        aria-label={conversationBusy
          ? "Saving conversation"
          : "Save conversation"}
        title={!storageConfigured
          ? "Encrypted saving is not configured for this app"
          : "Save conversation with encrypted storage"}
        onclick={onsaveconversation}
        ><Icon name="save" /><span class="control-label">Export</span></button
      >
      {#if !callLive}
        <button
          class="call-button presentation-launch icon-label"
          disabled={!peerActionsReady || callBusy}
          aria-label={callBusy
            ? "Sending stream invite"
            : "Start a private stream"}
          title={callBusy
            ? "Sending stream invite"
            : "Stream screen, camera, or audio"}
          onclick={onstartcall}
          ><Icon name="monitor" /><span
            >{callBusy ? "Inviting…" : "Start stream"}</span
          ></button
        >
      {/if}
    </div>
  </header>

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
        onadd={onaddcontact}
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
      {#if mediaState.incoming}
        <section
          class="call-notification incoming-call-notification"
          role="alert"
          aria-label="Presentation request"
        >
          <span class="call-live-dot" aria-hidden="true"></span>
          <div class="call-notification__copy">
            <strong>Presentation request</strong>
            <span>Accept to view or share a private media stream.</span>
          </div>
          <div class="call-notification__actions">
            <button
              class="primary icon-label"
              disabled={Boolean(incomingCallAction)}
              onclick={() => actOnIncomingCall("accept", onaccept)}
              ><Icon name="monitor" />{incomingCallAction === "accept"
                ? "Accepting…"
                : "Accept"}</button
            >
            <button
              class="icon-label"
              disabled={Boolean(incomingCallAction)}
              onclick={() => actOnIncomingCall("reject", onreject)}
              ><Icon name="close" />{incomingCallAction === "reject"
                ? "Declining…"
                : "Reject"}</button
            >
          </div>
        </section>
      {:else if callLive}
        <section
          class="call-notification ongoing-call-notification"
          aria-label="Active presentation"
        >
          <span class="call-live-dot" aria-hidden="true"></span>
          <div class="call-notification__copy" role="status" aria-live="polite">
            <strong>{callStateLabel}</strong>
            <span>{ongoingCallDetail}</span>
          </div>
          <div class="call-notification__actions">
            <button
              class="icon-label"
              aria-pressed={callPanelOpen}
              disabled={Boolean(ongoingCallAction)}
              onclick={() => (callPanelOpen = !callPanelOpen)}
              ><Icon name="monitor" />{callPanelOpen
                ? "Hide stream panel"
                : "Show stream panel"}</button
            >
            <button
              class="danger-button icon-label"
              disabled={Boolean(ongoingCallAction)}
              onclick={() => actOnOngoingCall("hangup", onhangup)}
              ><Icon name="close" />{ongoingCallAction === "hangup"
                ? "Ending…"
                : "End presentation"}</button
            >
          </div>
        </section>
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
          aria-label="Conversation messages"
          onscroll={handleMessagesScroll}
        >
          {#if localServiceState === "starting"}
            <p class="empty">Loading conversation…</p>
          {:else if !contextAvailable}
            <div class="empty-state">
              <span class="empty-state-icon" aria-hidden="true"
                ><Icon name="refresh" size={24} /></span
              >
              <strong>Conversation unavailable</strong>
              <span>Reconnect to the local service to load messages.</span>
              <button class="icon-label" onclick={onretry}
                ><Icon name="refresh" />Retry connection</button
              >
            </div>
          {:else if messages.length === 0 && unlinkedTransfers.length === 0}
            <div class="empty-state">
              <span class="empty-state-icon" aria-hidden="true"
                ><Icon
                  name={pairingId ? "message" : "user-plus"}
                  size={24}
                /></span
              >
              <strong>{pairingId ? "No messages yet" : "No peer paired"}</strong
              >
              <span>
                {pairingId
                  ? "Write a message or attach a file to begin."
                  : "Pair a trusted device before sending messages or presenting."}
              </span>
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
                transfer={offerTransfersByMessageId.get(message.messageId) ||
                  null}
                timestamp={message.receivedAt}
                {onview}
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

          {#each unlinkedTransfers as transfer (transfer.transferId)}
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
            {#if newMessagesBelow > 0}<span aria-hidden="true"
                >{newMessagesBelow}</span
              >{/if}
          </button>
        {/if}
      </section>

      <Composer
        {onsend}
        {replyingTo}
        {oncancelreply}
        {removeFileMetadata}
        {contactsOpen}
        {settingsOpen}
        {ontogglecontacts}
        {ontogglesettings}
        disabled={!peerActionsReady}
        disabledReason={!pairingId
          ? "Open Contacts beside the message field to add a contact."
          : !peerVerified
            ? "Open this contact's details and verify it before sending."
            : "Reconnect to the local service before sending."}
      />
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
