import { api } from "../lib/api.js";
import {
  sentMetadataStatus,
  type MetadataCoverage,
} from "../lib/fileMetadata.js";
import {
  applyTransferPauseReasons,
  applyFileSendProgress,
  createOutgoingTransfer,
  transferPauseReasons,
} from "../lib/fileTransferUi.js";
import type { Message, ProtocolConfig, Transfer } from "../lib/types.js";
import { updateTransferEta } from "../lib/transferEta.js";
import { FileBatchSender } from "./files.js";

interface ControllerOptions {
  getProtocol: () => ProtocolConfig | undefined;
  onChange: (transfer: Transfer) => void;
  onError: (message: string, detail?: unknown) => void;
  onMessage: (message: Message) => void;
}

export class FileTransferController {
  private readonly sender: FileBatchSender;
  private actionSequence = 0;

  constructor(private readonly options: ControllerOptions) {
    this.sender = new FileBatchSender({ getProtocol: options.getProtocol });
  }

  start(
    file: File,
    caption: string,
    coverage: MetadataCoverage,
    preview: { previewUrl?: string; previewBytes?: number },
  ): Transfer {
    const transfer = createOutgoingTransfer(file, caption, preview);
    void this.run(transfer, file, caption, coverage);
    return transfer;
  }

  resumeStored(transfer: Transfer): void {
    if (!transfer.outgoing || transfer.complete || transfer.removed) return;
    void this.runStored(transfer);
  }

  cancel(transferId: string): void {
    this.sender.cancel(transferId);
  }

  async togglePause(transfer: Transfer, paused: boolean): Promise<void> {
    if (
      transfer.complete ||
      transfer.removed ||
      transfer.transferId.startsWith("pending-")
    )
      return;
    const localReason = transfer.outgoing ? "sender" : "receiver";
    const reasons = transferPauseReasons(transfer);
    if (!paused && !reasons.has(localReason) && !reasons.has("error")) return;
    // Capture a monotonic sequence so a failure rollback is discarded if a
    // newer pause/resume action or peer control event has since mutated the
    // transfer; otherwise the rollback would clobber the newer state.
    const sequence = ++this.actionSequence;
    const previous = {
      paused: transfer.paused,
      pausedBy: transfer.pausedBy,
      pauseReasons: transfer.pauseReasons
        ? [...transfer.pauseReasons]
        : undefined,
      status: transfer.status,
    };
    if (paused && transfer.outgoing)
      this.sender.pause(transfer.transferId, localReason);
    if (paused) reasons.add(localReason);
    else {
      reasons.delete(localReason);
      reasons.delete("error");
    }
    applyTransferPauseReasons(transfer, reasons);
    updateTransferEta(transfer, transfer.receivedChunks);
    if (!paused && !reasons.size) transfer.status = "Resuming…";
    this.options.onChange(transfer);
    try {
      await api.fileTransferControl(transfer.transferId, paused);
      if (sequence !== this.actionSequence) return;
      if (!paused && transfer.outgoing)
        this.sender.resume(transfer.transferId, ["sender", "error"]);
      if (!paused && !transfer.outgoing) {
        transfer.status = "Receiving…";
        this.options.onChange(transfer);
      }
    } catch (error) {
      if (paused && transfer.outgoing)
        this.sender.resume(transfer.transferId, [localReason]);
      if (sequence === this.actionSequence) {
        Object.assign(transfer, previous);
        this.options.onChange(transfer);
      }
      this.options.onError(
        "File pause/resume could not be shared with the peer",
        error,
      );
    }
  }

  handlePeerControl(transfer: Transfer, paused: boolean): void {
    this.actionSequence += 1;
    const reason = transfer.outgoing ? "receiver" : "sender";
    const reasons = transferPauseReasons(transfer);
    if (transfer.outgoing) {
      if (paused) this.sender.pause(transfer.transferId, reason);
      else this.sender.resume(transfer.transferId, [reason, "error"]);
    }
    if (paused) reasons.add(reason);
    else {
      reasons.delete(reason);
      reasons.delete("error");
    }
    applyTransferPauseReasons(transfer, reasons);
    updateTransferEta(transfer, transfer.receivedChunks);
    this.options.onChange(transfer);
  }

  private async run(
    transfer: Transfer,
    file: File,
    caption: string,
    coverage: MetadataCoverage,
  ): Promise<void> {
    try {
      const sent = await this.sender.send(
        file,
        transfer.clientTransferId || "",
        caption,
        (progress) => {
          applyFileSendProgress(transfer, progress);
          this.options.onChange(transfer);
        },
      );
      Object.assign(transfer, {
        transferId: sent.transferId,
        totalChunks: sent.totalChunks,
        receivedChunks: sent.totalChunks,
        complete: true,
        paused: false,
        status: sentMetadataStatus(coverage),
      });
      delete transfer.pausedBy;
      delete transfer.pauseReasons;
      this.options.onChange(transfer);
      if (sent.offerMessage) this.options.onMessage(sent.offerMessage);
      if (sent.persistenceWarning)
        this.options.onError(sent.persistenceWarning, sent.persistenceWarning);
    } catch (error) {
      if ((error as Error | undefined)?.name === "FileSendCancelledError")
        return;
      transfer.paused = false;
      delete transfer.pausedBy;
      delete transfer.pauseReasons;
      transfer.status = "Send failed";
      this.options.onChange(transfer);
      this.options.onError(
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }

  private async runStored(transfer: Transfer): Promise<void> {
    try {
      const sent = await this.sender.resumeStored(
        transfer.transferId,
        transfer.totalChunks,
        transfer.receivedChunks,
        (progress) => {
          applyFileSendProgress(transfer, progress);
          this.options.onChange(transfer);
        },
      );
      if (!sent) return;
      Object.assign(transfer, {
        receivedChunks: sent.totalChunks,
        complete: true,
        paused: false,
        status: "Delivered",
      });
      delete transfer.pausedBy;
      delete transfer.pauseReasons;
      this.options.onChange(transfer);
      if (sent.offerMessage) this.options.onMessage(sent.offerMessage);
      if (sent.persistenceWarning)
        this.options.onError(sent.persistenceWarning, sent.persistenceWarning);
    } catch (error) {
      if ((error as Error | undefined)?.name === "FileSendCancelledError")
        return;
      transfer.status = "Resume failed";
      this.options.onChange(transfer);
      this.options.onError(
        error instanceof Error ? error.message : String(error),
        error,
      );
    }
  }
}
