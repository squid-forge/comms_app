<script lang="ts">
  import { onMount, tick } from "svelte";
  import "./ConversationPage.css";
  import "./ConversationNotifications.css";
  import CallPanel from "./CallPanel.svelte";
  import Composer from "./Composer.svelte";
  import ConversationHeader from "./ConversationHeader.svelte";
  import ContactsSidebar from "./ContactsSidebar.svelte";
  import ConversationNotifications from "./ConversationNotifications.svelte";
  import FirstRunDialog from "./FirstRunDialog.svelte";
  import type { FileReceiveDecision } from "../lib/fileConsent";
  import PresentationStageControls from "./PresentationStageControls.svelte";
  import Icon from "./Icon.svelte";
  import MessageBubble from "./MessageBubble.svelte";
  import SettingsSidebar from "./SettingsSidebar.svelte";
  import StatusDialog from "./StatusDialog.svelte";
  import type { Contact } from "../lib/contacts";
  import {
    DEFAULT_APPEARANCE,
    type Accent,
    type ContrastMode,
    type ThemeMode,
    type UiScale,
  } from "../lib/appearance";
  import { findReplyTarget } from "../lib/replyState";
  import ConversationTimeline from "./ConversationTimeline.svelte";
  import {
    emptyInfrastructureMetrics,
    type InfrastructureMetricsView,
  } from "../lib/infrastructureMetrics";
  import { watchConversationViewport } from "../lib/uiLayout";
  import { attachDrawerGestures } from "../lib/touchGestures";
  import type { FileTransferPresentation } from "../lib/transferSync";
  import type { UiLogEntry } from "../lib/uiDiagnostics";
  import type {
    CaptureCapabilities,
    MediaView,
    Message,
    PlatformInfo,
    ShareOptions,
    Transfer,
  } from "../lib/types";
  export let peerLabel = "Not paired";
  export let relationshipId = "";
  export let pairingId = "";
  export let peerVerified = false;
  export let peerActionsReady = false;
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
  export let systemPrefersDark = true;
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
  export let onaddcontact: () => void = () => {};
  export let onresumepairing: () => void = () => {};
  export let onselectcontact: (contact: Contact) => void = () => {};
  export let onremovecontact: (contact: Contact) => void = () => {};
  export let onupdatecontactlabel: (
    contact: Contact,
    label: string,
  ) => void = () => {};
  export let onclearlogs: () => void = () => {};
  export let oncopylogs: (entries: UiLogEntry[]) => void = () => {};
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
  export let onaccept: (
    sessionId: string,
  ) => void | Promise<unknown> = () => {};
  export let onreject: (
    sessionId: string,
  ) => void | Promise<unknown> = () => {};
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
  let drawerViewport = false;
  let callPanelOpen = false;
  let observedCallState = mediaState.callState;
  let incomingCallAction = "";
  let ongoingCallAction = "";
  let statusDialog: Contact | "own" | null = null;
  $: activeContact = contacts.find(
    (contact) => contact.relationshipId === relationshipId,
  );
  function showActiveContact() {
    if (activeContact) statusDialog = activeContact;
  }
  let portraitStage = false;
  let phoneViewport = false;
  let presentationExpanded = false;
  let presentationChatOpen = false;
  let presentationToolsOpen = false;
  let appFullscreen = false;
  let stageControlsVisible = false;
  let stageControlsTimer: ReturnType<typeof setTimeout>;
  let viewportHeight: number | undefined;
  let viewportTop = 0;
  let openChatButton: HTMLButtonElement;
  let closeChatButton: HTMLButtonElement;
  let toolsToggleButton: HTMLButtonElement;
  $: floatingControls =
    phoneViewport &&
    !appFullscreen &&
    callLive &&
    callPanelOpen &&
    Boolean(mediaState.remoteReady || mediaState.localStream);
  $: presentationMode = floatingControls && presentationExpanded;
  $: stageMode = presentationMode || appFullscreen;
  $: chatVisible =
    presentationChatOpen &&
    !presentationToolsOpen &&
    (!settingsOpen || portraitStage);
  $: settingsDrawer = stageMode ? portraitStage : drawerViewport;
  $: if (floatingControls) {
    revealStageControls();
  } else {
    presentationExpanded = false;
    clearTimeout(stageControlsTimer);
  }
  $: if (!stageMode) resetPresentationPanels();
  $: drawerOpen =
    (drawerViewport && contactsOpen && !stageMode) ||
    (settingsDrawer && settingsOpen);
  $: if (!callLive || mediaState.callState === "idle") {
    callPanelOpen = false;
    appFullscreen = false;
  }
  // Closing the stream — or hiding its panel — leaves the app's full screen
  // automatically so the stage never traps the user in an empty view.
  $: if (
    appFullscreen &&
    (!callPanelOpen || (!mediaState.remoteReady && !mediaState.localStream))
  ) {
    appFullscreen = false;
  }
  $: if (
    presentationExpanded &&
    !mediaState.remoteReady &&
    !mediaState.localStream
  ) {
    presentationExpanded = false;
  }
  $: if (
    mediaState.callState === "streaming" ||
    mediaState.remoteReady ||
    mediaState.localStream
  )
    callPanelOpen = true;
  $: synchronizeCallPanelAfterStateChange(mediaState.callState);
  $: if (!mediaState.incoming) incomingCallAction = "";
  $: if (!callLive) ongoingCallAction = "";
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
  async function actOnIncomingCall(
    name: string,
    action: (sessionId: string) => void | Promise<unknown>,
    sessionId: string,
  ) {
    if (incomingCallAction) return;
    incomingCallAction = name;
    try {
      await action(sessionId);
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
      ? stageMode
        ? "stage-settings-toggle"
        : "conversation-settings-toggle"
      : "conversation-contacts-toggle";
    onclosepanels();
    if (stageMode) revealStageControls();
    void tick().then(() => document.getElementById(returnFocusId)?.focus());
  }

  function revealStageControls() {
    stageControlsVisible = true;
    clearTimeout(stageControlsTimer);
    stageControlsTimer = setTimeout(() => (stageControlsVisible = false), 3000);
  }

  function resetPresentationPanels() {
    presentationChatOpen = false;
    presentationToolsOpen = false;
  }

  async function setPresentationChat(open: boolean) {
    if (open) {
      presentationToolsOpen = false;
      if (settingsOpen) onclosepanels();
    }
    presentationChatOpen = open;
    revealStageControls();
    await tick();
    (open ? closeChatButton : openChatButton)?.focus({ preventScroll: true });
  }

  async function setPresentationTools(open: boolean) {
    if (open && settingsOpen) onclosepanels();
    presentationToolsOpen = open;
    revealStageControls();
    await tick();
    (open
      ? document.getElementById("close-sharing-controls")
      : toolsToggleButton
    )?.focus({ preventScroll: true });
  }

  function toggleFullscreen() {
    if (floatingControls) presentationExpanded = !presentationExpanded;
    else appFullscreen = !appFullscreen;
    revealStageControls();
  }

  function handleEscape(event: KeyboardEvent) {
    if (
      event.key !== "Escape" ||
      event.defaultPrevented ||
      statusDialog ||
      (!drawerOpen && !stageMode)
    )
      return;
    event.preventDefault();
    if (drawerOpen || (stageMode && settingsOpen)) {
      closeDrawers();
    } else if (stageMode && presentationToolsOpen) {
      void setPresentationTools(false);
    } else if (stageMode && chatVisible) {
      void setPresentationChat(false);
    } else {
      toggleFullscreen();
    }
  }

  onMount(() => {
    const stopWatching = watchConversationViewport(
      ({ drawer, phone, portrait, height, top }) => {
        drawerViewport = drawer;
        phoneViewport = phone;
        portraitStage = portrait;
        viewportHeight = height;
        viewportTop = top;
      },
    );
    const stopGestures = attachDrawerGestures(window, {
      enabled: () => drawerViewport && !stageMode && !statusDialog,
      viewportWidth: () => window.innerWidth,
      contactsOpen: () => contactsOpen,
      settingsOpen: () => settingsOpen,
      drawerOpen: () => drawerOpen,
      onOpenContacts: () => ontogglecontacts(),
      onOpenSettings: () => ontogglesettings(),
      onCloseDrawers: () => closeDrawers(),
    });
    return () => {
      stopWatching();
      stopGestures();
      clearTimeout(stageControlsTimer);
    };
  });
</script>

<svelte:window onkeydown={handleEscape} />

<main
  class="communications-page"
  class:presentation-mode={stageMode}
  class:portrait-presentation={stageMode && portraitStage}
  style:height={stageMode && viewportHeight ? `${viewportHeight}px` : null}
  style:top={stageMode ? `${viewportTop}px` : null}
>
  <ConversationHeader
    onpeerdetails={activeContact ? showActiveContact : null}
    {peerLabel}
    {pairingId}
    {peerVerified}
    {peerStatus}
    {peerActionsReady}
    {contactsOpen}
    {settingsOpen}
    {conversationBusy}
    {storageConfigured}
    hasMessages={messages.length > 0}
    {callLive}
    {callBusy}
    {ontogglecontacts}
    {ontogglesettings}
    {onsaveconversation}
    {onstartcall}
    {infrastructureMetrics}
  />

  <div
    class="conversation-workspace"
    class:contacts-open={contactsOpen && !stageMode}
    class:settings-open={settingsOpen}
  >
    {#if contactsOpen && !stageMode}
      <ContactsSidebar
        ondetails={(contact: Contact) => (statusDialog = contact)}
        onstatus={() => (statusDialog = "own")}
        {contacts}
        groupsAvailable={contextAvailable && identityConfigured}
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

    <div
      class="conversation-core"
      class:presentation-chat-open={chatVisible}
      inert={drawerOpen}
    >
      <ConversationNotifications
        {mediaState}
        {callLive}
        {callStateLabel}
        {callPanelOpen}
        pairingActive={pairingSetupActive}
        pairingName={pairingSetupName}
        pairingStep={pairingSetupStep}
        pairingHandshake={pairingSetupHandshake}
        {incomingCallAction}
        {ongoingCallAction}
        {oncopy}
        {onresumepairing}
        onaccept={(sessionId: string) =>
          actOnIncomingCall("accept", onaccept, sessionId)}
        onreject={(sessionId: string) =>
          actOnIncomingCall("reject", onreject, sessionId)}
        onhangup={() => actOnOngoingCall("hangup", onhangup)}
        ontogglecallpanel={() => (callPanelOpen = !callPanelOpen)}
      />

      <CallPanel
        state={mediaState}
        active={callPanelOpen}
        expanded={stageMode}
        toolsOpen={presentationToolsOpen}
        onclosetools={() => setPresentationTools(false)}
        {floatingControls}
        fullscreen={appFullscreen}
        ontogglefullscreen={toggleFullscreen}
        onstageinteraction={floatingControls ? revealStageControls : undefined}
        {capabilities}
        {onready}
        {onshare}
        {onstopshare}
        {onqualitychange}
        canOpenPermissionSettings={platform?.os === "android"}
        {onopenpermissions}
      >
        {#snippet stageControls()}
          <PresentationStageControls
            {floatingControls}
            {appFullscreen}
            revealed={stageControlsVisible}
            {presentationMode}
            {stageMode}
            presentationChatOpen={chatVisible}
            {presentationToolsOpen}
            {settingsOpen}
            hangupBusy={Boolean(ongoingCallAction)}
            bind:openChatButton
            bind:toolsToggleButton
            ontogglefullscreen={toggleFullscreen}
            onopenchat={() => setPresentationChat(true)}
            ontoggletools={() =>
              void setPresentationTools(!presentationToolsOpen)}
            ontogglesettings={() => {
              presentationToolsOpen = false;
              ontogglesettings();
            }}
            onhangup={() => actOnOngoingCall("hangup", onhangup)}
          />
        {/snippet}
      </CallPanel>

      <div
        id="stream-chat"
        class="stream-chat"
        hidden={stageMode && !chatVisible}
        role={stageMode ? "complementary" : undefined}
        aria-label={stageMode ? "Messages" : undefined}
      >
        {#if stageMode && chatVisible}
          <header class="sidebar-head stream-chat-header">
            <h2>Messages</h2>
            <button
              bind:this={closeChatButton}
              class="sidebar-close ghost"
              aria-label="Close messages"
              title="Close messages"
              onclick={() => setPresentationChat(false)}
            >
              <Icon name="close" />
            </button>
          </header>
        {/if}
        <ConversationTimeline
          {pairingId}
          {messagesReady}
          {messages}
          unlinked={fileTransferPresentation.unlinked}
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
              <button
                class="icon-label"
                aria-label="Retry connection"
                title="Retry connection"
                onclick={onretry}
              >
                <Icon name="refresh" />Retry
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
        </ConversationTimeline>

        {#if pairingId}
          <Composer
            android={platform?.os === "android"}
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
    </div>

    {#if settingsOpen}
      <SettingsSidebar
        drawerMode={settingsDrawer}
        focusOnOpen={stageMode}
        {localStatusOk}
        {localStatusLabel}
        {localServiceState}
        bind:identityName
        {identityBusy}
        {storageLabel}
        {platform}
        {storageBusy}
        bind:themeMode
        {systemPrefersDark}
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

{#if statusDialog}
  <StatusDialog
    contact={statusDialog === "own" ? null : statusDialog}
    {contacts}
    {removeFileMetadata}
    onupdatelabel={onupdatecontactlabel}
    onclose={() => (statusDialog = null)}
  />
{/if}

{#if contextAvailable && !identityConfigured}
  <FirstRunDialog
    bind:name={identityName}
    busy={identityBusy}
    onsave={onsaveidentity}
  />
{/if}
