import type { Message, Transfer } from "./types";
import {
  applyTransferPauseReasons,
  transferPauseReasons,
} from "./fileTransferUi.ts";
import { isPreviewableMimeType } from "./outgoingPreview.ts";
import { updateTransferEta } from "./transferEta.ts";
import { MAX_FILE_TRANSFER_CHUNKS } from "./fileLimits.ts";
import { enforceLocalPreviewBudget } from "./previewCache.ts";

export function capTransfers(items: Transfer[], maximum = 200): Transfer[] {
  let kept = items;
  if (items.length > maximum) {
    const active = items
      .filter((transfer) => !transfer.complete)
      .slice(-maximum);
    const completed = items.filter((transfer) => transfer.complete);
    const remaining = Math.max(0, maximum - active.length);
    kept = [...(remaining ? completed.slice(-remaining) : []), ...active];
  }
  const keptUrls = new Set(
    kept.map((transfer) => transfer.previewUrl).filter(Boolean),
  );
  for (const transfer of items) {
    if (
      transfer.previewUrl?.startsWith("blob:") &&
      !keptUrls.has(transfer.previewUrl)
    ) {
      URL.revokeObjectURL(transfer.previewUrl);
    }
  }
  return enforceLocalPreviewBudget(kept);
}

/** Resolve a rendered file-offer copy back to its mutable transfer state. */
export function canonicalTransferForAction(
  transfers: Transfer[],
  rendered: Transfer,
): Transfer {
  return (
    transfers.find((transfer) => transfer.transferId === rendered.transferId) ??
    rendered
  );
}

export function hydrateIncomingTransfers(
  items: Transfer[],
  currentItems: Transfer[],
  observedAt = Date.now(),
): Transfer[] {
  return items.map((transfer) => {
    const current = currentItems.find(
      (item) => !item.outgoing && item.transferId === transfer.transferId,
    );
    const totalChunks = Math.max(
      1,
      Math.min(
        MAX_FILE_TRANSFER_CHUNKS,
        Number(transfer.totalChunks || current?.totalChunks || 1),
      ),
    );
    let receivedChunks = Math.min(
      totalChunks,
      Math.max(0, transfer.receivedChunks || 0, current?.receivedChunks || 0),
    );
    const complete = Boolean(
      transfer.complete ||
      transfer.path ||
      current?.complete ||
      receivedChunks >= totalChunks,
    );
    if (complete) receivedChunks = totalChunks;
    const next: Transfer = {
      ...current,
      ...transfer,
      totalChunks,
      receivedChunks,
      complete,
      removed: false,
      previewAvailable:
        complete &&
        isPreviewableMimeType(transfer.mimeType || current?.mimeType || ""),
      previewUrl:
        complete &&
        isPreviewableMimeType(transfer.mimeType || current?.mimeType || "")
          ? current?.previewUrl || ""
          : "",
      downloadUrl: complete
        ? `/api/files/download/${encodeURIComponent(transfer.transferId)}`
        : "",
    };
    const reasons = transferPauseReasons(current || next);
    for (const reason of transfer.pauseReasons || []) reasons.add(reason);
    if (typeof transfer.paused === "boolean") {
      if (transfer.paused) reasons.add("receiver");
      else reasons.delete("receiver");
    }
    applyTransferPauseReasons(next, reasons);
    if (!next.paused) {
      next.status = transfer.savedPath
        ? "Saved"
        : complete
          ? "Received"
          : receivedChunks > 0
            ? "Receiving…"
            : "Waiting for data…";
    }
    updateTransferEta(next, receivedChunks, observedAt);
    return next;
  });
}

/** Merge durable inbound and outbound resume snapshots with live UI objects. */
export function reconcileResumedTransfers(
  current: Transfer[],
  incoming: Transfer[],
  outgoing: Transfer[],
  observedAt = Date.now(),
): { items: Transfer[]; outgoingToResume: Transfer[] } {
  const restoredOutgoing = outgoing.map((transfer): Transfer => {
    const live = current.find(
      (item) => item.outgoing && item.transferId === transfer.transferId,
    );
    return Object.assign(live ?? transfer, {
      ...transfer,
      outgoing: true,
      receivedChunks: Math.min(
        transfer.totalChunks,
        Math.max(0, transfer.receivedChunks || 0),
      ),
      complete: Boolean(transfer.complete),
      status: transfer.complete
        ? "Delivered"
        : transfer.paused
          ? "Paused"
          : (transfer.stagedChunks || 0) >= transfer.totalChunks
            ? "Resuming from encrypted staging…"
            : "Source needed — select this file again",
      pauseReasons: transfer.paused ? ["sender"] : [],
      observedAt,
    } satisfies Transfer);
  });
  const incomingIds = new Set(incoming.map((transfer) => transfer.transferId));
  const outgoingIds = new Set(
    restoredOutgoing.map((transfer) => transfer.transferId),
  );
  const staleOfferCutoff = observedAt - 5 * 60_000;
  const retainedIncoming = current.filter(
    (transfer) =>
      !transfer.outgoing &&
      (!transfer.complete || transfer.removed) &&
      !incomingIds.has(transfer.transferId) &&
      (transfer.removed || (transfer.observedAt || 0) > staleOfferCutoff),
  );
  return {
    items: [
      ...current.filter(
        (transfer) =>
          transfer.outgoing && !outgoingIds.has(transfer.transferId),
      ),
      ...restoredOutgoing,
      ...retainedIncoming,
      ...incoming,
    ],
    outgoingToResume: restoredOutgoing.filter(
      (transfer) =>
        !transfer.complete &&
        !transfer.paused &&
        (transfer.stagedChunks || 0) >= transfer.totalChunks,
    ),
  };
}

export function transferFromPersistedOffer(message: Message): Transfer {
  const outgoing = message.direction === "sent";
  const totalChunks = Math.max(1, Number(message.payload?.totalChunks || 1));
  const complete = outgoing && message.payload?.complete === true;
  const caption = message.payload?.caption;
  return {
    transferId: message.payload?.transferId || message.messageId,
    fileName: message.payload?.fileName || "Shared file",
    mimeType: message.payload?.mimeType || "application/octet-stream",
    caption: typeof caption === "string" ? caption : "",
    totalChunks,
    receivedChunks: complete
      ? totalChunks
      : Math.min(
          totalChunks,
          Math.max(0, Number(message.payload?.receivedChunks || 0)),
        ),
    complete,
    outgoing,
    totalBytes: Math.max(0, Number(message.payload?.size || 0)),
    // A delivered offer is not the same as a delivered file. If the live
    // sender state is unavailable, only the final peer acknowledgement may
    // label the transfer complete.
    status: outgoing
      ? complete
        ? "Delivered"
        : "Transfer interrupted"
      : "Waiting for data…",
  };
}

export function removedTransferTombstone(transfer: Transfer): Transfer {
  const retained = { ...transfer };
  delete retained.path;
  delete retained.savedPath;
  return {
    ...retained,
    removed: true,
    complete: false,
    receivedChunks: 0,
    previewUrl: "",
    downloadUrl: "",
    status: "Removed from this device",
  };
}

export function linkFileOfferTransfers(
  messages: Message[],
  transfers: Transfer[],
): Map<string, Transfer> {
  const transfersById = new Map(
    transfers.map((transfer) => [transfer.transferId, transfer]),
  );
  return new Map(
    messages
      .filter((message) => message.payload?.kind === "file_offer")
      .map((message) => {
        const transfer =
          transfersById.get(message.payload?.transferId ?? "") ??
          transferFromPersistedOffer(message);
        const caption = message.payload.caption;
        return [
          message.messageId,
          typeof caption !== "string" ? transfer : { ...transfer, caption },
        ];
      }),
  );
}
