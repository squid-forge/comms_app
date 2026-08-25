<script lang="ts">
  import { onDestroy, onMount, tick } from "svelte";
  import AddContactDialog from "./components/AddContactDialog.svelte";
  import ConversationPage from "./components/ConversationPage.svelte";
  import ConfirmDialog from "./components/ConfirmDialog.svelte";
  import Icon from "./components/Icon.svelte";
  import MediaViewer from "./components/MediaViewer.svelte";
  import SaveFileDialog from "./components/SaveFileDialog.svelte";
  import { api, ClientRequestError } from "./lib/api";
  import * as actionError from "./lib/actionError";
  import {
    callStatus,
    localServiceStatus,
    peerConnectionStatus,
    storageStatus,
    type LocalServiceState,
    type SocketState,
  } from "./lib/appPresentation";
  import {
    readAppearance,
    resolveTheme,
    type Accent,
    type ContrastMode,
    type ThemeMode,
    type UiScale,
  } from "./lib/appearance";
  import { settleWithin } from "./lib/bootstrapDeadline";
  import { clearConversationData } from "./lib/conversationData";
  import {
    ContactRoster,
    formatVerificationCode,
    upsertContact,
    withoutContact,
    type Contact,
  } from "./lib/contacts";
  import {
    metadataReportSummary,
    prepareFileForSend,
  } from "./lib/fileMetadata";
  import {
    DEFAULT_FILE_PRIVACY_PREFERENCES,
    readFilePrivacyPreferences,
  } from "./lib/filePrivacy";
  import { formatAppDiagnostics } from "./lib/appDiagnostics";
  import {
    persistAppearancePreferences,
    persistFilePrivacyPreference,
    type PreferenceLog,
  } from "./lib/localPreferenceWriter";
  import { encryptedFileName, type FileSaveOptions } from "./lib/fileSave";
  import * as messageDelivery from "./lib/messageDelivery";
  import { mediaErrorMessage } from "./lib/mediaErrorMessage";
  import { withoutMessage } from "./lib/messageList";
  import * as outgoingPreview from "./lib/outgoingPreview";
  import { didPairingScopeChange } from "./lib/pairingScope";
  import { messageDomId, replyReference } from "./lib/replyState";
  import {
    recoverNativeSession,
    shouldAttemptNativeSessionRecovery,
  } from "./lib/nativeSessionRecovery";
  import { sanitizeDisplayName, sanitizeFreeText } from "./lib/sanitize";
  import { rotateSessionPeriodically } from "./lib/sessionRotation";
  import { SyncPolicy } from "./lib/syncPolicy";
  import {
    SIDEBAR_STATE_KEY,
    persistSidebarState,
    readSidebarState,
    toggleSidebar,
    type SidebarState,
  } from "./lib/uiLayout";
  import * as transferSync from "./lib/transferSync";
  import { capTransfers } from "./lib/transferSync";
  import type {
    Context,
    MediaStateSnapshot,
    MediaView,
    Message,
    MessagePayload,
    Notice,
    PlatformInfo,
    ShareOptions,
    Transfer,
    WebSocketEvent,
  } from "./lib/types";
  import { FilePreviewController } from "./islands/filePreviewController";
  import { FileExportController } from "./islands/fileExportController";
  import { FileTransferController } from "./islands/fileTransferController";
  import { ClientConnectionController } from "./islands/clientConnection";
  import { MediaPipeline } from "./islands/media";
  import { detectPlatform } from "./platform";
  import {
    androidStorageDirectory,
    chooseAndroidStorageDirectory,
    clearAndroidStorageDirectory,
    copySensitiveText,
    openAndroidApplicationSettings,
    tauriIssueBootstrap,
  } from "./platform/tauri";
  import {
    createUiEntry,
    installGlobalUiErrorCapture,
    type UiLogEntry,
    type UiLogLevel,
  } from "./lib/uiDiagnostics";
  const INITIAL_SETTINGS_TIMEOUT_MS = 15_000;
  const NATIVE_SESSION_RECOVERY_TIMEOUT_MS = 5_000;
  let context: Context | null = null;
  let messages: Message[] = [];
  let messagesReady = false;
  let transfers: Transfer[] = [];
  let notice: Notice = null;
  let handshake = "";
  let platform: PlatformInfo | null = null;
  let media: MediaPipeline | null = null;
  let pendingMediaSnapshot: MediaStateSnapshot | null = null;
  let resyncPromise: Promise<void> | null = null;
  let syncPolicy: SyncPolicy | null = null;
  let contextMutationSequence = 0;
  let remoteVideo: HTMLVideoElement, localVideo: HTMLVideoElement;
  let remoteFrame: HTMLImageElement, localFrame: HTMLImageElement;
  let mediaState: MediaView = { callState: "idle" };
  let socketState: SocketState = "connecting";
  let localServiceState: LocalServiceState = "starting";
  let localServiceError = "";
  let settingsRequestFailed = false;
  let syncBusy = false;
  let fileTimer = 0;
  let fileRefreshSequence = 0;
  let fileRefreshPending = false;
  let fileRefreshQueued = false;
  let noticeTimer = 0;
  let stopped = false;
  let identityName = "";
  let contacts: Contact[] = [];
  let contactsOpen = false;
  let settingsOpen = false;
  let addContactOpen = false;
  let addContactInitialStep: 1 | 2 = 1;
  let replyingTo: Message | null = null;
  let uiLogs: UiLogEntry[] = [];
  let diagnosticsCleanup = () => {};
  let mediaViewer: Transfer | null = null;
  let savingFile: Transfer | null = null;
  let lastMediaError = "";
  let lastMediaErrorAt = 0;
  let themeMode: ThemeMode = "system";
  let accent: Accent = "blue";
  let contrastMode: ContrastMode = "standard";
  let uiScale: UiScale = "comfortable";
  let removeFileMetadata =
    DEFAULT_FILE_PRIVACY_PREFERENCES.removeMetadataBeforeSending;
  let systemPrefersDark =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  let appearanceMediaCleanup = () => {};
  let sessionRotationCleanup = () => {};
  let liveAnnouncement = "";
  let identityBusy = false;
  let pairingBusy = false;
  let unpairBusy = false;
  let conversationClearBusy: "" | "local" | "both" = "";
  let conversationBusy = false;
  let callBusy = false;
  let storageBusy = "";
  let confirmDialog: { ask: (message: string) => Promise<boolean> };
  const askConfirmation = (message: string) => confirmDialog.ask(message);
  const recordPreferenceLog = (entry: PreferenceLog) =>
    logUi(entry.level, entry.area, entry.message, entry.detail);

  function saveAppearance() {
    persistAppearancePreferences(
      localStorage,
      {
        theme: themeMode,
        accent,
        contrast: contrastMode,
        scale: uiScale,
      },
      recordPreferenceLog,
    );
  }

  function saveFilePrivacy() {
    persistFilePrivacyPreference(
      localStorage,
      removeFileMetadata,
      recordPreferenceLog,
    );
  }

  function applySidebarState(state: SidebarState) {
    ({ contactsOpen, settingsOpen } = state);
    try {
      persistSidebarState(state);
    } catch (error) {
      logUi("warning", "contacts", "Sidebar state could not be saved", error);
    }
  }

  function toggleContacts() {
    applySidebarState(
      toggleSidebar({ contactsOpen, settingsOpen }, "contacts"),
    );
  }

  function toggleSettings() {
    applySidebarState(
      toggleSidebar({ contactsOpen, settingsOpen }, "settings"),
    );
  }

  function closeSidebars() {
    applySidebarState({ contactsOpen: false, settingsOpen: false });
  }

  function rememberContact(contactName = "") {
    const peer = context?.settings.peer;
    if (!peer?.relationshipId || !peer.pairingId) return;
    const existing = contacts.find(
      (contact) => contact.relationshipId === peer.relationshipId,
    );
    const requestedName = sanitizeDisplayName(contactName);
    if (
      !requestedName &&
      existing?.verified === peer.verified &&
      Date.now() - Date.parse(existing.lastSeenAt) < 60_000
    )
      return;
    contactRoster.update(
      upsertContact(contacts, {
        relationshipId: peer.relationshipId,
        pairingId: peer.pairingId,
        nickname: requestedName || existing?.nickname || peer.label || "Peer",
        verified: peer.verified,
      }),
    );
  }

  function synchronizeActiveContact() {
    const peer = context?.settings.peer;
    if (!peer?.relationshipId || !peer.pairingId) return;
    const existing = contacts.find(
      (contact) => contact.relationshipId === peer.relationshipId,
    );
    if (!existing) {
      rememberContact(peer.label);
      return;
    }
    if (
      existing.pairingId === peer.pairingId &&
      existing.verified === peer.verified
    )
      return;
    contactRoster.update(
      upsertContact(contacts, {
        ...existing,
        pairingId: peer.pairingId,
        verified: peer.verified,
        lastSeenAt: existing.lastSeenAt,
      }),
    );
  }

  function openAddContact(initialStep: 1 | 2 = 1) {
    addContactInitialStep = initialStep;
    addContactOpen = true;
  }

  function closeAddContact() {
    addContactOpen = false;
    addContactInitialStep = 1;
  }

  async function selectContact(contact: Contact) {
    if (contact.relationshipId === relationshipId) {
      contactRoster.update(
        upsertContact(contacts, {
          ...contact,
          verified: peerVerified,
        }),
      );
      if (!peerVerified) openAddContact(2);
      else {
        applySidebarState({ contactsOpen: false, settingsOpen });
        void tick().then(focusComposer);
      }
      return;
    }
    await run(async () => {
      try {
        await applyContext(await api.activePeer(contact.relationshipId));
      } catch (error) {
        if (!actionError.isUnavailableRetainedRelationship(error)) throw error;
        tell(
          "This contact was saved without retained connection keys. Ask the contact for a fresh one-use link to reconnect.",
          "info",
        );
        openAddContact(1);
        return;
      }
      await resyncAfterContextMutation();
      contactRoster.update(
        upsertContact(contacts, {
          ...contact,
          lastSeenAt: new Date().toISOString(),
        }),
      );
      applySidebarState({ contactsOpen: false, settingsOpen });
      if (!context?.settings.peer.verified) openAddContact(2);
      else void tick().then(focusComposer);
    });
  }

  async function removeContact(contact: Contact) {
    if (contact.relationshipId === relationshipId) {
      await unpairPeer();
      return;
    }
    if (
      !(await askConfirmation(
        `Remove ${contact.nickname} from this device's contacts? This does not contact the peer or erase the active conversation.`,
      ))
    )
      return;
    await run(async () => {
      await applyContext(await api.removeRelationship(contact.relationshipId));
      contactRoster.update(withoutContact(contacts, contact.relationshipId));
      tell(`${contact.nickname} removed from this device`, "ok");
    });
  }

  function finishAddContact() {
    rememberContact();
    closeAddContact();
    applySidebarState({ contactsOpen: false, settingsOpen });
    void tick().then(focusComposer);
  }

  const fileTransfers = new FileTransferController({
    getProtocol: () => context?.protocol,
    onChange: () => (transfers = capTransfers([...transfers])),
    onMessage: upsertMessage,
    onError: (message, detail) => tell(message, "error", detail),
  });
  const filePreviews = new FilePreviewController({
    getTransfer: (id) => transfers.find((item) => item.transferId === id),
    onChange: () => (transfers = capTransfers([...transfers])),
    onError: (message, detail) => logUi("warning", "files", message, detail),
  });
  const fileExports = new FileExportController({
    getPlatform: () => platform,
    downloadBlob: api.fileDownloadBlob,
  });
  const contactRoster = new ContactRoster({
    persist: async (next) => (await api.contacts(next)).contacts,
    onChange: (next) => (contacts = next),
    onError: (error) =>
      logUi("warning", "contacts", "Contacts could not be saved", error),
  });

  const tell = (
    message: string,
    level: "info" | "ok" | "error" = "info",
    detail?: unknown,
  ) => {
    clearTimeout(noticeTimer);
    notice = { message, level };
    logUi(
      level === "error" ? "error" : "info",
      "notification",
      message,
      detail,
    );
    noticeTimer = window.setTimeout(
      () => (notice = null),
      level === "error" ? 7000 : 3500,
    );
  };

  function logUi(
    level: UiLogLevel,
    area: string,
    message: string,
    detail?: unknown,
  ) {
    uiLogs = [createUiEntry(level, area, message, detail), ...uiLogs].slice(
      0,
      200,
    );
  }

  const connection = new ClientConnectionController({
    issueTicket: api.wsTicket,
    socketUrl: () => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${location.host}/ws/client`;
    },
    getPairingId: () => context?.settings.peer.pairingId || "",
    onStateChange: (state) => (socketState = state),
    onEvent: handleClientEvent,
    onConnected: () => void resyncClientState(),
    onInvalidEvent: () => tell("Ignored an invalid server event", "error"),
    onLog: (level, message, detail) => logUi(level, "network", message, detail),
  });

  function copyFeedbackReport() {
    const report = formatAppDiagnostics({
      entries: uiLogs,
      paired: Boolean(context?.settings?.peer?.pairingId),
      socketState,
      localServiceState,
      callState: mediaState.callState,
      remoteMediaReady: Boolean(mediaState.remoteReady),
      messageCount: messages.length,
      transfers,
      platform,
    });
    void copyText(report, "Software diagnostics copied");
  }

  async function refreshAndroidStorageStatus() {
    const storage = await androidStorageDirectory();
    if (!storage || !platform) return;
    platform = { ...platform, storage: { directoryScoped: true, ...storage } };
  }

  async function chooseAndroidSaveDirectory() {
    if (storageBusy) return false;
    storageBusy = "choose";
    try {
      const result = await chooseAndroidStorageDirectory();
      await refreshAndroidStorageStatus();
      if (result?.cancelled) return false;
      if (result?.configured)
        tell(`Android save directory: ${result.label || "selected"}`, "ok");
      return result?.configured === true;
    } finally {
      storageBusy = "";
    }
  }

  async function clearAndroidSaveDirectory() {
    if (
      !(await askConfirmation(
        "Remove access to the selected Android save directory? Files already saved there will remain on the device.",
      ))
    )
      return;
    if (storageBusy) return;
    storageBusy = "clear";
    try {
      await clearAndroidStorageDirectory();
      await refreshAndroidStorageStatus();
      tell("Android save-directory access removed", "ok");
    } finally {
      storageBusy = "";
    }
  }

  async function ensureUserSaveTarget() {
    if (!platform?.storage.directoryScoped) return true;
    if ((await androidStorageDirectory())?.configured) return true;
    return chooseAndroidSaveDirectory();
  }

  async function removeIncomingTransfer(transferId: string) {
    const selected = transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (
      !(await askConfirmation(
        `Remove the local copy of ${selected?.fileName || "this file"}? The message will remain in the conversation.`,
      ))
    )
      return;
    await api.fileRemove(transferId);
    const removed = transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (removed?.previewUrl?.startsWith("blob:"))
      URL.revokeObjectURL(removed.previewUrl);
    if (mediaViewer?.transferId === transferId) mediaViewer = null;
    if (savingFile?.transferId === transferId) savingFile = null;
    if (removed) {
      transfers = capTransfers([
        ...transfers.filter((transfer) => transfer.transferId !== transferId),
        transferSync.removedTransferTombstone(removed),
      ]);
    }
    tell("Local file copy removed", "ok");
  }

  const run = async (fn: () => Promise<unknown>) => {
    notice = null;
    try {
      return await fn();
    } catch (error) {
      tell(
        actionError.formatUnexpectedActionMessage(error, platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
    }
  };

  function upsertMessage(next: Message) {
    const existing = messages.findIndex(
      (message) => message.messageId === next.messageId,
    );
    messages =
      existing < 0
        ? [...messages, next].slice(-100)
        : messages.map((message, index) =>
            index === existing ? next : message,
          );
    if (existing < 0 && next.direction === "received") {
      liveAnnouncement = `New message from ${next.fromDisplayName || "your peer"}`;
    }
  }

  function acknowledgeOutgoingMessage(next: Message) {
    messages = messageDelivery.withoutAcknowledgedPending(messages, next);
    upsertMessage({ ...next, deliveryStatus: "delivered" });
  }

  function applyMessageDeletion(message: Message) {
    messages = withoutMessage(messages, message.messageId);
    if (replyingTo?.messageId === message.messageId) replyingTo = null;
    const transferId =
      message.payload.kind === "file_offer"
        ? message.payload.transferId || ""
        : "";
    if (!transferId) return;
    fileTransfers.cancel(transferId);
    const transfer = transfers.find(
      (candidate) => candidate.transferId === transferId,
    );
    if (transfer?.previewUrl?.startsWith("blob:"))
      URL.revokeObjectURL(transfer.previewUrl);
    transfers = transfers.filter(
      (candidate) => candidate.transferId !== transferId,
    );
    if (mediaViewer?.transferId === transferId) mediaViewer = null;
    if (savingFile?.transferId === transferId) savingFile = null;
  }

  async function deleteMessage(messageId: string) {
    if (!peerActionsReady) return;
    if (
      !(await askConfirmation(
        "Delete this message for both you and your peer?",
      ))
    )
      return;
    await run(async () => {
      const result = await api.deleteMessage(messageId);
      if (result.deleted) {
        const message = messages.find(
          (candidate) => candidate.messageId === messageId,
        );
        if (message) applyMessageDeletion(message);
      }
      if (result.persistenceWarning) tell(result.persistenceWarning, "error");
    });
  }

  async function deleteFileForBoth(transferId: string) {
    const selected = transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (
      !(await askConfirmation(
        `Delete ${selected?.fileName || "this file"} for both you and your peer? Cached received bytes will also be removed.`,
      ))
    )
      return;
    await run(async () => {
      const result = await api.deleteFileBoth(transferId);
      if (result.deleted) {
        fileTransfers.cancel(transferId);
        const removedMessage = messages.find(
          (message) => message.payload.transferId === transferId,
        );
        if (removedMessage) applyMessageDeletion(removedMessage);
      }
      if (result.persistenceWarning) tell(result.persistenceWarning, "error");
      else tell("File deleted for both sides", "ok");
    });
  }

  async function attachFileNote(
    transferId: string,
    note: string,
  ): Promise<boolean> {
    const cleaned = sanitizeFreeText(note, 8000);
    try {
      const result = await api.attachFileNote(transferId, cleaned);
      if (result.attached) {
        messages = messages.map((message) =>
          message.payload.transferId === transferId
            ? { ...message, payload: { ...message.payload, caption: cleaned } }
            : message,
        );
        transfers = transfers.map((transfer) =>
          transfer.transferId === transferId
            ? { ...transfer, caption: cleaned }
            : transfer,
        );
      }
      if (result.persistenceWarning) tell(result.persistenceWarning, "error");
      else tell("File note updated for both sides", "ok");
      return result.attached;
    } catch (error) {
      tell(
        actionError.formatUnexpectedActionMessage(error, platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    }
  }

  function beginReply(message: Message) {
    replyingTo = message;
    void tick().then(focusComposer);
  }

  function focusComposer() {
    document.getElementById("message-composer-input")?.focus();
  }

  function jumpToReply(messageId: string) {
    const target = document.getElementById(messageDomId(messageId));
    if (!target) {
      tell("The original message is no longer in local history", "info");
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    target.classList.add("reply-highlight");
    window.setTimeout(() => target.classList.remove("reply-highlight"), 1800);
  }

  async function copyText(value: string, message = "Copied to clipboard") {
    if (!value) return;
    try {
      const nativeCopy = copySensitiveText(value);
      if (nativeCopy && (await nativeCopy)) {
        tell(message, "ok");
        return;
      }
      if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(value);
      tell(message, "ok");
    } catch {
      tell("Clipboard is unavailable in this runtime", "error");
    }
  }

  async function saveIdentity() {
    if (identityBusy || !identityName.trim()) return false;
    identityBusy = true;
    let saved = false;
    try {
      await run(async () => {
        await applyContext(await api.identity(identityName.trim()));
        saved = true;
        tell("Your name was saved", "ok");
        handshake = (await api.handshake()).handshakeLink;
      });
    } finally {
      identityBusy = false;
    }
    return saved;
  }

  async function pairContact(link: string) {
    if (pairingBusy || !link.trim()) return false;
    pairingBusy = true;
    try {
      await applyContext(await api.peer(link.trim()));
      rememberContact(context?.settings.peer.label);
      handshake = (await api.handshake()).handshakeLink || "";
      tell("Contact paired. Compare the identity code before sending.", "ok");
      return true;
    } catch (error) {
      tell(
        actionError.formatUnexpectedActionMessage(error, platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    } finally {
      pairingBusy = false;
    }
  }

  async function markPeerVerified(): Promise<boolean> {
    const pairingId = context?.settings?.peer?.pairingId;
    if (!pairingId) return false;
    try {
      await applyContext(await api.peerVerification(pairingId, true));
      rememberContact();
      tell("Peer identity verified for this pairing", "ok");
      return true;
    } catch (error) {
      tell(
        actionError.formatUnexpectedActionMessage(error, platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    }
  }

  async function clearPairingScopedClientState() {
    messages = [];
    for (const transfer of transfers) {
      if (transfer.previewUrl?.startsWith("blob:"))
        URL.revokeObjectURL(transfer.previewUrl);
    }
    transfers = [];
    mediaViewer = null;
    savingFile = null;
    pendingMediaSnapshot = null;
    mediaState = { callState: "idle" };
    replyingTo = null;
    liveAnnouncement = "";
    lastMediaError = "";
    fileRefreshSequence += 1;
    fileRefreshQueued = false;
    clearTimeout(fileTimer);
    fileTimer = 0;
    try {
      await ensureMedia()?.reconcileServerState({ callState: "idle" });
    } catch (error) {
      logUi(
        "warning",
        "media",
        "Presentation state could not be fully cleared after the peer changed",
        error,
      );
    }
  }

  async function applyContext(nextContext: Context) {
    const previousPairingId = context ? context.settings.peer.pairingId : null;
    // Seed the global identity editor once; afterwards the field is user-owned.
    if (!context)
      identityName = nextContext.settings.identityConfigured
        ? nextContext.settings.displayName
        : "";
    const pairingChanged = didPairingScopeChange(
      previousPairingId,
      nextContext.settings.peer.pairingId,
    );
    if (pairingChanged) messagesReady = false;
    context = nextContext;
    contactRoster.sync(nextContext.settings.contacts);
    contextMutationSequence += 1;
    if (pairingChanged) await clearPairingScopedClientState();
    synchronizeActiveContact();
  }

  async function unpairPeer() {
    if (unpairBusy || !context?.settings?.peer?.pairingId) return;
    if (
      !(await askConfirmation(
        "Clear this device's peer keys and session? This revokes the current invitation and removes local chat data. It does not erase the other device; use “Clear data on both devices” first if needed.",
      ))
    )
      return;
    unpairBusy = true;
    try {
      await run(async () => {
        const removedRelationshipId =
          context?.settings.peer.relationshipId || "";
        await applyContext(await api.rotateInviteKey());
        if (removedRelationshipId)
          contactRoster.update(withoutContact(contacts, removedRelationshipId));
        handshake = (await api.handshake()).handshakeLink || "";
        tell("Peer keys and session cleared on this device", "ok");
      });
    } finally {
      unpairBusy = false;
    }
  }

  function clearConversation(scope: "local" | "both") {
    return clearConversationData(scope, {
      api,
      hasPairing: Boolean(context?.settings.peer.pairingId),
      canClearBoth: peerActionsReady,
      busy: Boolean(conversationClearBusy || unpairBusy),
      confirmAction: askConfirmation,
      setBusy: (next) => (conversationClearBusy = next),
      clearClientState: clearPairingScopedClientState,
      run,
      notify: (message, level = "ok") => tell(message, level),
    });
  }

  async function saveConversation() {
    if (conversationBusy) return;
    conversationBusy = true;
    try {
      await run(async () => {
        await api.saveConversation();
        tell("Conversation saved with encrypted storage", "ok");
      });
    } finally {
      conversationBusy = false;
    }
  }

  function openSaveFile(transfer: Transfer) {
    savingFile = transfer;
  }

  async function confirmFileSave(options: FileSaveOptions) {
    const transfer = savingFile;
    if (!transfer?.downloadUrl) return false;
    let saved = false;
    await run(async () => {
      if (!(await ensureUserSaveTarget())) return;
      const plaintext = options.mode === "plaintext";
      const fileName = plaintext
        ? transfer.fileName
        : encryptedFileName(transfer.fileName);
      const mimeType = plaintext
        ? transfer.mimeType || "application/octet-stream"
        : "application/pgp-encrypted";
      const target = await fileExports.choose(
        fileName,
        mimeType,
        transfer.totalBytes,
      );
      if (!target) return;
      try {
        const downloadUrl = plaintext
          ? transfer.downloadUrl || ""
          : (await api.fileSave(transfer.transferId, options.gpgFingerprint))
              .downloadUrl;
        await target.save(downloadUrl);
      } catch (error) {
        await target.abort();
        throw error;
      }
      if (!plaintext) await refreshFiles();
      tell(
        plaintext
          ? `${fileName} saved as plaintext`
          : `${fileName} encrypted and saved`,
        "ok",
      );
      saved = true;
    });
    if (saved) savingFile = null;
    return saved;
  }

  async function startCall() {
    if (callBusy) return;
    callBusy = true;
    try {
      await run(async () => {
        await ensureMedia()?.invite();
        tell("Presentation invite sent", "ok");
      });
    } finally {
      callBusy = false;
    }
  }
  async function openMediaViewer(transfer: Transfer) {
    const ready = transfer.previewUrl
      ? transfer
      : await filePreviews.ensure(transfer);
    if (!ready?.previewUrl) {
      tell("This file preview is unavailable", "error");
      return;
    }
    mediaViewer = ready;
  }

  function ready(
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    incomingFrame: HTMLImageElement,
    previewFrame: HTMLImageElement,
  ) {
    remoteVideo = remote;
    localVideo = local;
    remoteFrame = incomingFrame;
    localFrame = previewFrame;
    ensureMedia();
  }

  function ensureMedia() {
    if (media || !remoteVideo || !localVideo || !remoteFrame || !localFrame)
      return media;
    media = new MediaPipeline({
      getPlatform: () => platform,
      getProtocol: () => context?.protocol,
      getPeerReady: () => Boolean(context?.settings?.peer?.pairingId),
      elements: {
        remoteVideo,
        localPreview: localVideo,
        remoteFrame,
        localFrame,
      },
      onState: (patch: Partial<MediaView>) => {
        const hadIncoming = Boolean(mediaState.incoming);
        mediaState = { ...mediaState, ...patch };
        if (!hadIncoming && patch.incoming) {
          liveAnnouncement = "Presentation request from your paired peer";
          tell("Presentation request from your paired peer", "info");
        }
        if (
          patch.lastError &&
          (patch.lastError !== lastMediaError ||
            Date.now() - lastMediaErrorAt > 10_000)
        ) {
          lastMediaError = patch.lastError;
          lastMediaErrorAt = Date.now();
          tell(
            mediaErrorMessage(patch.lastError, platform?.os),
            "error",
            patch.lastError,
          );
        }
        if (patch.lastError === "") lastMediaError = "";
      },
    });
    if (pendingMediaSnapshot) {
      const snapshot = pendingMediaSnapshot;
      pendingMediaSnapshot = null;
      void media.reconcileServerState(snapshot).catch((error) => {
        logUi(
          "warning",
          "media",
          "Presentation-state reconciliation failed",
          error,
        );
      });
    }
    return media;
  }

  async function send(body: string, file: File | null, replyTo = "") {
    notice = null;
    if (body && !file) {
      const clientMessageId = `client-message-${crypto.randomUUID()}`;
      const pending = messageDelivery.createPendingChatMessage(
        body,
        replyTo,
        context?.settings.displayName || "You",
        clientMessageId,
      );
      const pendingId = pending.messageId;
      upsertMessage(pending);
      try {
        const result = await api.message(body, replyTo, clientMessageId);
        if (result.message) acknowledgeOutgoingMessage(result.message);
        if (result.persistenceWarning) tell(result.persistenceWarning, "error");
        if (replyingTo && replyReference(replyingTo) === replyTo)
          replyingTo = null;
      } catch (error) {
        const pendingStillVisible = messages.some(
          (message) => message.messageId === pendingId,
        );
        if (!pendingStillVisible) {
          if (replyingTo && replyReference(replyingTo) === replyTo)
            replyingTo = null;
          return;
        }
        pending.deliveryStatus = messageDelivery.deliveryFailureStatus(
          error instanceof ClientRequestError ? error.status : undefined,
        );
        const definitelyRejected = pending.deliveryStatus === "failed";
        messages = [...messages];
        tell(
          definitelyRejected
            ? error instanceof Error
              ? error.message
              : String(error)
            : "The peer may have received this message, but delivery could not be confirmed.",
          "error",
          error,
        );
        if (definitelyRejected) throw error;
      }
      return;
    }

    if (file) {
      try {
        const prepared = await prepareFileForSend(file, {
          removeEmbeddedMetadata: removeFileMetadata,
        });
        logUi(
          "info",
          "files",
          "Attachment privacy preparation completed",
          metadataReportSummary(prepared),
        );
        if (prepared.warning && !(await askConfirmation(prepared.warning)))
          throw new Error(
            "File not sent because metadata cleaning was declined.",
          );
        const outboundFile = prepared.file;
        const item = fileTransfers.start(
          outboundFile,
          body,
          prepared.coverage,
          outgoingPreview.createOutgoingPreview(outboundFile),
        );
        transfers = capTransfers([...transfers, item]);
      } catch (error) {
        tell(error instanceof Error ? error.message : String(error), "error");
        throw error;
      }
    }
  }

  async function refreshFiles(
    expectedContextSequence = contextMutationSequence,
  ) {
    if (fileRefreshPending) {
      fileRefreshQueued = true;
      return;
    }
    fileRefreshPending = true;
    const sequence = ++fileRefreshSequence;
    try {
      const data = await api.fileResume();
      if (
        sequence !== fileRefreshSequence ||
        expectedContextSequence !== contextMutationSequence
      )
        return;
      const refreshed = hydrateIncomingTransfers(data.resumes || []);
      const reconciled = transferSync.reconcileResumedTransfers(
        transfers,
        refreshed,
        data.outgoingResumes || [],
      );
      transfers = capTransfers(reconciled.items);
      reconciled.outgoingToResume.forEach((transfer) =>
        fileTransfers.resumeStored(transfer),
      );
    } finally {
      fileRefreshPending = false;
      if (fileRefreshQueued) {
        fileRefreshQueued = false;
        void refreshFiles().catch((error) =>
          logUi("warning", "files", "Queued transfer refresh failed", error),
        );
      }
    }
  }

  async function resyncClientState(): Promise<void> {
    if (resyncPromise) return resyncPromise;
    const work = (async () => {
      syncBusy = true;
      let partialSyncFailure = false;
      const startingContextSequence = contextMutationSequence;
      let settingsAvailable = false;
      try {
        const settingsResult = await settleWithin(
          api.settings(),
          INITIAL_SETTINGS_TIMEOUT_MS,
        );
        if (!("value" in settingsResult)) {
          throw new ClientRequestError(
            "The local service did not respond in time. Retry the connection.",
            `GET /api/client/settings exceeded the ${INITIAL_SETTINGS_TIMEOUT_MS}ms startup deadline`,
          );
        }
        const settings = settingsResult.value;
        if (startingContextSequence !== contextMutationSequence) return;
        await applyContext(settings);
        settingsAvailable = true;
        settingsRequestFailed = false;
        localServiceState = "connected";
        localServiceError = "";
      } catch (error) {
        settingsRequestFailed = true;
        localServiceState =
          error instanceof ClientRequestError &&
          (error.status === 401 || error.status === 403)
            ? "unauthorized"
            : context
              ? "degraded"
              : "disconnected";
        localServiceError =
          error instanceof Error
            ? error.message
            : "The local service is unavailable.";
        logUi(
          "warning",
          "network",
          "Local client resynchronization failed",
          error instanceof ClientRequestError ? error.diagnosticDetail : error,
        );
        return;
      }

      const synchronizedContextSequence = contextMutationSequence;
      const [messagesResult, mediaResult] = await Promise.allSettled([
        api.messages(),
        api.mediaState(),
      ]);
      if (synchronizedContextSequence !== contextMutationSequence) return;
      if (messagesResult.status === "fulfilled") {
        if (
          messagesResult.value.pairingId !==
          (context?.settings.peer.pairingId || "")
        )
          return;
        messages = messageDelivery.reconcileDeliveryMessages(
          messagesResult.value.messages || [],
          messages,
        );
        messagesReady = true;
        if (
          replyingTo &&
          !messages.some(
            (message) => message.messageId === replyingTo?.messageId,
          )
        )
          replyingTo = null;
      } else if (settingsAvailable) {
        // The initial history request has settled. Let the timeline restore its
        // best available view instead of leaving live messages in limbo until a
        // later retry succeeds.
        messagesReady = true;
        partialSyncFailure = true;
        logUi(
          "warning",
          "network",
          "Message resynchronization failed",
          messagesResult.reason,
        );
      }
      if (mediaResult.status === "fulfilled") {
        const pipeline = ensureMedia();
        if (pipeline) {
          try {
            await pipeline.reconcileServerState(mediaResult.value);
          } catch (error) {
            partialSyncFailure = true;
            logUi(
              "warning",
              "media",
              "Presentation-state reconciliation failed",
              error,
            );
          }
        } else {
          pendingMediaSnapshot = mediaResult.value;
        }
      } else if (settingsAvailable) {
        partialSyncFailure = true;
        logUi(
          "warning",
          "media",
          "Presentation-state resynchronization failed",
          mediaResult.reason,
        );
      }
      await refreshFiles(synchronizedContextSequence).catch((error) => {
        if (synchronizedContextSequence !== contextMutationSequence) return;
        if (settingsAvailable) {
          partialSyncFailure = true;
          logUi("warning", "files", "Transfer resynchronization failed", error);
        }
      });
      if (settingsAvailable && partialSyncFailure) {
        localServiceState = "degraded";
        localServiceError =
          "Some conversation state could not be refreshed. Retry before starting another action.";
      }
    })();
    resyncPromise = work;
    try {
      await work;
    } finally {
      if (resyncPromise === work) resyncPromise = null;
      syncBusy = false;
    }
  }

  async function resyncAfterContextMutation() {
    // A visibility/WebSocket resync that started for the previous contact is
    // allowed to finish and self-discard via its context sequence. Then start
    // an authoritative fetch for the newly selected relationship.
    if (resyncPromise) await resyncPromise;
    await resyncClientState();
    if (!messagesReady && context?.settings.peer.pairingId) {
      await resyncClientState();
    }
  }

  async function retryConnection() {
    if (syncBusy) return;
    let nativeRecoveryAttempted = false;
    if (
      localServiceState === "unauthorized" ||
      (!context && localServiceState === "disconnected")
    ) {
      nativeRecoveryAttempted = true;
      const recovery = await settleWithin(
        recoverNativeSession(tauriIssueBootstrap, (url) =>
          window.location.replace(url),
        ).catch((error) => {
          logUi(
            "warning",
            "network",
            "Native session recovery could not be started",
            error,
          );
          return false;
        }),
        NATIVE_SESSION_RECOVERY_TIMEOUT_MS,
      );
      if ("value" in recovery && recovery.value) return;
      if (!("value" in recovery)) {
        logUi("warning", "network", "Native session recovery timed out");
      }
    }
    if (socketState !== "connected") connection.retry();
    await resyncClientState();
    if (
      !nativeRecoveryAttempted &&
      shouldAttemptNativeSessionRecovery(
        localServiceState,
        settingsRequestFailed,
      )
    ) {
      const recovery = await settleWithin(
        recoverNativeSession(tauriIssueBootstrap, (url) =>
          window.location.replace(url),
        ).catch((error) => {
          logUi(
            "warning",
            "network",
            "Native session recovery could not be started",
            error,
          );
          return false;
        }),
        NATIVE_SESSION_RECOVERY_TIMEOUT_MS,
      );
      if ("value" in recovery && recovery.value) return;
      if (!("value" in recovery)) {
        logUi("warning", "network", "Native session recovery timed out");
      }
    }
    if (localServiceState === "connected")
      tell("Local service reconnected", "ok");
  }

  function resyncVisibleState() {
    if (document.visibilityState !== "visible") return;
    if (syncPolicy) void syncPolicy.visibilityChanged();
    else void resyncClientState();
  }

  function hydrateIncomingTransfers(items: Transfer[]) {
    const hydrated = transferSync.hydrateIncomingTransfers(items, transfers);
    filePreviews.loadAll(hydrated);
    return hydrated;
  }

  function applyIncomingOffer(payload: MessagePayload) {
    const transferId = payload?.transferId;
    if (
      !transferId ||
      transfers.some((transfer) => transfer.transferId === transferId)
    )
      return;
    transfers = capTransfers([
      ...transfers,
      {
        transferId,
        fileName: payload.fileName || "Shared file",
        mimeType: payload.mimeType || "application/octet-stream",
        caption: payload.caption || "",
        totalChunks: Number(payload.totalChunks || 1),
        receivedChunks: 0,
        complete: false,
        outgoing: false,
        observedAt: Date.now(),
        status: "Waiting for data…",
      },
    ]);
    scheduleFileRefresh(500);
  }

  function scheduleFileRefresh(delay?: number) {
    clearTimeout(fileTimer);
    const hasIncomingWork = transfers.some(
      (transfer) =>
        !transfer.outgoing && !transfer.complete && !transfer.removed,
    );
    if (stopped || !hasIncomingWork) {
      fileTimer = 0;
      return;
    }
    fileTimer = window.setTimeout(async () => {
      if (document.visibilityState === "visible") {
        await refreshFiles().catch((error) =>
          logUi("warning", "files", "Transfer reconciliation failed", error),
        );
      }
      if (!stopped) scheduleFileRefresh();
    }, delay ?? 5_000);
  }

  function handleClientEvent(data: WebSocketEvent) {
    if (data.type === "settings") {
      if (context) void applyContext({ ...context, settings: data.settings });
      else void resyncClientState();
    }

    if (data.type === "resync_required") {
      logUi(
        "warning",
        "network",
        "WebSocket events were skipped; resynchronizing state",
      );
      void resyncClientState();
    }

    const eventPairingId = "pairingId" in data ? data.pairingId : "";
    if (
      eventPairingId &&
      eventPairingId !== (context?.settings.peer.pairingId || "")
    ) {
      if (
        data.type === "peer_message" &&
        data.message?.direction === "received"
      ) {
        const inactive = contacts.find(
          (contact) => contact.pairingId === eventPairingId,
        );
        if (
          inactive &&
          Date.now() - Date.parse(inactive.lastSeenAt) >= 60_000
        ) {
          contactRoster.update(
            upsertContact(contacts, {
              ...inactive,
              lastSeenAt: new Date().toISOString(),
            }),
          );
        }
        liveAnnouncement = `New message from ${inactive?.nickname || data.message.fromDisplayName || "a contact"}`;
      }
      // Inactive relationship events are durably retained by the backend and
      // loaded when that contact is selected; never mix them into this view.
      return;
    }

    if (data.type === "conversation_cleared") {
      const notifyPeerClear = !conversationClearBusy;
      void clearPairingScopedClientState().then(() => {
        if (notifyPeerClear)
          tell("Your contact cleared this chat; pairing retained", "info");
      });
    }

    if (data.type === "file_transfer" && data.transfer) {
      const [authoritative] = hydrateIncomingTransfers([data.transfer]);
      if (!authoritative) return;
      transfers = capTransfers([
        ...transfers.filter(
          (transfer) => transfer.transferId !== authoritative.transferId,
        ),
        authoritative,
      ]);
      logUi(
        "debug",
        "files",
        `${authoritative.transferId}: receiver acknowledged ${authoritative.receivedChunks}/${authoritative.totalChunks} chunks${authoritative.complete ? " (complete)" : ""}`,
      );
      scheduleFileRefresh(authoritative.complete ? 15_000 : 1_000);
      if (authoritative.complete)
        logUi("info", "files", "Incoming transfer completed");
    }

    if (data.type === "peer_message" && data.message) {
      const kind =
        typeof data.message.payload?.kind === "string"
          ? data.message.payload.kind
          : "";
      if (kind.startsWith("iroh_media_")) {
        ensureMedia()?.handlePayload(data.message.payload);
      } else if (kind === "file_chunk" || kind === "file_chunk_batch") {
        // Refresh disk state so skipped/coalesced events cannot leave stale progress.
        void refreshFiles().catch((error) =>
          logUi("warning", "files", "Transfer progress refresh failed", error),
        );
      } else if (kind === "file_transfer_control") {
        const transfer = transfers.find(
          (item) => item.transferId === data.message.payload.transferId,
        );
        if (transfer && typeof data.message.payload.paused === "boolean")
          fileTransfers.handlePeerControl(
            transfer,
            data.message.payload.paused,
          );
      } else {
        if (kind === "file_offer" && data.message.direction === "received") {
          applyIncomingOffer(data.message.payload);
          void refreshFiles().catch((error) =>
            logUi(
              "warning",
              "files",
              "Could not initialize an incoming transfer",
              error,
            ),
          );
        }
        if (
          kind === "chat" &&
          data.message.direction === "sent" &&
          data.message.payload.clientMessageId
        )
          acknowledgeOutgoingMessage(data.message);
        else upsertMessage(data.message);
        if (
          data.message.direction === "received" ||
          data.message.direction === "sent"
        )
          rememberContact();
      }
    }

    if (data.type === "message_deleted" && data.message?.messageId)
      applyMessageDeletion(data.message);
  }

  $: offerTransfersByMessageId = transferSync.linkFileOfferTransfers(
    messages,
    transfers,
  );
  $: offeredTransferIds = new Set(
    messages
      .map((message) =>
        message.payload?.kind === "file_offer"
          ? message.payload.transferId
          : null,
      )
      .filter(Boolean),
  );
  $: unlinkedTransfers = transfers.filter(
    (transfer) => !offeredTransferIds.has(transfer.transferId),
  );
  $: peerLabel = context?.settings?.peer?.label || "Not paired";
  $: relationshipId = context?.settings?.peer?.relationshipId || "";
  $: activeContactName =
    contacts.find((contact) => contact.relationshipId === relationshipId)
      ?.nickname || peerLabel;
  $: pairingId = context?.settings?.peer?.pairingId || "";
  $: peerVerified = Boolean(pairingId && context?.settings?.peer?.verified);
  $: peerStatus = peerConnectionStatus(pairingId, peerVerified);
  $: peerVerificationCode = pairingId ? formatVerificationCode(pairingId) : "";
  $: callLive = mediaState.callState !== "idle" || Boolean(mediaState.incoming);
  $: peerActionsReady =
    localServiceState === "connected" && Boolean(pairingId) && peerVerified;
  $: localStatusLabel = localServiceStatus(localServiceState, socketState);
  $: localStatusOk =
    localServiceState === "connected" && socketState === "connected";
  $: storageLabel = storageStatus(context?.settings?.storage?.mode);
  $: callStateLabel = callStatus(mediaState.callState);
  $: resolvedTheme = resolveTheme(themeMode, systemPrefersDark);
  onMount(() => {
    diagnosticsCleanup = installGlobalUiErrorCapture(
      (entry) => (uiLogs = [entry, ...uiLogs].slice(0, 200)),
    );
    try {
      const appearance = readAppearance(localStorage);
      themeMode = appearance.theme;
      accent = appearance.accent;
      contrastMode = appearance.contrast;
      uiScale = appearance.scale;
      removeFileMetadata =
        readFilePrivacyPreferences(localStorage).removeMetadataBeforeSending;
      ({ contactsOpen, settingsOpen } = readSidebarState(
        localStorage.getItem(SIDEBAR_STATE_KEY),
      ));
    } catch (error) {
      logUi(
        "warning",
        "preferences",
        "Local UI preferences could not be read",
        error,
      );
    }
    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const syncColorScheme = () => (systemPrefersDark = colorScheme.matches);
    syncColorScheme();
    colorScheme.addEventListener("change", syncColorScheme);
    appearanceMediaCleanup = () =>
      colorScheme.removeEventListener("change", syncColorScheme);
    logUi("info", "lifecycle", "UI mounted");
    syncPolicy = new SyncPolicy({
      sync: async () => {
        await resyncClientState();
        return localServiceState === "connected";
      },
      isVisible: () => document.visibilityState === "visible",
      hasPeer: () => Boolean(context?.settings.peer.pairingId),
    });
    syncPolicy.start();
    sessionRotationCleanup = rotateSessionPeriodically();
    connection.start();
    void resyncClientState();
    void Promise.allSettled([detectPlatform(), api.handshake()]).then(
      ([platformResult, handshakeResult]) => {
        if (platformResult.status === "fulfilled")
          platform = platformResult.value;
        else
          logUi(
            "warning",
            "platform",
            "Platform detection failed",
            platformResult.reason,
          );
        if (handshakeResult.status === "fulfilled")
          handshake = handshakeResult.value.handshakeLink || "";
        else
          logUi(
            "warning",
            "network",
            "Handshake link could not be loaded",
            handshakeResult.reason,
          );
        logUi("info", "lifecycle", "Initial client state loaded");
      },
    );
    scheduleFileRefresh(1_000);
    window.addEventListener("pageshow", resyncVisibleState);
    document.addEventListener("visibilitychange", resyncVisibleState);
  });

  onDestroy(() => {
    stopped = true;
    syncPolicy?.stop();
    syncPolicy = null;
    sessionRotationCleanup();
    connection.stop();
    clearTimeout(fileTimer);
    clearTimeout(noticeTimer);
    window.removeEventListener("pageshow", resyncVisibleState);
    document.removeEventListener("visibilitychange", resyncVisibleState);
    media?.destroy?.();
    diagnosticsCleanup();
    appearanceMediaCleanup();
    for (const transfer of transfers) {
      if (transfer.previewUrl?.startsWith("blob:"))
        URL.revokeObjectURL(transfer.previewUrl);
    }
  });
</script>

<div
  class="app-shell"
  data-theme={resolvedTheme}
  data-theme-mode={themeMode}
  data-accent={accent}
  data-contrast={contrastMode}
  data-ui-scale={uiScale}
>
  <p class="visually-hidden" aria-live="polite" aria-atomic="true">
    {liveAnnouncement}
  </p>
  <div class="app-feedback">
    {#if context && (localServiceState === "disconnected" || localServiceState === "degraded" || localServiceState === "unauthorized" || socketState !== "connected")}
      <section
        class="recovery-banner"
        role="status"
        aria-label="Connection recovery"
      >
        <div>
          <strong>{localStatusLabel}</strong><span
            >{localServiceError ||
              "Some live updates may be delayed while the app reconnects."}</span
          >
        </div>
        <button
          class="icon-label"
          disabled={syncBusy}
          onclick={() => run(retryConnection)}
          ><Icon name="refresh" />{syncBusy
            ? "Retrying…"
            : "Retry connection"}</button
        >
      </section>
    {/if}
  </div>

  <ConversationPage
    bind:identityName
    bind:themeMode
    bind:accent
    bind:contrastMode
    bind:uiScale
    bind:removeFileMetadata
    peerLabel={activeContactName}
    {relationshipId}
    {pairingId}
    {peerVerified}
    {peerActionsReady}
    {notice}
    {localServiceState}
    contextAvailable={Boolean(context)}
    {callLive}
    {mediaState}
    {platform}
    capabilities={platform?.capture || {}}
    storageConfigured={Boolean(context?.settings?.storage?.gpgRecipient)}
    {messages}
    {messagesReady}
    {offerTransfersByMessageId}
    {unlinkedTransfers}
    {conversationBusy}
    {callBusy}
    {contacts}
    {contactsOpen}
    {settingsOpen}
    {uiLogs}
    {localStatusOk}
    {localStatusLabel}
    {identityBusy}
    identityConfigured={context?.settings.identityConfigured ?? true}
    {peerStatus}
    {storageLabel}
    {storageBusy}
    {callStateLabel}
    {unpairBusy}
    {conversationClearBusy}
    {replyingTo}
    ontogglecontacts={toggleContacts}
    ontogglesettings={toggleSettings}
    onclosepanels={closeSidebars}
    ondismissnotice={() => (notice = null)}
    onaddcontact={() => openAddContact()}
    onselectcontact={selectContact}
    onremovecontact={removeContact}
    onclearlogs={() => (uiLogs = [])}
    oncopylogs={copyFeedbackReport}
    onsaveidentity={saveIdentity}
    onchoosedirectory={() => run(chooseAndroidSaveDirectory)}
    oncleardirectory={() => run(clearAndroidSaveDirectory)}
    onappearancechange={saveAppearance}
    onfileprivacychange={saveFilePrivacy}
    onclearlocalchat={() => clearConversation("local")}
    onclearbothchat={() => clearConversation("both")}
    onclearkeys={unpairPeer}
    onsaveconversation={saveConversation}
    onstartcall={startCall}
    onready={ready}
    onaccept={() =>
      run(async () => ensureMedia()?.accept(mediaState.incoming?.sessionId))}
    onreject={() =>
      run(async () => ensureMedia()?.decline(mediaState.incoming?.sessionId))}
    onhangup={() => run(async () => ensureMedia()?.hangup())}
    onshare={(options: ShareOptions) =>
      run(async () => ensureMedia()?.startCapture(options))}
    onstopshare={() => run(async () => ensureMedia()?.stopStreaming())}
    onqualitychange={(quality: string) =>
      run(async () => ensureMedia()?.updateQuality(quality))}
    onopenpermissions={() =>
      run(async () => {
        if (await openAndroidApplicationSettings())
          tell(
            "Allow camera and microphone access, then return and start the stream again.",
          );
      })}
    onretry={() => run(retryConnection)}
    onview={openMediaViewer}
    oncopy={copyText}
    onsavefile={openSaveFile}
    onremovefile={(id: string) => run(async () => removeIncomingTransfer(id))}
    onpausefile={(transfer: Transfer, paused: boolean) =>
      fileTransfers.togglePause(
        transferSync.canonicalTransferForAction(transfers, transfer),
        paused,
      )}
    ondeletemessage={deleteMessage}
    ondeletefile={deleteFileForBoth}
    onattachnote={attachFileNote}
    onreply={beginReply}
    onjumptoreply={jumpToReply}
    onsend={send}
    oncancelreply={() => (replyingTo = null)}
  />

  {#if addContactOpen}
    <AddContactDialog
      initialStep={addContactInitialStep}
      {handshake}
      verificationCode={peerVerificationCode}
      contactName={activeContactName}
      onpair={pairContact}
      onverify={markPeerVerified}
      onfinish={finishAddContact}
      onclose={closeAddContact}
      oncopy={copyText}
    />
  {/if}

  {#if savingFile}
    <SaveFileDialog
      transfer={savingFile}
      targetLabel={platform?.storage.directoryScoped
        ? platform.storage.configured
          ? platform.storage.label || "selected Android directory"
          : "an Android directory chosen on save"
        : "the browser download location"}
      initialFingerprint={context?.settings.storage.gpgRecipient || ""}
      onconfirm={confirmFileSave}
      onclose={() => (savingFile = null)}
    />
  {/if}

  <ConfirmDialog bind:this={confirmDialog} />

  {#if mediaViewer?.previewUrl}
    <MediaViewer transfer={mediaViewer} onclose={() => (mediaViewer = null)} />
  {/if}
</div>
