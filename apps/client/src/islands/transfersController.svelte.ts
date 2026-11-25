import { ClientRequestError, api } from "../lib/api";
import * as actionError from "../lib/actionError";
import { type Transfer, type MessagePayload } from "../lib/types";
import { SvelteSet, SvelteMap } from "svelte/reactivity";
import { encryptedFileName, type FileSaveOptions } from "../lib/fileSave";
import { sanitizeFreeText } from "../lib/sanitize";
import type {
  FileConsentStatus,
  FileReceiveDecision,
} from "../lib/fileConsent";
import * as transferSync from "../lib/transferSync";
import { capTransfers } from "../lib/transferSync";
import { FilePreviewController } from "./filePreviewController";
import {
  FileExportController,
  type UserFileExport,
} from "./fileExportController";
import { FileTransferController } from "./fileTransferController";
import type { AppRuntime } from "./appRuntime.svelte.js";

interface ChosenReceive {
  pairingId: string;
  target: UserFileExport;
  approved: boolean;
  saving: boolean;
}

export class TransfersController {
  private readonly destinations = new SvelteMap<string, ChosenReceive>();
  private choosingDestination = false;
  releaseIdlePreviews() {
    const active = this.host.mediaViewer?.previewUrl;
    for (const transfer of this.host.transfers) {
      const preview = transfer.previewUrl;
      if (
        !transfer.complete ||
        !preview?.startsWith("blob:") ||
        transfer.mimeType?.startsWith("audio/") ||
        preview === active
      )
        continue;
      URL.revokeObjectURL(preview);
      delete transfer.previewUrl;
      delete transfer.previewBytes;
    }
  }

  constructor(private readonly host: AppRuntime) {
    this.fileTransfers = new FileTransferController({
      getProtocol: () => this.host.context?.protocol,
      trackTransfer: (transfer) => {
        const tracked = $state(transfer);
        return tracked;
      },
      onChange: () =>
        (this.host.transfers = this.capTransferList([...this.host.transfers])),
      onMessage: this.host.messageActions.upsertMessage,
      onError: (message, detail) => this.host.tell(message, "error", detail),
    });
    this.filePreviews = new FilePreviewController({
      getScope: () => (this.host.stopped ? "" : this.host.pairingId),
      getTransfer: (id) =>
        this.host.transfers.find(
          (item) => !item.outgoing && item.transferId === id,
        ),
      onError: (message, detail) =>
        this.host.logUi("warning", "files", message, detail),
    });
    this.fileExports = new FileExportController({
      getPlatform: () => this.host.platform,
      downloadBlob: api.fileDownloadBlob,
    });
    this.statusQueryAttemptedAt = new SvelteMap<string, number>();
  }
  capTransferList = (items: Transfer[]) => {
    const retainedUrl = this.host.mediaViewer?.previewUrl;
    return retainedUrl
      ? capTransfers(items, 200, new SvelteSet([retainedUrl]))
      : capTransfers(items);
  };
  removeIncomingTransfer = async (transferId: string) => {
    const pairingId = this.host.pairingId;
    const isCurrent = () =>
      !this.host.stopped && this.host.pairingId === pairingId;
    const selected = this.host.transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (
      !(await this.host.askConfirmation(
        `Remove the local copy of ${selected?.fileName || "this file"}? The message will remain in the conversation.`,
      ))
    )
      return;
    if (!isCurrent()) return;
    await api.fileRemove(transferId);
    this.releaseReceiveDestination(transferId);
    if (!isCurrent()) return;
    const removed = this.host.transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (removed?.previewUrl?.startsWith("blob:"))
      URL.revokeObjectURL(removed.previewUrl);
    if (this.host.mediaViewer?.transferId === transferId)
      this.host.mediaViewer = null;
    if (this.host.savingFile?.transferId === transferId)
      this.host.savingFile = null;
    if (removed) {
      this.host.transfers = this.capTransferList([
        ...this.host.transfers.filter(
          (transfer) => transfer.transferId !== transferId,
        ),
        transferSync.removedTransferTombstone(removed),
      ]);
    }
    this.host.tell("Local file copy removed.", "ok");
  };
  deleteFileForBoth = async (transferId: string) => {
    const pairingId = this.host.pairingId;
    const isCurrent = () =>
      !this.host.stopped && this.host.pairingId === pairingId;
    const selected = this.host.transfers.find(
      (transfer) => transfer.transferId === transferId,
    );
    if (
      !(await this.host.askConfirmation(
        `Delete ${selected?.fileName || "this file"} from both devices? Cached copies will also be removed. Exported copies will remain.`,
      ))
    )
      return;
    if (!isCurrent() || !this.host.peerActionsReady) return;
    await this.host.run(async () => {
      const result = await api.deleteFileBoth(transferId);
      if (!isCurrent()) return;
      if (result.deleted) {
        this.fileTransfers.cancel(transferId);
        const removedMessage = this.host.messages.find(
          (message) => message.payload.transferId === transferId,
        );
        if (removedMessage)
          this.host.messageActions.applyMessageDeletion(removedMessage);
      }
      if (result.persistenceWarning)
        this.host.tell(result.persistenceWarning, "error");
      else this.host.tell("File deleted on both devices.", "ok");
    });
  };
  attachFileNote = async (
    transferId: string,
    note: string,
  ): Promise<boolean> => {
    const pairingId = this.host.pairingId;
    const isCurrent = () =>
      !this.host.stopped && this.host.pairingId === pairingId;
    if (!isCurrent()) return false;
    const cleaned = sanitizeFreeText(note, 8000);
    try {
      const result = await api.attachFileNote(transferId, cleaned);
      if (!isCurrent()) return false;
      if (result.attached) {
        this.host.messages = this.host.messages.map((message) =>
          message.payload.transferId === transferId
            ? { ...message, payload: { ...message.payload, caption: cleaned } }
            : message,
        );
        this.host.transfers = this.host.transfers.map((transfer) =>
          transfer.transferId === transferId
            ? { ...transfer, caption: cleaned }
            : transfer,
        );
      }
      if (result.persistenceWarning)
        this.host.tell(result.persistenceWarning, "error");
      else this.host.tell("File note updated on both devices.", "ok");
      return result.attached;
    } catch (error) {
      this.host.tell(
        actionError.formatUnexpectedActionMessage(
          error,
          this.host.platform?.os,
        ),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
      return false;
    }
  };
  openSaveFile = (transfer: Transfer) => {
    this.host.savingFile = transfer;
  };
  confirmFileSave = async (options: FileSaveOptions) => {
    const transfer = this.host.savingFile;
    if (!transfer?.downloadUrl) return false;
    let saved = false;
    await this.host.run(async () => {
      if (!(await this.host.platformActions.ensureUserSaveTarget())) return;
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
      this.host.tell(
        plaintext
          ? `${fileName} saved as plaintext`
          : `${fileName} encrypted and saved`,
        "ok",
      );
      saved = true;
    });
    if (saved) this.host.savingFile = null;
    return saved;
  };
  openMediaViewer = async (transfer: Transfer) => {
    const sequence = ++this.previewSequence;
    const pairingId = this.host.pairingId;
    this.releaseViewer();
    if (transfer.previewUrl) this.filePreviews.cancel();
    const ready = transfer.previewUrl
      ? transfer
      : await this.filePreviews.ensure(transfer);
    if (
      this.host.stopped ||
      this.host.pairingId !== pairingId ||
      sequence !== this.previewSequence
    )
      return;
    if (!ready?.previewUrl) {
      this.host.tell("This file preview is unavailable.", "error");
      return;
    }
    this.host.mediaViewer = ready;
    this.host.transfers = this.capTransferList([...this.host.transfers]);
  };
  decideIncomingOffer = (decision: FileReceiveDecision) =>
    this.host.run(async () => {
      const pairingId = this.host.pairingId;
      const id = decision.commitment.transferId;
      const message = this.host.messages.find(
        (item) => item.messageId === decision.offerId,
      );
      let chosen: ChosenReceive | undefined;
      if (decision.choice === "selectedDestination") {
        if (this.choosingDestination || this.destinations.size >= 4)
          throw new Error(
            "Finish or remove a pending save before choosing another destination.",
          );
        if (!message || this.destinations.has(id)) return;
        this.choosingDestination = true;
        try {
          const target = await this.fileExports.chooseReceiveDestination(
            id,
            message.payload.fileName || "received-file",
            message.payload.mimeType || "application/octet-stream",
            decision.commitment.size,
          );
          if (!target) return;
          if (this.host.stopped || this.host.pairingId !== pairingId) {
            await target.abort();
            return;
          }
          chosen = { pairingId, target, approved: false, saving: false };
          this.destinations.set(id, chosen);
        } finally {
          this.choosingDestination = false;
        }
      }
      let status: FileConsentStatus;
      try {
        ({ status } = await api.fileReceiveDecision(decision));
      } catch (error) {
        if (chosen) this.releaseReceiveDestination(id);
        throw error;
      }
      if (chosen && status === "accepted") chosen.approved = true;
      else this.releaseReceiveDestination(id);
      if (this.host.stopped || this.host.pairingId !== pairingId) return;
      const currentMessage = this.host.messages.find(
        (item) => item.messageId === decision.offerId,
      );
      if (currentMessage)
        this.host.messageActions.upsertMessage({
          ...currentMessage,
          payload: { ...currentMessage.payload, receiveConsent: status },
        });
      if (chosen?.approved) {
        if (currentMessage) this.applyIncomingOffer(currentMessage.payload);
        const transfer = this.host.transfers.find(
          (item) => !item.outgoing && item.transferId === id,
        );
        if (transfer) this.saveToReceiveDestination(transfer);
      }
    });
  saveToReceiveDestination = (transfer: Transfer) => {
    const id = transfer.transferId;
    const downloadUrl = transfer.downloadUrl;
    const chosen = this.destinations.get(id);
    if (
      !chosen?.approved ||
      chosen.saving ||
      transfer.outgoing ||
      transfer.removed ||
      !transfer.complete ||
      !downloadUrl ||
      chosen.pairingId !== this.host.pairingId
    )
      return;
    chosen.saving = true;
    void (async () => {
      try {
        await chosen.target.save(downloadUrl);
        if (this.destinations.get(id) === chosen)
          this.host.tell("File saved to the chosen destination.", "ok");
      } catch {
        if (this.destinations.get(id) === chosen)
          this.host.tell(
            "The file could not be saved. Its verified copy is available to save again in this session.",
            "error",
          );
      } finally {
        if (this.destinations.get(id) === chosen)
          this.releaseReceiveDestination(id);
      }
    })();
  };
  private releaseReceiveDestination(id: string) {
    const chosen = this.destinations.get(id);
    if (!chosen) return;
    this.destinations.delete(id);
    void chosen.target.abort().catch(() => {});
  }
  cancelReceiveDestinations = () => {
    for (const id of this.destinations.keys())
      this.releaseReceiveDestination(id);
  };
  closeMediaViewer = () => {
    ++this.previewSequence;
    this.filePreviews.cancel();
    this.releaseViewer();
  };
  private releaseViewer() {
    const viewer = this.host.mediaViewer;
    if (!viewer) return;
    this.host.mediaViewer = null;
    const previewUrl = viewer.previewUrl || "";
    const tracked = this.host.transfers.find(
      (transfer) => transfer.previewUrl === previewUrl,
    );
    if (previewUrl.startsWith("blob:") && (!tracked || !viewer.outgoing)) {
      if (tracked) {
        tracked.previewUrl = "";
        tracked.previewBytes = 0;
      }
      URL.revokeObjectURL(previewUrl);
    }
    this.host.transfers = this.capTransferList([...this.host.transfers]);
  }
  private previewSequence = 0;
  fileTransfers: FileTransferController;
  filePreviews: FilePreviewController;
  fileExports: FileExportController;
  private readonly statusQueryAttemptedAt: SvelteMap<string, number>;
  private static readonly STATUS_QUERY_RETRY_MS = 60_000;
  refreshFiles = async (
    expectedContextSequence = this.host.contextMutationSequence,
  ) => {
    if (this.host.stopped) return;
    if (this.host.fileRefreshPending) {
      this.host.fileRefreshQueued = true;
      return;
    }
    this.host.fileRefreshPending = true;
    const sequence = ++this.host.fileRefreshSequence;
    try {
      const data = await api.fileResume();
      if (
        this.host.stopped ||
        sequence !== this.host.fileRefreshSequence ||
        expectedContextSequence !== this.host.contextMutationSequence
      )
        return;
      const refreshed = this.hydrateIncomingTransfers(data.resumes || []);
      const reconciled = transferSync.reconcileResumedTransfers(
        this.host.transfers,
        refreshed,
        data.outgoingResumes || [],
      );
      this.host.transfers = this.capTransferList(reconciled.items);
      refreshed.forEach(this.saveToReceiveDestination);
      reconciled.outgoingToResume.forEach((transfer) =>
        this.fileTransfers.resumeStored(transfer),
      );
      this.queryStaleOutgoingTransfers(reconciled.outgoingToResume);
      this.scheduleFileRefresh();
    } finally {
      this.host.fileRefreshPending = false;
      if (this.host.fileRefreshQueued && !this.host.stopped) {
        this.host.fileRefreshQueued = false;
        void this.refreshFiles().catch((error) =>
          this.host.logUi(
            "warning",
            "files",
            "Queued transfer refresh failed",
            error,
          ),
        );
      }
    }
  };
  private queryStaleOutgoingTransfers(resuming: Transfer[]) {
    if (!this.host.peerActionsReady) return;
    const now = Date.now();
    for (const transfer of this.host.transfers) {
      if (
        !transfer.outgoing ||
        transfer.complete ||
        transfer.removed ||
        resuming.some(
          (candidate) => candidate.transferId === transfer.transferId,
        ) ||
        now - (this.statusQueryAttemptedAt.get(transfer.transferId) ?? 0) <
          TransfersController.STATUS_QUERY_RETRY_MS
      )
        continue;
      this.statusQueryAttemptedAt.set(transfer.transferId, now);
      void api
        .fileTransferStatus(transfer.transferId)
        .then((result) => {
          if (result?.complete) void this.refreshFiles();
        })
        .catch((error) =>
          this.host.logUi(
            "debug",
            "files",
            "Receiver status query could not be delivered",
            error,
          ),
        );
    }
  }
  hydrateIncomingTransfers = (items: Transfer[]) =>
    transferSync.hydrateIncomingTransfers(items, this.host.transfers);
  applyIncomingOffer = (payload: MessagePayload) => {
    const transferId = payload?.transferId;
    if (
      !transferId ||
      this.host.transfers.some((transfer) => transfer.transferId === transferId)
    )
      return;
    this.host.transfers = this.capTransferList([
      ...this.host.transfers,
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
    this.scheduleFileRefresh(500);
  };
  scheduleFileRefresh = (delay?: number) => {
    clearTimeout(this.host.fileTimer);
    const hasWork = this.host.transfers.some(
      (transfer) => !transfer.complete && !transfer.removed,
    );
    if (this.host.stopped || !hasWork) {
      this.host.fileTimer = 0;
      return;
    }
    this.host.fileTimer = window.setTimeout(async () => {
      this.host.fileTimer = 0;
      if (document.visibilityState === "visible") {
        await this.refreshFiles().catch((error) =>
          this.host.logUi(
            "warning",
            "files",
            "Transfer reconciliation failed",
            error,
          ),
        );
      }
      if (!this.host.stopped) this.scheduleFileRefresh();
    }, delay ?? 5000);
  };
}
