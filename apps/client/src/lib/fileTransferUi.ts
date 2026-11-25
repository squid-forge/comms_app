import type { FilePauseReason, FileSendProgress, Transfer } from "./types.js";
import { updateTransferEta } from "./transferEta.ts";

export function createOutgoingTransfer(
  file: File,
  caption: string,
  preview: { previewUrl?: string; previewBytes?: number },
): Transfer {
  const clientTransferId = `client-file-${crypto.randomUUID()}`;
  return {
    transferId: `pending-${clientTransferId}`,
    clientTransferId,
    fileName: file.name,
    totalChunks: 1,
    receivedChunks: 0,
    complete: false,
    outgoing: true,
    ...preview,
    mimeType: file.type,
    caption,
    status: "Preparing…",
    totalBytes: file.size,
    inFlightEnd: 0,
  };
}

export function applyFileSendProgress(
  transfer: Transfer,
  progress: FileSendProgress,
): void {
  if (transfer.removed) return;
  const wasComplete = transfer.complete;
  transfer.awaitingConsent = progress.phase === "awaitingConsent";
  transfer.transferId = progress.transferId || transfer.transferId;
  transfer.totalChunks = progress.total || transfer.totalChunks;
  transfer.receivedChunks = Math.min(
    transfer.totalChunks,
    Math.max(0, transfer.receivedChunks || 0, progress.sent || 0),
  );
  if (progress.stagedChunks !== undefined) {
    transfer.stagedChunks = Math.min(
      transfer.totalChunks,
      Math.max(transfer.stagedChunks || 0, progress.stagedChunks),
    );
  }
  transfer.inFlightEnd = Math.min(
    transfer.totalChunks,
    Math.max(transfer.receivedChunks, progress.inFlightEnd || 0),
  );
  transfer.paused = progress.paused;
  transfer.pauseReasons = [
    ...(progress.pauseReasons ??
      (progress.pausedBy ? [progress.pausedBy] : [])),
  ];
  if (progress.pausedBy) transfer.pausedBy = progress.pausedBy;
  else delete transfer.pausedBy;
  transfer.complete =
    wasComplete ||
    (!progress.active &&
      !progress.paused &&
      !progress.lastError &&
      transfer.receivedChunks >= transfer.totalChunks);
  if (transfer.complete) {
    transfer.receivedChunks = transfer.totalChunks;
    transfer.inFlightEnd = transfer.totalChunks;
    transfer.paused = false;
    transfer.pauseReasons = [];
    delete transfer.pausedBy;
    transfer.status = transfer.status?.startsWith("Delivered")
      ? transfer.status
      : "Delivered";
    updateTransferEta(transfer, transfer.receivedChunks);
    return;
  }
  updateTransferEta(transfer, transfer.receivedChunks);
  transfer.status = progress.paused
    ? progress.pausedBy === "receiver"
      ? "Paused by receiver"
      : progress.pausedBy === "error"
        ? "Connection interrupted · Resume to retry"
        : "Paused by sender"
    : progress.phase === "awaitingConsent"
      ? "Waiting for recipient approval"
      : progress.phase === "staging"
        ? "Preparing file…"
        : transfer.inFlightEnd > transfer.receivedChunks
          ? `Sending ${transfer.receivedChunks + 1}–${transfer.inFlightEnd} of ${transfer.totalChunks}…`
          : "Sending…";
}

export function transferPauseReasons(transfer: Transfer): Set<FilePauseReason> {
  const reasons = new Set<FilePauseReason>(transfer.pauseReasons ?? []);
  if (!reasons.size && transfer.pausedBy) reasons.add(transfer.pausedBy);
  return reasons;
}

export function applyTransferPauseReasons(
  transfer: Transfer,
  reasons: Set<FilePauseReason>,
): void {
  const localReason: FilePauseReason = transfer.outgoing
    ? "sender"
    : "receiver";
  const remoteReason: FilePauseReason = transfer.outgoing
    ? "receiver"
    : "sender";
  transfer.pauseReasons = [...reasons];
  transfer.paused = reasons.size > 0;
  if (!reasons.size) {
    delete transfer.pausedBy;
    transfer.status = transfer.outgoing ? "Sending…" : "Receiving…";
  } else if (reasons.has(localReason) && reasons.has(remoteReason)) {
    transfer.pausedBy = localReason;
    transfer.status = "Paused by you and your contact";
  } else if (reasons.has(localReason)) {
    transfer.pausedBy = localReason;
    transfer.status = "Paused by you";
  } else if (reasons.has(remoteReason)) {
    transfer.pausedBy = remoteReason;
    transfer.status = "Paused by your contact";
  } else {
    transfer.pausedBy = "error";
    transfer.status = "Connection interrupted · Resume to retry";
  }
}
