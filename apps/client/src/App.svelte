<script lang="ts">
  import { onDestroy, onMount } from "svelte";
  import AddContactDialog from "./components/AddContactDialog.svelte";
  import ConversationPage from "./components/ConversationPage.svelte";
  import ConfirmDialog from "./components/ConfirmDialog.svelte";
  import Icon from "./components/Icon.svelte";
  import MediaViewer from "./components/MediaViewer.svelte";
  import SaveFileDialog from "./components/SaveFileDialog.svelte";
  import type { ShareOptions, Transfer } from "./lib/types";
  import * as transferSync from "./lib/transferSync";
  import { openAndroidApplicationSettings } from "./platform/tauri";
  import { AppRuntime } from "./islands/appRuntime.svelte.js";

  const app = new AppRuntime();
  onMount(app.mount);
  onDestroy(app.destroy);
</script>

<div
  class="app-shell"
  data-theme={app.resolvedTheme}
  data-theme-mode={app.themeMode}
  data-accent={app.accent}
  data-contrast={app.contrastMode}
  data-ui-scale={app.uiScale}
>
  <p class="visually-hidden" aria-live="polite" aria-atomic="true">
    {app.liveAnnouncement}
  </p>
  <div class="app-feedback">
    {#if app.context && (app.localServiceState === "disconnected" || app.localServiceState === "degraded" || app.localServiceState === "unauthorized" || app.socketState !== "connected")}
      <section
        class="recovery-banner"
        role="status"
        aria-label="Connection recovery"
      >
        <div>
          <strong>{app.localStatusLabel}</strong><span
            >{app.localServiceError ||
              "Some live updates may be delayed while the app reconnects."}</span
          >
        </div>
        <button
          class="icon-label"
          disabled={app.syncBusy}
          onclick={() => app.run(app.retryConnection)}
          ><Icon name="refresh" />{app.syncBusy
            ? "Retrying…"
            : "Retry connection"}</button
        >
      </section>
    {/if}
  </div>

  <ConversationPage
    bind:identityName={app.identityName}
    bind:themeMode={app.themeMode}
    bind:accent={app.accent}
    bind:contrastMode={app.contrastMode}
    bind:uiScale={app.uiScale}
    bind:removeFileMetadata={app.removeFileMetadata}
    peerLabel={app.activeContactName}
    relationshipId={app.relationshipId}
    pairingId={app.pairingId}
    peerVerified={app.peerVerified}
    peerActionsReady={app.peerActionsReady}
    notice={app.notice}
    localServiceState={app.localServiceState}
    contextAvailable={Boolean(app.context)}
    callLive={app.callLive}
    mediaState={app.mediaState}
    platform={app.platform}
    capabilities={app.platform?.capture || {}}
    storageConfigured={Boolean(app.context?.settings?.storage?.gpgRecipient)}
    messages={app.messages}
    messagesReady={app.messagesReady}
    offerTransfersByMessageId={app.offerTransfersByMessageId}
    unlinkedTransfers={app.unlinkedTransfers}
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
    ontogglecontacts={app.toggleContacts}
    ontogglesettings={app.toggleSettings}
    onclosepanels={app.closeSidebars}
    ondismissnotice={() => (app.notice = null)}
    onaddcontact={() => app.openAddContact()}
    onresumepairing={() => app.openAddContact(app.pairingSetup.step)}
    onselectcontact={app.selectContact}
    onremovecontact={app.removeContact}
    onclearlogs={() => (app.uiLogs = [])}
    oncopylogs={app.copyFeedbackReport}
    onsaveidentity={app.saveIdentity}
    onchoosedirectory={() => app.run(app.chooseAndroidSaveDirectory)}
    oncleardirectory={() => app.run(app.clearAndroidSaveDirectory)}
    onappearancechange={app.saveAppearance}
    onfileprivacychange={app.saveFilePrivacy}
    onclearlocalchat={() => app.clearConversation("local")}
    onclearbothchat={() => app.clearConversation("both")}
    onclearkeys={app.unpairPeer}
    onsaveconversation={app.saveConversation}
    onstartcall={app.startCall}
    onready={app.ready}
    onaccept={() =>
      app.run(async () =>
        app.ensureMedia()?.accept(app.mediaState.incoming?.sessionId),
      )}
    onreject={() =>
      app.run(async () =>
        app.ensureMedia()?.decline(app.mediaState.incoming?.sessionId),
      )}
    onhangup={() => app.run(async () => app.ensureMedia()?.hangup())}
    onshare={(options: ShareOptions) =>
      app.run(async () => app.ensureMedia()?.startCapture(options))}
    onstopshare={() => app.run(async () => app.ensureMedia()?.stopStreaming())}
    onqualitychange={(quality: string) =>
      app.run(async () => app.ensureMedia()?.updateQuality(quality))}
    onopenpermissions={() =>
      app.run(async () => {
        if (await openAndroidApplicationSettings())
          app.tell(
            "Allow camera and microphone access, then return and start the stream again.",
          );
      })}
    onretry={() => app.run(app.retryConnection)}
    onview={app.openMediaViewer}
    oncopy={app.copyText}
    onsavefile={app.openSaveFile}
    onremovefile={(id: string) =>
      app.run(async () => app.removeIncomingTransfer(id))}
    onpausefile={(transfer: Transfer, paused: boolean) =>
      app.fileTransfers.togglePause(
        transferSync.canonicalTransferForAction(app.transfers, transfer),
        paused,
      )}
    ondeletemessage={app.deleteMessage}
    ondeletefile={app.deleteFileForBoth}
    onattachnote={app.attachFileNote}
    onreply={app.beginReply}
    onjumptoreply={app.jumpToReply}
    onsend={app.send}
    oncancelreply={() => (app.replyingTo = null)}
  />

  {#if app.pairingSetup.open}
    <AddContactDialog
      initialStep={app.pairingSetup.step}
      handshake={app.pairingSetup.handshake}
      verificationCode={app.peerVerificationCode}
      bind:contactName={app.pairingSetup.contactName}
      bind:peerLink={app.pairingSetup.peerLink}
      onpair={app.pairContact}
      onverify={app.markPeerVerified}
      onfinish={app.finishAddContact}
      onclose={app.closeAddContact}
      ondiscard={app.discardAddContact}
      oncopy={app.copyText}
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
      onconfirm={app.confirmFileSave}
      onclose={() => (app.savingFile = null)}
    />
  {/if}

  <ConfirmDialog bind:this={app.confirmDialog} />

  {#if app.mediaViewer?.previewUrl}
    <MediaViewer
      transfer={app.mediaViewer}
      onclose={() => (app.mediaViewer = null)}
    />
  {/if}
</div>
