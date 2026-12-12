<script lang="ts">
  import { customAppearance } from "./lib/customAppearance";
  import { supportsBrowserSavePicker } from "./lib/fileSave";
  import { onDestroy, onMount } from "svelte";
  import AddContactDialog from "./components/AddContactDialog.svelte";
  import ConversationPage from "./components/ConversationPage.svelte";
  import ConfirmDialog from "./components/ConfirmDialog.svelte";
  import Icon from "./components/Icon.svelte";
  import MediaViewer from "./components/MediaViewer.svelte";
  import MinorNotice from "./components/MinorNotice.svelte";
  import SaveFileDialog from "./components/SaveFileDialog.svelte";
  import type { ShareOptions, Transfer } from "./lib/types";
  import * as transferSync from "./lib/transferSync";
  import { openAndroidApplicationSettings } from "./platform/tauri";
  import { AppRuntime } from "./islands/appRuntime.svelte.js";

  const { onsessionend = () => {} }: { onsessionend?: () => void } = $props();
  const app = new AppRuntime(() => onsessionend());
  const custom = $derived(
    customAppearance(
      app.resolvedTheme,
      app.accent,
      app.customBase,
      app.customAccent,
    ),
  );
  onMount(app.sync.mount);
  onDestroy(() => {
    if (!app.sessionEnded) app.sync.destroy();
  });
</script>

<div
  class="app-shell"
  data-theme={custom.theme}
  data-custom-base={Boolean(app.customBase)}
  data-custom-accent={Boolean(app.customBase || app.customAccent)}
  style:--custom-bg={custom.colors["bg"]}
  style:--custom-panel={custom.colors["panel"]}
  style:--custom-raised={custom.colors["raised"]}
  style:--custom-soft={custom.colors["soft"]}
  style:--custom-workspace={custom.colors["workspace"]}
  style:--custom-surface-1={custom.colors["surface-1"]}
  style:--custom-surface-2={custom.colors["surface-2"]}
  style:--custom-surface-3={custom.colors["surface-3"]}
  style:--custom-text={custom.colors["text"]}
  style:--custom-viewer-stage={custom.colors["viewer-stage"]}
  style:--custom-media-stage={custom.colors["media-stage"]}
  style:--custom-accent={custom.colors["accent"]}
  style:--custom-on-accent={custom.colors["on-accent"]}
  data-theme-mode={app.themeMode}
  data-accent={app.accent}
  data-contrast={app.contrastMode}
  data-ui-scale={app.uiScale}
>
  <p class="visually-hidden" aria-live="polite" aria-atomic="true">
    {app.liveAnnouncement}
  </p>
  <div class="app-feedback">
    {#if app.majorNotice}
      <section
        class={`recovery-banner major-notice ${app.majorNotice.level}`}
        role={app.majorNotice.level === "error" ? "alert" : "status"}
        aria-label="App notification"
      >
        <div>
          <strong>{app.majorNotice.message}</strong>
        </div>
        <button
          class="icon-button"
          aria-label="Dismiss notification"
          title="Dismiss"
          onclick={app.dismissMajorNotice}
        >
          <Icon name="close" />
        </button>
      </section>
    {/if}
    {#if app.context && (app.localServiceState === "disconnected" || app.localServiceState === "degraded" || app.localServiceState === "unauthorized" || app.socketState !== "connected")}
      <section
        class="recovery-banner"
        role="status"
        aria-label="Connection recovery"
      >
        <div>
          <strong>{app.localStatusLabel}</strong><span>
            {app.localServiceError ||
              "Some live updates may be delayed while the app reconnects."}
          </span>
        </div>
        <button
          class="icon-button"
          aria-label={app.syncBusy ? "Retrying connection" : "Retry connection"}
          title={app.syncBusy ? "Retrying connection" : "Retry connection"}
          disabled={app.syncBusy}
          onclick={() => app.run(app.sync.retryConnection)}
        >
          <Icon name="refresh" />
        </button>
      </section>
    {/if}
    {#if app.historyWindow?.nearLimit && !app.historyWarningMuted}
      <section class="recovery-banner" aria-label="Conversation history">
        <span role="status">
          {app.historyWindow.trimmed
            ? "Earlier messages were cleared. You can save the remaining history."
            : "Older messages will be cleared as this conversation grows."}
        </span>
        <div class="history-warning-actions">
          {#if app.peerVerified && (app.historyWindow.canSaveCheckpoint || app.context?.settings.storage.gpgRecipient)}
            <button
              disabled={app.conversationBusy}
              onclick={app.messageActions.saveConversation}
            >
              Save history
            </button>
          {/if}
          <button
            class="ghost"
            onclick={() => (app.historyWarningMuted = true)}
          >
            Dismiss
          </button>
        </div>
      </section>
    {/if}
  </div>
  <MinorNotice notice={app.minorNotice} />

  <ConversationPage
    bind:identityName={app.identityName}
    bind:themeMode={app.themeMode}
    systemPrefersDark={app.systemPrefersDark}
    bind:accent={app.accent}
    bind:customBase={app.customBase}
    bind:customAccent={app.customAccent}
    bind:contrastMode={app.contrastMode}
    bind:uiScale={app.uiScale}
    bind:removeFileMetadata={app.removeFileMetadata}
    peerLabel={app.activeContactName}
    relationshipId={app.relationshipId}
    pairingId={app.pairingId}
    peerVerified={app.peerVerified}
    peerActionsReady={app.peerActionsReady}
    localServiceState={app.localServiceState}
    contextAvailable={Boolean(app.context)}
    callLive={app.callLive}
    mediaState={app.mediaState}
    platform={app.platform}
    capabilities={app.platform?.capture || {}}
    storageConfigured={app.historyWindow?.canSaveCheckpoint ||
      Boolean(app.context?.settings.storage.gpgRecipient)}
    historyTrimmed={app.historyWindow?.trimmed ?? false}
    messages={app.messages}
    messagesReady={app.messagesReady}
    fileTransferPresentation={app.fileTransferPresentation}
    conversationBusy={app.conversationBusy}
    callBusy={app.callBusy}
    contacts={app.contacts}
    contactsOpen={app.contactsOpen}
    settingsOpen={app.settingsOpen}
    uiLogs={app.uiLogs}
    localStatusOk={app.localStatusOk}
    localStatusLabel={app.localStatusLabel}
    identityBusy={app.identityBusy}
    identityConfigured={app.context?.settings.identityConfigured ?? true}
    peerStatus={app.peerStatus}
    storageLabel={app.storageLabel}
    storageBusy={app.storageBusy}
    callStateLabel={app.callStateLabel}
    unpairBusy={app.unpairBusy}
    conversationClearBusy={app.conversationClearBusy}
    replyingTo={app.replyingTo}
    infrastructureMetrics={app.infrastructureMetrics.view}
    pairingSetupActive={app.pairingSetup.active}
    pairingSetupName={app.pairingSetup.contactName}
    pairingSetupStep={app.pairingSetup.step}
    pairingSetupHandshake={app.pairingSetup.handshake}
    ontogglecontacts={app.presentation.toggleContacts}
    ontogglesettings={app.presentation.toggleSettings}
    onclosepanels={app.presentation.closeSidebars}
    onaddcontact={() => app.contactActions.openAddContact()}
    onresumepairing={() =>
      app.contactActions.openAddContact(app.pairingSetup.step)}
    onselectcontact={app.contactActions.selectContact}
    onremovecontact={app.contactActions.removeContact}
    onupdatecontactlabel={app.contactActions.updateContactLabel}
    onclearlogs={() => (app.uiLogs = [])}
    oncopylogs={app.platformActions.copyFeedbackReport}
    onsaveidentity={app.contactActions.saveIdentity}
    onchoosedirectory={() =>
      app.run(app.platformActions.chooseAndroidSaveDirectory)}
    oncleardirectory={() =>
      app.run(app.platformActions.clearAndroidSaveDirectory)}
    onappearancechange={app.presentation.saveAppearance}
    onfileprivacychange={app.presentation.saveFilePrivacy}
    onclearlocalchat={() => app.messageActions.clearConversation("local")}
    onclearbothchat={() => app.messageActions.clearConversation("both")}
    onclearkeys={app.contactActions.unpairPeer}
    onendsession={app.historyWindow?.canSaveCheckpoint
      ? app.endSession
      : undefined}
    endingSession={app.endingSession}
    onsaveconversation={app.messageActions.saveConversation}
    onstartcall={app.mediaActions.startCall}
    onready={app.mediaActions.ready}
    onaccept={(sessionId: string) =>
      app.run(async () => {
        await app.mediaActions.ensureMedia()?.accept(sessionId);
      })}
    onreject={(sessionId: string) =>
      app.run(async () => {
        await app.mediaActions.ensureMedia()?.decline(sessionId);
      })}
    onhangup={() =>
      app.run(async () => app.mediaActions.ensureMedia()?.hangup())}
    onshare={(options: ShareOptions) =>
      app.run(async () =>
        app.mediaActions.ensureMedia()?.startCapture(options),
      )}
    onstopshare={() =>
      app.run(async () => app.mediaActions.ensureMedia()?.stopStreaming())}
    onqualitychange={(quality: string) =>
      app.run(async () =>
        app.mediaActions.ensureMedia()?.updateQuality(quality),
      )}
    onopenpermissions={() =>
      app.run(async () => {
        if (await openAndroidApplicationSettings())
          app.tell(
            "Allow camera and microphone access, then return and start the stream again.",
          );
      })}
    onretry={() => app.run(app.sync.retryConnection)}
    onview={app.transferActions.openMediaViewer}
    onreceivefile={app.transferActions.decideIncomingOffer}
    canChooseDestination={Boolean(app.historyWindow?.canSaveCheckpoint) &&
      (Boolean(app.platform?.storage.directoryScoped) ||
        supportsBrowserSavePicker())}
    oncopy={app.platformActions.copyText}
    onsavefile={app.transferActions.openSaveFile}
    onremovefile={(id: string) =>
      app.run(async () => app.transferActions.removeIncomingTransfer(id))}
    onpausefile={(transfer: Transfer, paused: boolean) =>
      app.transferActions.fileTransfers.togglePause(
        transferSync.canonicalTransferForAction(app.transfers, transfer),
        paused,
      )}
    ondeletemessage={app.messageActions.deleteMessage}
    ondeletefile={app.transferActions.deleteFileForBoth}
    onattachnote={app.transferActions.attachFileNote}
    onreply={app.messageActions.beginReply}
    onjumptoreply={app.messageActions.jumpToReply}
    onsend={app.messageActions.send}
    onattach={app.messageActions.inspectAttachment}
    oncancelreply={() => (app.replyingTo = null)}
  />

  {#if app.pairingSetup.open}
    <AddContactDialog
      initialStep={app.pairingSetup.step}
      handshake={app.pairingSetup.handshake}
      handshakeError={app.pairingSetup.handshakeError}
      onretrylink={app.contactActions.refreshSetupHandshake}
      verificationCode={app.peerVerificationCode}
      bind:contactName={app.pairingSetup.contactName}
      bind:peerLink={app.pairingSetup.peerLink}
      onpair={app.contactActions.pairContact}
      onverify={app.contactActions.markPeerVerified}
      onfinish={app.contactActions.finishAddContact}
      onclose={app.contactActions.closeAddContact}
      ondiscard={app.contactActions.discardAddContact}
      oncopy={app.platformActions.copyText}
    />
  {/if}

  {#if app.savingFile}
    <SaveFileDialog
      transfer={app.savingFile}
      targetLabel={app.platform?.storage.directoryScoped
        ? app.platform.storage.configured
          ? app.platform.storage.label || "selected Android directory"
          : "an Android directory chosen on save"
        : "the browser download location"}
      initialFingerprint={app.context?.settings.storage.gpgRecipient || ""}
      onconfirm={app.transferActions.confirmFileSave}
      onclose={() => (app.savingFile = null)}
    />
  {/if}

  <ConfirmDialog bind:this={app.confirmDialog} />

  {#if app.mediaViewer?.previewUrl}
    <MediaViewer
      transfer={app.mediaViewer}
      onclose={app.transferActions.closeMediaViewer}
    />
  {/if}
</div>
