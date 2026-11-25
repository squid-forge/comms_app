import { api, ClientRequestError } from "../lib/api.js";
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
const CONSENT_POLL_MS = 2_000;
const CONSENT_WAIT_MS = 15 * 60_000;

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
 * Announces file metadata and waits for consent before staging binary slices.
 * Rust verifies the complete commitment before delivery. Peer acknowledgements
 * own delivery progress.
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

  private async waitForConsent(transferId: string, active: ActiveFileSend) {
    const deadline = performance.now() + CONSENT_WAIT_MS;
    while (performance.now() < deadline) {
      await this.waitWhilePaused(active);
      const { status } = await api.fileOutboundConsent(transferId);
      this.requireActive(active);
      if (status === "accepted") return;
      if (status === "declined")
        throw new Error("The recipient declined the file.");
      if (status !== "pending")
        throw new Error("The recipient's file decision was invalid.");
      active.report({ phase: "awaitingConsent" });
      await new Promise((resolve) =>
        window.setTimeout(resolve, CONSENT_POLL_MS),
      );
    }
    throw new Error("The file offer timed out while waiting for approval.");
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
    report({ phase: "awaitingConsent" });
    try {
      if (sent < totalChunks) await this.waitForConsent(transferId, active);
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
          throw new Error("The contact did not confirm file progress.");
        }
        if (
          receiver.receivedChunks >= totalChunks &&
          receiver.complete !== true
        ) {
          throw new Error("The contact did not confirm the completed file.");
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
    const batchChunks = Math.min(2, positiveNumber(protocol.batchChunks, 1));
    const transferId = started.transferId;
    const totalChunks = Math.ceil(file.size / chunkBytes);
    const durablePrefix = Number(started.stagedChunks ?? 0);
    if (
      !Number.isInteger(durablePrefix) ||
      durablePrefix < 0 ||
      durablePrefix > totalChunks
    ) {
      throw new Error(
        "The app returned invalid file progress. The transfer was stopped.",
      );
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
    report({ phase: "awaitingConsent" });

    try {
      if (stagedIndex === totalChunks)
        await this.waitForConsent(transferId, active);
      // An exact commitment/metadata match can reconnect a reselected source
      // to an interrupted encrypted spool. Never upload its durable prefix a
      // second time.
      while (stagedIndex < totalChunks) {
        await this.waitForConsent(transferId, active);
        const batchEnd = Math.min(stagedIndex + batchChunks, totalChunks);
        const bytes = file.slice(
          stagedIndex * chunkBytes,
          batchEnd * chunkBytes,
        );
        // Publish local staging progress without claiming peer acknowledgement.
        report({ inFlightEnd: batchEnd });
        await new Promise((resolve) => window.setTimeout(resolve, 0));
        this.requireActive(active);
        let stagedResult;
        try {
          stagedResult = await api.fileUpload(transferId, stagedIndex, bytes);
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
          throw new Error(
            "The app did not confirm the prepared file. Try again.",
          );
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
          throw new Error("The contact did not confirm file progress.");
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
        `The contact did not confirm the completed file. (${sent} of ${totalChunks} chunks)`,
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
