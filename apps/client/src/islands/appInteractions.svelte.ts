import { tick } from "svelte";
import { SvelteSet } from "svelte/reactivity";
import { api, ClientRequestError } from "../lib/api";
import * as actionError from "../lib/actionError";
import { clearConversationData } from "../lib/conversationData";
import { withoutContact } from "../lib/contacts";
import { metadataReportSummary, prepareFileForSend } from "../lib/fileMetadata";
import { formatAppDiagnostics } from "../lib/appDiagnostics";
import { encryptedFileName, type FileSaveOptions } from "../lib/fileSave";
import * as messageDelivery from "../lib/messageDelivery";
import { mediaErrorMessage } from "../lib/mediaErrorMessage";
import * as messageList from "../lib/messageList";
import * as outgoingPreview from "../lib/outgoingPreview";
import { didPairingScopeChange } from "../lib/pairingScope";
import { messageDomId, replyReference } from "../lib/replyState";
import { sanitizeFreeText } from "../lib/sanitize";
import * as transferSync from "../lib/transferSync";
import { capTransfers } from "../lib/transferSync";
import type { Context, MediaView, Message, Transfer } from "../lib/types";
import { FilePreviewController } from "./filePreviewController";
import { FileExportController } from "./fileExportController";
import { FileTransferController } from "./fileTransferController";
import { MediaPipeline } from "./media";
import {
  androidStorageDirectory,
  chooseAndroidStorageDirectory,
  clearAndroidStorageDirectory,
  copySensitiveText,
} from "../platform/tauri";
import { AppContacts } from "./appContacts.svelte.js";

export abstract class AppInteractions extends AppContacts {
  capTransferList = (items: Transfer[]) => {
    const retainedUrl = this.mediaViewer?.previewUrl;
    return retainedUrl
      ? capTransfers(items, 200, new SvelteSet([retainedUrl]))
      : capTransfers(items);
  };
  copyFeedbackReport = () => {
    const report = formatAppDiagnostics({
      entries: this.uiLogs,
      paired: Boolean(this.context?.settings?.peer?.pairingId),
      socketState: this.socketState,
      localServiceState: this.localServiceState,
      callState: this.mediaState.callState,
      remoteMediaReady: Boolean(this.mediaState.remoteReady),
      messageCount: this.messages.length,
      transfers: this.transfers,
      platform: this.platform,
      infrastructure: this.infrastructureMetrics.view,
    });
    void this.copyText(report, "Software diagnostics copied");
  };
  refreshAndroidStorageStatus = async () => {
    const storage = await androidStorageDirectory();
    if (!storage || !this.platform) return;
    this.platform = {
      ...this.platform,
      storage: { directoryScoped: true, ...storage },
    };
  };
  chooseAndroidSaveDirectory = async () => {
    if (this.storageBusy) return false;
    this.storageBusy = "choose";
    try {
      const result = await chooseAndroidStorageDirectory();
      await this.refreshAndroidStorageStatus();
      if (result?.cancelled) return false;
      if (result?.configured)
        this.tell(
          `Android save directory: ${result.label || "selected"}`,
          "ok",
        );
      return result?.configured === true;
    } finally {
      this.storageBusy = "";
    }
  };
  clearAndroidSaveDirectory = async () => {
    if (
      !(await this.askConfirmation(
        "Remove access to the selected Android save directory? Files already saved there will remain on the device.",
      ))
    )
      return;
    if (this.storageBusy) return;
    this.storageBusy = "clear";
    try {
      await clearAndroidStorageDirectory();
      await this.refreshAndroidStorageStatus();
      this.tell("Android save-directory access removed", "ok");
    } finally {
      this.storageBusy = "";
    }
  };
  ensureUserSaveTarget = async () => {
    if (!this.platform?.storage.directoryScoped) return true;
    if ((await androidStorageDirectory())?.configured) return true;
    return this.chooseAndroidSaveDirectory();
  };
  removeIncomingTransfer = async (transferId: string) => {
    const selected = this.transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (
      !(await this.askConfirmation(
        `Remove the local copy of ${selected?.fileName || "this file"}? The message will remain in the conversation.`,
      ))
    )
      return;
    await api.fileRemove(transferId);
    const removed = this.transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (removed?.previewUrl?.startsWith("blob:"))
      URL.revokeObjectURL(removed.previewUrl);
    if (this.mediaViewer?.transferId === transferId) this.mediaViewer = null;
    if (this.savingFile?.transferId === transferId) this.savingFile = null;
    if (removed) {
      this.transfers = this.capTransferList([
        ...this.transfers.filter(
          (transfer) => transfer.transferId !== transferId,
        ),
        transferSync.removedTransferTombstone(removed),
      ]);
    }
    this.tell("Local file copy removed", "ok");
  };
  upsertMessage = (next: Message) => {
    const existing = messageList.logicalMessageIndex(this.messages, next);
    this.messages = messageList
      .upsertConversationMessage(this.messages, next)
      .slice(-100);
    if (existing < 0 && next.direction === "received") {
      this.liveAnnouncement = `New message from ${next.fromDisplayName || "your peer"}`;
    }
  };
  acknowledgeOutgoingMessage = (next: Message) => {
    this.messages = messageDelivery.withoutAcknowledgedPending(
      this.messages,
      next,
    );
    this.upsertMessage({ ...next, deliveryStatus: "delivered" });
  };
  applyMessageDeletion = (message: Message) => {
    this.messages = messageList.withoutMessage(
      this.messages,
      message.messageId,
    );
    if (this.replyingTo?.messageId === message.messageId)
      this.replyingTo = null;
    const transferId =
      message.payload.kind === "file_offer"
        ? message.payload.transferId || ""
        : "";
    if (!transferId) return;
    this.fileTransfers.cancel(transferId);
    const transfer = this.transfers.find(
      (candidate) => candidate.transferId === transferId,
    );
    if (transfer?.previewUrl?.startsWith("blob:"))
      URL.revokeObjectURL(transfer.previewUrl);
    this.transfers = this.transfers.filter(
      (candidate) => candidate.transferId !== transferId,
    );
    if (this.mediaViewer?.transferId === transferId) this.mediaViewer = null;
    if (this.savingFile?.transferId === transferId) this.savingFile = null;
  };
  deleteMessage = async (messageId: string) => {
    if (!this.peerActionsReady) return;
    if (
      !(await this.askConfirmation(
        "Delete this message for both you and your peer?",
      ))
    )
      return;
    await this.run(async () => {
      const result = await api.deleteMessage(messageId);
      if (result.deleted) {
        const message = this.messages.find(
          (candidate) => candidate.messageId === messageId,
        );
        if (message) this.applyMessageDeletion(message);
      }
      if (result.persistenceWarning)
        this.tell(result.persistenceWarning, "error");
    });
  };
  deleteFileForBoth = async (transferId: string) => {
    const selected = this.transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (
      !(await this.askConfirmation(
        `Delete ${selected?.fileName || "this file"} for both you and your peer? Cached received bytes will also be removed.`,
      ))
    )
      return;
    await this.run(async () => {
      const result = await api.deleteFileBoth(transferId);
      if (result.deleted) {
        this.fileTransfers.cancel(transferId);
        const removedMessage = this.messages.find(
          (message) => message.payload.transferId === transferId,
        );
        if (removedMessage) this.applyMessageDeletion(removedMessage);
      }
      if (result.persistenceWarning)
        this.tell(result.persistenceWarning, "error");
      else this.tell("File deleted for both sides", "ok");
    });
  };
  attachFileNote = async (
    transferId: string,
    note: string,
  ): Promise<boolean> => {
    const cleaned = sanitizeFreeText(note, 8000);
    try {
      const result = await api.attachFileNote(transferId, cleaned);
      if (result.attached) {
        this.messages = this.messages.map((message) =>
          message.payload.transferId === transferId
            ? { ...message, payload: { ...message.payload, caption: cleaned } }
            : message,
        );
        this.transfers = this.transfers.map((transfer) =>
          transfer.transferId === transferId
            ? { ...transfer, caption: cleaned }
            : transfer,
        );
      }
      if (result.persistenceWarning)
        this.tell(result.persistenceWarning, "error");
      else this.tell("File note updated for both sides", "ok");
      return result.attached;
    } catch (error) {
      this.tell(
        actionError.formatUnexpectedActionMessage(error, this.platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    }
  };
  beginReply = (message: Message) => {
    this.replyingTo = message;
    void tick().then(this.focusComposer);
  };
  override focusComposer = () => {
    document.getElementById("message-composer-input")?.focus();
  };
  jumpToReply = (messageId: string) => {
    const target = document.getElementById(messageDomId(messageId));
    if (!target) {
      this.tell("The original message is no longer in local history", "info");
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    target.classList.add("reply-highlight");
    window.setTimeout(() => target.classList.remove("reply-highlight"), 1800);
  };
  copyText = async (value: string, message = "Copied to clipboard") => {
    if (!value) return;
    try {
      const nativeCopy = copySensitiveText(value);
      if (nativeCopy && (await nativeCopy)) {
        this.tell(message, "ok");
        return;
      }
      if (!navigator.clipboard) throw new Error("Clipboard API unavailable");
      await navigator.clipboard.writeText(value);
      this.tell(message, "ok");
    } catch {
      this.tell("Clipboard is unavailable in this runtime", "error");
    }
  };
  clearPairingScopedClientState = async () => {
    this.messages = [];
    for (const transfer of this.transfers) {
      if (transfer.previewUrl?.startsWith("blob:"))
        URL.revokeObjectURL(transfer.previewUrl);
    }
    this.transfers = [];
    this.mediaViewer = null;
    this.savingFile = null;
    this.pendingMediaSnapshot = null;
    this.mediaState = { callState: "idle" };
    this.replyingTo = null;
    this.liveAnnouncement = "";
    this.lastMediaError = "";
    this.fileRefreshSequence += 1;
    this.fileRefreshQueued = false;
    clearTimeout(this.fileTimer);
    this.fileTimer = 0;
    try {
      await this.ensureMedia()?.reconcileServerState({ callState: "idle" });
    } catch (error) {
      this.logUi(
        "warning",
        "media",
        "Presentation state could not be fully cleared after the peer changed",
        error,
      );
    }
  };
  override applyContext = async (nextContext: Context) => {
    const previousPairingId = this.context
      ? this.context.settings.peer.pairingId
      : null;
    // Seed the global identity editor once; afterwards the field is user-owned.
    if (!this.context)
      this.identityName = nextContext.settings.identityConfigured
        ? nextContext.settings.displayName
        : "";
    const pairingChanged = didPairingScopeChange(
      previousPairingId,
      nextContext.settings.peer.pairingId,
    );
    if (pairingChanged) this.messagesReady = false;
    this.context = nextContext;
    this.contactRoster.sync(nextContext.settings.contacts);
    this.pairingSetup.synchronizePeer(
      nextContext.settings.peer.pairingId,
      nextContext.settings.peer.verified,
      nextContext.settings.peer.label,
    );
    this.contextMutationSequence += 1;
    if (pairingChanged) await this.clearPairingScopedClientState();
    this.synchronizeActiveContact();
  };
  override unpairPeer = async () => {
    if (this.unpairBusy || !this.context?.settings?.peer?.pairingId) return;
    if (
      !(await this.askConfirmation(
        "Clear this device's peer keys and session? This revokes the current invitation and removes local chat data. It does not erase the other device; use “Clear data on both devices” first if needed.",
      ))
    )
      return;
    this.unpairBusy = true;
    try {
      await this.run(async () => {
        const removedRelationshipId =
          this.context?.settings.peer.relationshipId || "";
        await this.applyContext(await api.rotateInviteKey());
        if (removedRelationshipId)
          this.contactRoster.update(
            withoutContact(this.contacts, removedRelationshipId),
          );
        this.handshake = (await api.handshake()).handshakeLink || "";
        this.tell("Peer keys and session cleared on this device", "ok");
      });
    } finally {
      this.unpairBusy = false;
    }
  };
  clearConversation = (scope: "local" | "both") => {
    return clearConversationData(scope, {
      api,
      hasPairing: Boolean(this.context?.settings.peer.pairingId),
      canClearBoth: this.peerActionsReady,
      busy: Boolean(this.conversationClearBusy || this.unpairBusy),
      confirmAction: this.askConfirmation,
      setBusy: (next) => (this.conversationClearBusy = next),
      clearClientState: this.clearPairingScopedClientState,
      run: this.run,
      notify: (message, level = "ok") => this.tell(message, level),
    });
  };
  saveConversation = async () => {
    if (this.conversationBusy) return;
    this.conversationBusy = true;
    try {
      await this.run(async () => {
        await api.saveConversation();
        this.tell("Conversation saved with encrypted storage", "ok");
      });
    } finally {
      this.conversationBusy = false;
    }
  };
  openSaveFile = (transfer: Transfer) => {
    this.savingFile = transfer;
  };
  confirmFileSave = async (options: FileSaveOptions) => {
    const transfer = this.savingFile;
    if (!transfer?.downloadUrl) return false;
    let saved = false;
    await this.run(async () => {
      if (!(await this.ensureUserSaveTarget())) return;
      const plaintext = options.mode === "plaintext";
      const fileName = plaintext
        ? transfer.fileName
        : encryptedFileName(transfer.fileName);
      const mimeType = plaintext
        ? transfer.mimeType || "application/octet-stream"
        : "application/pgp-encrypted";
      const target = await this.fileExports.choose(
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
      if (!plaintext) await this.refreshFiles();
      this.tell(
        plaintext
          ? `${fileName} saved as plaintext`
          : `${fileName} encrypted and saved`,
        "ok",
      );
      saved = true;
    });
    if (saved) this.savingFile = null;
    return saved;
  };
  startCall = async () => {
    if (this.callBusy) return;
    this.callBusy = true;
    try {
      await this.run(async () => {
        await this.ensureMedia()?.invite();
        this.tell("Presentation invite sent", "ok");
      });
    } finally {
      this.callBusy = false;
    }
  };
  openMediaViewer = async (transfer: Transfer) => {
    const ready = transfer.previewUrl
      ? transfer
      : await this.filePreviews.ensure(transfer);
    if (!ready?.previewUrl) {
      this.tell("This file preview is unavailable", "error");
      return;
    }
    this.mediaViewer = ready;
  };
  closeMediaViewer = () => {
    const previewUrl = this.mediaViewer?.previewUrl || "";
    const remainsTracked = this.transfers.some(
      (transfer) => transfer.previewUrl === previewUrl,
    );
    this.mediaViewer = null;
    this.transfers = this.capTransferList([...this.transfers]);
    if (previewUrl.startsWith("blob:") && !remainsTracked)
      URL.revokeObjectURL(previewUrl);
  };
  ready = (
    remote: HTMLVideoElement,
    local: HTMLVideoElement,
    incomingFrame: HTMLImageElement,
    incomingProgressiveFrame: HTMLCanvasElement,
  ) => {
    this.remoteVideo = remote;
    this.localVideo = local;
    this.remoteFrame = incomingFrame;
    this.remoteProgressiveFrame = incomingProgressiveFrame;
    this.ensureMedia();
  };
  ensureMedia = () => {
    if (
      this.media ||
      !this.remoteVideo ||
      !this.localVideo ||
      !this.remoteFrame ||
      !this.remoteProgressiveFrame
    )
      return this.media;
    this.media = new MediaPipeline({
      getPlatform: () => this.platform,
      getProtocol: () => this.context?.protocol,
      getPeerReady: () => Boolean(this.context?.settings?.peer?.pairingId),
      getCompressionPressure: () =>
        this.infrastructureMetrics.compressionPressure,
      onMetric: (metric) => this.infrastructureMetrics.recordMedia(metric),
      elements: {
        remoteVideo: this.remoteVideo,
        localPreview: this.localVideo,
        remoteFrame: this.remoteFrame,
        remoteProgressiveFrame: this.remoteProgressiveFrame,
      },
      onState: (patch: Partial<MediaView>) => {
        const hadIncoming = Boolean(this.mediaState.incoming);
        this.mediaState = { ...this.mediaState, ...patch };
        if (!hadIncoming && patch.incoming) {
          this.liveAnnouncement = "Presentation request from your paired peer";
          this.tell("Presentation request from your paired peer", "info");
        }
        if (
          patch.lastError &&
          (patch.lastError !== this.lastMediaError ||
            Date.now() - this.lastMediaErrorAt > 10000)
        ) {
          this.lastMediaError = patch.lastError;
          this.lastMediaErrorAt = Date.now();
          this.tell(
            mediaErrorMessage(patch.lastError, this.platform?.os),
            "error",
            patch.lastError,
          );
        }
        if (patch.lastError === "") this.lastMediaError = "";
      },
    });
    if (this.pendingMediaSnapshot) {
      const snapshot = this.pendingMediaSnapshot;
      this.pendingMediaSnapshot = null;
      void this.media.reconcileServerState(snapshot).catch((error) => {
        this.logUi(
          "warning",
          "media",
          "Presentation-state reconciliation failed",
          error,
        );
      });
    }
    return this.media;
  };
  send = async (body: string, file: File | null, replyTo = "") => {
    this.notice = null;
    if (body && !file) {
      const clientMessageId = `client-message-${crypto.randomUUID()}`;
      const pending = messageDelivery.createPendingChatMessage(
        body,
        replyTo,
        this.context?.settings.displayName || "You",
        clientMessageId,
      );
      const pendingId = pending.messageId;
      this.upsertMessage(pending);
      try {
        const result = await api.message(body, replyTo, clientMessageId);
        if (result.message) {
          this.acknowledgeOutgoingMessage(result.message);
        } else if (result.accepted) {
          this.messages = messageDelivery.updateDeliveryStatus(
            this.messages,
            pendingId,
            "delivered",
          );
        }
        if (result.persistenceWarning)
          this.tell(result.persistenceWarning, "error");
        if (this.replyingTo && replyReference(this.replyingTo) === replyTo)
          this.replyingTo = null;
      } catch (error) {
        const pendingStillVisible = this.messages.some(
          (message) => message.messageId === pendingId,
        );
        if (!pendingStillVisible) {
          if (this.replyingTo && replyReference(this.replyingTo) === replyTo)
            this.replyingTo = null;
          return;
        }
        const deliveryStatus = messageDelivery.deliveryFailureStatus(
          error instanceof ClientRequestError ? error.status : undefined,
        );
        const definitelyRejected = deliveryStatus === "failed";
        this.messages = messageDelivery.updateDeliveryStatus(
          this.messages,
          pendingId,
          deliveryStatus,
        );
        this.tell(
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
          removeEmbeddedMetadata: this.removeFileMetadata,
        });
        this.logUi(
          "info",
          "files",
          "Attachment privacy preparation completed",
          metadataReportSummary(prepared),
        );
        if (prepared.warning && !(await this.askConfirmation(prepared.warning)))
          throw new Error(
            "File not sent because metadata cleaning was declined.",
          );
        const outboundFile = prepared.file;
        const item = this.fileTransfers.start(
          outboundFile,
          body,
          prepared.coverage,
          outgoingPreview.createOutgoingPreview(outboundFile),
        );
        this.transfers = this.capTransferList([...this.transfers, item]);
        if (!this.fileTimer) this.scheduleFileRefresh();
      } catch (error) {
        this.tell(
          error instanceof Error ? error.message : String(error),
          "error",
        );
        throw error;
      }
    }
  };
  fileTransfers = new FileTransferController({
    getProtocol: () => this.context?.protocol,
    trackTransfer: (transfer) => {
      const tracked = $state(transfer);
      return tracked;
    },
    onChange: () =>
      (this.transfers = this.capTransferList([...this.transfers])),
    onMessage: this.upsertMessage,
    onError: (message, detail) => this.tell(message, "error", detail),
  });
  filePreviews = new FilePreviewController({
    getScope: () => this.pairingId,
    getTransfer: (id) =>
      this.transfers.find((item) => !item.outgoing && item.transferId === id),
    onChange: () =>
      (this.transfers = this.capTransferList([...this.transfers])),
    onError: (message, detail) =>
      this.logUi("warning", "files", message, detail),
  });
  fileExports = new FileExportController({
    getPlatform: () => this.platform,
    downloadBlob: api.fileDownloadBlob,
  });
}
