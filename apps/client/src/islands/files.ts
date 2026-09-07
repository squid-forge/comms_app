import { api, ClientRequestError } from "../lib/api.js";
import { bytesToBase64Url } from "../lib/base64.js";
import { sha256Hex } from "../lib/fileIntegrity.js";
import { fileSizeError } from "../lib/fileLimits.js";
import { positiveNumber } from "../lib/validation.js";
import type {
  FileProtocolConfig,
  FilePauseReason,
  FileSendProgress,
  FileSendResult,
  Message,
  ProtocolConfig,
} from "../lib/types.js";

const FALLBACK_CHUNK_BYTES = 64 * 1024;

interface ActiveFileSend {
  cancelled: boolean;
  lastError: string;
  pauseReasons: Set<FilePauseReason>;
  report: (progress?: Partial<FileSendProgress>) => void;
  waiters: Set<() => void>;
}

class FileSendCancelledError extends Error {
  constructor() {
    super("File send cancelled");
    this.name = "FileSendCancelledError";
  }
}

/**
 * Stages a single file in the backend's encrypted spool, then delivers it to
 * the paired peer in resumable, base64-encoded chunks.
 *
 * The sender validates the size, starts a transfer (`POST /files/transfers`),
 * then uploads all batches to durable local storage. Only after the backend has
 * verified the complete file commitment does delivery begin. Peer progress is
 * still authoritative and monotonic, while restart recovery no longer depends
 * on a browser-owned `File` object.
 */
export class FileBatchSender {
  private readonly getProtocol: () => ProtocolConfig | undefined;
  private readonly activeTransfers = new Map<string, ActiveFileSend>();

  constructor({
    getProtocol,
  }: {
    getProtocol: () => ProtocolConfig | undefined;
  }) {
    this.getProtocol = getProtocol;
  }

  cancel(transferId: string): void {
    const active = this.activeTransfers.get(transferId);
    if (!active) return;
    active.cancelled = true;
    this.release(active);
  }

  pause(transferId: string, reason: FilePauseReason): void {
    const active = this.activeTransfers.get(transferId);
    if (!active || active.cancelled) return;
    active.pauseReasons.add(reason);
    active.report();
  }

  resume(transferId: string, reasons?: FilePauseReason[]): void {
    const active = this.activeTransfers.get(transferId);
    if (!active || active.cancelled) return;
    if (reasons) {
      for (const reason of reasons) active.pauseReasons.delete(reason);
    } else {
      active.pauseReasons.clear();
    }
    if (!active.pauseReasons.size) active.lastError = "";
    active.report();
    this.release(active);
  }

  private release(active: ActiveFileSend): void {
    for (const resolve of active.waiters) resolve();
    active.waiters.clear();
  }

  private requireActive(active: ActiveFileSend): void {
    if (active.cancelled) throw new FileSendCancelledError();
  }

  private async waitWhilePaused(active: ActiveFileSend): Promise<void> {
    while (active.pauseReasons.size) {
      this.requireActive(active);
      await new Promise<void>((resolve) => active.waiters.add(resolve));
    }
    this.requireActive(active);
  }

  /** Continue a fully staged transfer after a browser/backend restart. */
  async resumeStored(
    transferId: string,
    totalChunks: number,
    acknowledgedChunks: number,
    onProgress: ((progress: FileSendProgress) => void) | null = null,
  ): Promise<FileSendResult | null> {
    if (this.activeTransfers.has(transferId)) return null;
    let sent = Math.min(totalChunks, Math.max(0, acknowledgedChunks));
    let offerMessage: Message | null = null;
    let persistenceWarning = "";
    function report(progress: Partial<FileSendProgress> = {}) {
      const pausedBy: FileSendProgress["pausedBy"] = active.pauseReasons.has(
        "receiver",
      )
        ? "receiver"
        : active.pauseReasons.has("sender")
          ? "sender"
          : active.pauseReasons.has("error")
            ? "error"
            : "";
      onProgress?.({
        transferId,
        active: !pausedBy,
        sent,
        total: totalChunks,
        inFlightEnd: progress.inFlightEnd ?? sent,
        lastError: active.lastError,
        paused: Boolean(pausedBy),
        pausedBy,
        pauseReasons: (["sender", "receiver", "error"] as const).filter(
          (reason) => active.pauseReasons.has(reason),
        ),
        ...progress,
      });
    }
    const active: ActiveFileSend = {
      cancelled: false,
      lastError: "",
      pauseReasons: new Set(),
      report,
      waiters: new Set(),
    };
    this.activeTransfers.set(transferId, active);
    report();
    try {
      while (sent < totalChunks) {
        await this.waitWhilePaused(active);
        report({ inFlightEnd: Math.min(totalChunks, sent + 2) });
        let result;
        try {
          result = await api.fileDeliver(transferId);
        } catch (error) {
          this.requireActive(active);
          const errorText =
            error instanceof ClientRequestError
              ? `${error.message} ${error.diagnosticDetail}`
              : error instanceof Error
                ? error.message
                : String(error);
          const receiverPaused = errorText
            .toLowerCase()
            .includes("paused by the receiver");
          active.lastError = receiverPaused ? "" : errorText;
          active.pauseReasons.add(receiverPaused ? "receiver" : "error");
          report({ active: false, inFlightEnd: sent });
          continue;
        }
        this.requireActive(active);
        const receiver = result?.transfer;
        if (
          !receiver ||
          receiver.transferId !== transferId ||
          receiver.totalChunks !== totalChunks ||
          !Number.isInteger(receiver.receivedChunks) ||
          receiver.receivedChunks <= sent
        ) {
          throw new Error("peer did not return advancing file progress");
        }
        if (
          receiver.receivedChunks >= totalChunks &&
          receiver.complete !== true
        ) {
          throw new Error("peer did not confirm the completed file");
        }
        if (result.message) offerMessage = result.message;
        if (result.persistenceWarning)
          persistenceWarning = result.persistenceWarning;
        sent = Math.min(totalChunks, receiver.receivedChunks);
        active.lastError = "";
        active.pauseReasons.delete("error");
        report();
      }
      report({
        active: false,
        inFlightEnd: sent,
        paused: false,
        pausedBy: "",
        pauseReasons: [],
      });
      return {
        transferId,
        totalChunks,
        offerMessage,
        ...(persistenceWarning ? { persistenceWarning } : {}),
      };
    } finally {
      this.activeTransfers.delete(transferId);
    }
  }

  /**
   * Send `file` (with an optional `caption`) and report progress via `onProgress`.
   *
   * @returns `{ transferId, totalChunks, offerMessage }` once the peer confirms completion.
   * @throws {Error} on an oversized/empty file, an under-acknowledged batch, or incomplete confirmation.
   */
  async send(
    file: File,
    clientTransferId: string,
    caption = "",
    onProgress: ((progress: FileSendProgress) => void) | null = null,
  ): Promise<FileSendResult> {
    const invalidSize = fileSizeError(file?.size);
    if (invalidSize) throw new Error(invalidSize);
    const contentSha256 = await sha256Hex(file);
    const started = await api.fileTransfer({
      clientTransferId,
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      contentSha256,
      size: file.size,
      caption,
    });
    const protocol: Partial<FileProtocolConfig> =
      started.protocol ?? this.getProtocol()?.file ?? {};
    const chunkBytes = positiveNumber(
      protocol.chunkBytes,
      FALLBACK_CHUNK_BYTES,
    );
    // Small batches keep progress responsive without requiring one HTTP request per chunk.
    const batchChunks = Math.min(4, positiveNumber(protocol.batchChunks, 1));
    const transferId = started.transferId;
    const totalChunks = Math.ceil(file.size / chunkBytes);
    const durablePrefix = Number(started.stagedChunks ?? 0);
    if (
      !Number.isInteger(durablePrefix) ||
      durablePrefix < 0 ||
      durablePrefix > totalChunks
    ) {
      throw new Error("backend returned invalid durable file staging progress");
    }
    let sent = 0;
    let stagedIndex = durablePrefix;
    let receiverComplete = false;
    let offerMessage: Message | null = null;
    let persistenceWarning = "";
    function report(progress: Partial<FileSendProgress> = {}) {
      const inFlightEnd = progress.inFlightEnd ?? sent;
      // A receiver pause can race the rejection of an already in-flight batch.
      // Prefer the peer's explicit state over the resulting generic error so
      // both devices render the same pause reason.
      const pausedBy: FileSendProgress["pausedBy"] = active.pauseReasons.has(
        "receiver",
      )
        ? "receiver"
        : active.pauseReasons.has("sender")
          ? "sender"
          : active.pauseReasons.has("error")
            ? "error"
            : "";
      const update: FileSendProgress = {
        transferId,
        phase: stagedIndex < totalChunks ? "staging" : "delivering",
        stagedChunks: stagedIndex,
        active: !pausedBy,
        sent,
        total: totalChunks,
        inFlightEnd,
        lastError: active?.lastError ?? "",
        paused: Boolean(pausedBy),
        pausedBy,
        pauseReasons: (["sender", "receiver", "error"] as const).filter(
          (reason) => active.pauseReasons.has(reason),
        ),
        ...progress,
      };
      onProgress?.(update);
    }
    const active: ActiveFileSend = {
      cancelled: false,
      lastError: "",
      pauseReasons: new Set(),
      report,
      waiters: new Set(),
    };
    this.activeTransfers.set(transferId, active);
    report();

    try {
      // An exact commitment/metadata match can reconnect a reselected source
      // to an interrupted encrypted spool. Never upload its durable prefix a
      // second time.
      while (stagedIndex < totalChunks) {
        await this.waitWhilePaused(active);
        const chunks = [];
        const batchEnd = Math.min(stagedIndex + batchChunks, totalChunks);
        for (
          let chunkIndex = stagedIndex;
          chunkIndex < batchEnd;
          chunkIndex += 1
        ) {
          const start = chunkIndex * chunkBytes;
          const bytes = new Uint8Array(
            await file.slice(start, start + chunkBytes).arrayBuffer(),
          );
          chunks.push({
            transferId,
            fileName: file.name,
            mimeType: file.type || "application/octet-stream",
            caption,
            contentSha256,
            totalChunks,
            index: chunkIndex,
            dataBase64: bytesToBase64Url(bytes),
          });
        }
        // Publish local staging progress without claiming peer acknowledgement.
        report({ inFlightEnd: batchEnd });
        await new Promise((resolve) => window.setTimeout(resolve, 0));
        this.requireActive(active);
        let stagedResult;
        try {
          stagedResult = await api.fileBatch(chunks);
        } catch (error) {
          this.requireActive(active);
          const errorText =
            error instanceof ClientRequestError
              ? `${error.message} ${error.diagnosticDetail}`
              : error instanceof Error
                ? error.message
                : String(error);
          active.lastError = errorText;
          active.pauseReasons.add("error");
          report({ active: false, inFlightEnd: sent });
          continue;
        }
        this.requireActive(active);
        const staged = stagedResult?.transfer;
        if (
          !staged ||
          staged.transferId !== transferId ||
          staged.totalChunks !== totalChunks ||
          !Number.isInteger(staged.stagedChunks) ||
          (staged.stagedChunks || 0) < batchEnd
        ) {
          throw new Error("backend did not confirm durable file staging");
        }
        stagedIndex = batchEnd;
        report();
      }

      while (sent < totalChunks) {
        await this.waitWhilePaused(active);
        report({ inFlightEnd: Math.min(totalChunks, sent + batchChunks) });
        let result;
        try {
          result = await api.fileDeliver(transferId);
        } catch (error) {
          this.requireActive(active);
          const errorText =
            error instanceof ClientRequestError
              ? `${error.message} ${error.diagnosticDetail}`
              : error instanceof Error
                ? error.message
                : String(error);
          const receiverPaused = errorText
            .toLowerCase()
            .includes("paused by the receiver");
          active.lastError = receiverPaused ? "" : errorText;
          active.pauseReasons.add(receiverPaused ? "receiver" : "error");
          report({ active: false, inFlightEnd: sent });
          continue;
        }
        this.requireActive(active);
        if (result?.message) offerMessage = result.message;
        if (result?.persistenceWarning)
          persistenceWarning = result.persistenceWarning;
        const receiver = result?.transfer;
        if (
          !receiver ||
          receiver.transferId !== transferId ||
          receiver.totalChunks !== totalChunks ||
          !Number.isInteger(receiver.receivedChunks) ||
          receiver.receivedChunks <= sent
        ) {
          throw new Error("peer did not return advancing file progress");
        }
        sent = Math.min(totalChunks, receiver.receivedChunks);
        receiverComplete = Boolean(receiver.complete);
        active.lastError = "";
        active.pauseReasons.delete("error");
        report();
      }
    } catch (error) {
      const reportedError = active.cancelled
        ? new FileSendCancelledError()
        : error;
      report({
        active: false,
        lastError:
          reportedError instanceof Error
            ? reportedError.message
            : String(reportedError),
      });
      throw reportedError;
    } finally {
      this.activeTransfers.delete(transferId);
    }

    if (sent !== totalChunks || !receiverComplete) {
      throw new Error(
        `peer did not confirm the completed file (${sent} of ${totalChunks} chunks)`,
      );
    }
    report({
      active: false,
      inFlightEnd: sent,
      paused: false,
      pausedBy: "",
      pauseReasons: [],
    });
    return {
      transferId,
      totalChunks,
      offerMessage,
      ...(persistenceWarning ? { persistenceWarning } : {}),
    };
  }
}
