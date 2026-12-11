import { ClientRequestError, api } from "../lib/api";
import { type Message } from "../lib/types";
import { tick } from "svelte";
import { clearConversationData } from "../lib/conversationData";
import {
  metadataReportSummary,
  prepareFileForSend,
  type PreparedFile,
} from "../lib/fileMetadata";
import * as messageDelivery from "../lib/messageDelivery";
import * as messageList from "../lib/messageList";
import * as outgoingPreview from "../lib/outgoingPreview";
import { messageDomId, replyReference } from "../lib/replyState";
import type { AppRuntime } from "./appRuntime.svelte.js";

export class MessagesController {
  constructor(private readonly host: AppRuntime) {}
  private readonly preparedAttachments = new WeakMap<
    File,
    {
      removeEmbeddedMetadata: boolean;
      result: Promise<PreparedFile>;
    }
  >();

  private prepareAttachment(file: File): Promise<PreparedFile> {
    const removeEmbeddedMetadata = this.host.removeFileMetadata;
    const cached = this.preparedAttachments.get(file);
    if (cached?.removeEmbeddedMetadata === removeEmbeddedMetadata)
      return cached.result;
    const pairingId = this.host.pairingId;
    const result = prepareFileForSend(file, { removeEmbeddedMetadata }).then(
      (prepared) => {
        if (!this.host.stopped && this.host.pairingId === pairingId)
          this.host.logUi(
            "info",
            "files",
            "Attachment privacy check complete",
            metadataReportSummary(prepared),
          );
        return prepared;
      },
    );
    this.preparedAttachments.set(file, { removeEmbeddedMetadata, result });
    return result;
  }

  inspectAttachment = async (file: File): Promise<void> => {
    await this.prepareAttachment(file);
  };
  upsertMessage = (next: Message) => {
    if (
      this.host.stopped ||
      (next.pairingId && next.pairingId !== this.host.pairingId)
    )
      return;
    const existing = messageList.logicalMessageIndex(this.host.messages, next);
    this.host.messages = messageList
      .upsertConversationMessage(this.host.messages, next)
      .slice(-100);
    if (existing < 0 && next.direction === "received") {
      this.host.liveAnnouncement = `New message from ${next.fromDisplayName || "your contact"}`;
    }
  };
  acknowledgeOutgoingMessage = (next: Message) => {
    this.host.messages = messageDelivery.withoutAcknowledgedPending(
      this.host.messages,
      next,
    );
    this.upsertMessage({ ...next, deliveryStatus: "delivered" });
  };
  applyMessageDeletion = (message: Message) => {
    this.host.messages = messageList.withoutMessage(
      this.host.messages,
      message.messageId,
    );
    if (this.host.replyingTo?.messageId === message.messageId)
      this.host.replyingTo = null;
    const transferId =
      message.payload.kind === "file_offer"
        ? message.payload.transferId || ""
        : "";
    if (!transferId) return;
    this.host.transferActions.fileTransfers.cancel(transferId);
    const transfer = this.host.transfers.find(
      (candidate) => candidate.transferId === transferId,
    );
    if (transfer?.previewUrl?.startsWith("blob:"))
      URL.revokeObjectURL(transfer.previewUrl);
    this.host.transfers = this.host.transfers.filter(
      (candidate) => candidate.transferId !== transferId,
    );
    if (this.host.mediaViewer?.transferId === transferId)
      this.host.mediaViewer = null;
    if (this.host.savingFile?.transferId === transferId)
      this.host.savingFile = null;
  };
  deleteMessage = async (messageId: string) => {
    if (!this.host.peerActionsReady) return;
    const pairingId = this.host.pairingId;
    const isCurrent = () =>
      !this.host.stopped && this.host.pairingId === pairingId;
    if (
      !(await this.host.askConfirmation(
        "Delete this message from both devices?",
      ))
    )
      return;
    if (!isCurrent() || !this.host.peerActionsReady) return;
    await this.host.run(async () => {
      const result = await api.deleteMessage(messageId);
      if (!isCurrent()) return;
      if (result.deleted) {
        const message = this.host.messages.find(
          (candidate) => candidate.messageId === messageId,
        );
        if (message) this.applyMessageDeletion(message);
      }
      if (result.persistenceWarning)
        this.host.tell(result.persistenceWarning, "error");
    });
  };
  beginReply = (message: Message) => {
    this.host.replyingTo = message;
    void tick().then(this.focusComposer);
  };
  focusComposer = () => {
    document.getElementById("message-composer-input")?.focus();
  };
  jumpToReply = (messageId: string) => {
    const target = document.getElementById(messageDomId(messageId));
    if (!target) {
      this.host.tell("The original message is no longer available.", "info");
      return;
    }
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.focus({ preventScroll: true });
    target.classList.add("reply-highlight");
    window.setTimeout(() => target.classList.remove("reply-highlight"), 1800);
  };
  clearConversation = (scope: "local" | "both") => {
    const pairingId = this.host.pairingId;
    return clearConversationData(scope, {
      api,
      hasPairing: Boolean(this.host.context?.settings.peer.pairingId),
      canClearBoth: this.host.peerActionsReady,
      busy: Boolean(this.host.conversationClearBusy || this.host.unpairBusy),
      isCurrent: () =>
        !this.host.stopped &&
        this.host.pairingId === pairingId &&
        (scope === "local" || this.host.peerActionsReady),
      confirmAction: this.host.askConfirmation,
      setBusy: (next) => (this.host.conversationClearBusy = next),
      clearClientState: this.host.clearPairingScopedClientState,
      run: this.host.run,
      notify: (message, level = "ok") => this.host.tell(message, level),
    });
  };
  saveConversation = async () => {
    if (this.host.conversationBusy) return;
    const pairingId = this.host.pairingId;
    this.host.conversationBusy = true;
    try {
      await this.host.run(async () => {
        if (this.host.historyWindow?.canSaveCheckpoint) {
          const status = await api.checkpointStatus();
          if (this.host.stopped || this.host.pairingId !== pairingId) return;
          if (
            status.replacementPassphraseProtected ||
            status.checkpoint?.passphraseProtected
          ) {
            this.host.tell(
              "Use Settings → Saved session to replace a passphrase-protected checkpoint.",
              "info",
              undefined,
              "major",
            );
            return;
          }
          if (
            status.replacementRevision &&
            !(await this.host.askConfirmation(
              "Replace the saved session with your current identity and this conversation’s text history?",
            ))
          )
            return;
          if (this.host.stopped || this.host.pairingId !== pairingId) return;
          await api.saveCheckpoint("active", {
            pairingId,
            expectedRevision: status.replacementRevision,
          });
        } else {
          await api.saveConversation(pairingId);
        }
        if (!this.host.stopped && this.host.pairingId === pairingId) {
          this.host.historyWarningMuted = true;
          this.host.tell("History saved with encryption.", "ok");
        }
      });
    } finally {
      this.host.conversationBusy = false;
    }
  };
  send = async (body: string, file: File | null, replyTo = "") => {
    if (this.host.stopped) return;
    const pairingId = this.host.pairingId;
    const scopeChanged = () =>
      this.host.stopped || this.host.pairingId !== pairingId;
    if (body && !file) {
      const clientMessageId = `client-message-${crypto.randomUUID()}`;
      const pending = messageDelivery.createPendingChatMessage(
        body,
        replyTo,
        this.host.context?.settings.displayName || "You",
        clientMessageId,
      );
      const pendingId = pending.messageId;
      this.upsertMessage(pending);
      try {
        const result = await api.message(body, replyTo, clientMessageId);
        if (scopeChanged()) return;
        if (result.message) {
          this.acknowledgeOutgoingMessage(result.message);
        } else if (result.accepted) {
          this.host.messages = messageDelivery.updateDeliveryStatus(
            this.host.messages,
            pendingId,
            "delivered",
          );
        }
        if (result.persistenceWarning)
          this.host.tell(result.persistenceWarning, "error");
        if (
          this.host.replyingTo &&
          replyReference(this.host.replyingTo) === replyTo
        )
          this.host.replyingTo = null;
      } catch (error) {
        if (scopeChanged()) return;
        const pendingStillVisible = this.host.messages.some(
          (message) => message.messageId === pendingId,
        );
        if (!pendingStillVisible) {
          if (
            this.host.replyingTo &&
            replyReference(this.host.replyingTo) === replyTo
          )
            this.host.replyingTo = null;
          return;
        }
        const deliveryStatus = messageDelivery.deliveryFailureStatus(
          error instanceof ClientRequestError ? error.status : undefined,
        );
        const definitelyRejected = deliveryStatus === "failed";
        this.host.messages = messageDelivery.updateDeliveryStatus(
          this.host.messages,
          pendingId,
          deliveryStatus,
        );
        this.host.tell(
          definitelyRejected
            ? error instanceof Error
              ? error.message
              : String(error)
            : "The contact may have received this message, but delivery could not be confirmed.",
          "error",
          error,
        );
        if (definitelyRejected) throw error;
      }
      return;
    }
    if (file) {
      try {
        const removeFileMetadata = this.host.removeFileMetadata;
        const prepared = await this.prepareAttachment(file);
        if (scopeChanged()) return;
        if (
          prepared.warning &&
          !(await this.host.askConfirmation(prepared.warning))
        )
          throw new Error(
            "The file was not sent because sharing without metadata removal was declined.",
          );
        if (removeFileMetadata !== this.host.removeFileMetadata)
          throw new Error(
            "File privacy settings changed. Review the attachment and send again.",
          );
        const outboundFile = prepared.file;
        if (scopeChanged()) return;
        const item = this.host.transferActions.fileTransfers.start(
          outboundFile,
          body,
          prepared.coverage,
          outgoingPreview.createOutgoingPreview(outboundFile),
        );
        this.host.transfers = this.host.transferActions.capTransferList([
          ...this.host.transfers,
          item,
        ]);
        if (!this.host.fileTimer)
          this.host.transferActions.scheduleFileRefresh();
      } catch (error) {
        this.host.tell(
          error instanceof Error ? error.message : String(error),
          "error",
        );
        throw error;
      }
    }
  };
}
