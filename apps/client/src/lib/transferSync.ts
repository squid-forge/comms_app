import type { Message, Transfer } from "./types";
import {
  applyTransferPauseReasons,
  transferPauseReasons,
} from "./fileTransferUi.ts";
import { isPreviewableMimeType } from "./outgoingPreview.ts";
import { updateTransferEta } from "./transferEta.ts";
import { MAX_FILE_TRANSFER_CHUNKS } from "./fileLimits.ts";
import { enforceLocalPreviewBudget } from "./previewCache.ts";

export interface FileTransferPresentation {
  byMessageId: Map<string, Transfer>;
  unlinked: Transfer[];
}

function transferKey(transfer: Transfer): string {
  return `${transfer.outgoing ? "sent" : "received"}:${transfer.transferId}`;
}

function messageTransferKey(message: Message): string {
  return `${message.direction}:${message.payload.transferId || ""}`;
}

function pendingTransferForMessage(
  message: Message,
  transfers: Transfer[],
): Transfer | null {
  if (message.direction !== "sent") return null;
  const fileName = message.payload.fileName;
  const size = Number(message.payload.size || 0);
  if (typeof fileName !== "string" || !fileName || size <= 0) return null;
  const mimeType = message.payload.mimeType || "application/octet-stream";
  const caption =
    typeof message.payload.caption === "string" ? message.payload.caption : "";
  const candidates = transfers.filter(
    (transfer) =>
      transfer.outgoing &&
      transfer.transferId.startsWith("pending-") &&
      transfer.fileName === fileName &&
      transfer.totalBytes === size &&
      (transfer.mimeType || "application/octet-stream") === mimeType &&
      (transfer.caption || "") === caption,
  );
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

function coalesceTransfers(items: Transfer[]): Transfer[] {
  const unique: Transfer[] = [];
  const byKey = new Map<string, Transfer>();
  for (const transfer of items) {
    const key = transferKey(transfer);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, transfer);
      unique.push(transfer);
      continue;
    }
    existing.totalChunks = Math.max(existing.totalChunks, transfer.totalChunks);
    existing.receivedChunks = Math.min(
      existing.totalChunks,
      Math.max(existing.receivedChunks, transfer.receivedChunks),
    );
    existing.stagedChunks = Math.max(
      existing.stagedChunks || 0,
      transfer.stagedChunks || 0,
    );
    existing.complete ||= transfer.complete;
    if (!existing.previewUrl && transfer.previewUrl)
      existing.previewUrl = transfer.previewUrl;
    if (
      existing.previewBytes === undefined &&
      transfer.previewBytes !== undefined
    )
      existing.previewBytes = transfer.previewBytes;
    if (!existing.contentSha256 && transfer.contentSha256)
      existing.contentSha256 = transfer.contentSha256;
    if (existing.totalBytes === undefined && transfer.totalBytes !== undefined)
      existing.totalBytes = transfer.totalBytes;
  }
  return unique;
}

/** Apply durable sender acknowledgements without allowing stale history to regress live progress. */
function synchronizeOutgoingOffer(
  transfer: Transfer,
  message: Message,
): Transfer {
  if (
    !transfer.outgoing ||
    message.direction !== "sent" ||
    message.payload.complete !== true
  )
    return transfer;
  const offeredTotalValue = Number(message.payload.totalChunks);
  const offeredTotal =
    Number.isInteger(offeredTotalValue) && offeredTotalValue > 0
      ? Math.min(MAX_FILE_TRANSFER_CHUNKS, offeredTotalValue)
      : transfer.totalChunks;
  const totalChunks = Math.max(transfer.totalChunks, offeredTotal);
  const offerComplete = message.payload.complete === true;
  const offeredReceivedValue = Number(message.payload.receivedChunks);
  const offeredReceived =
    Number.isInteger(offeredReceivedValue) && offeredReceivedValue > 0
      ? Math.min(totalChunks, offeredReceivedValue)
      : 0;
  const complete = transfer.complete || offerComplete;
  const receivedChunks = complete
    ? totalChunks
    : Math.max(transfer.receivedChunks, offeredReceived);
  const status =
    complete && !transfer.status?.startsWith("Delivered")
      ? "Delivered"
      : transfer.status;
  if (
    totalChunks === transfer.totalChunks &&
    receivedChunks === transfer.receivedChunks &&
    complete === transfer.complete &&
    status === transfer.status
  )
    return transfer;
  return {
    ...transfer,
    totalChunks,
    receivedChunks,
    complete,
    ...(status === undefined ? {} : { status }),
  };
}

export function capTransfers(
  items: Transfer[],
  maximum = 200,
  retainedPreviewUrls: ReadonlySet<string> = new Set(),
): Transfer[] {
  const unique = coalesceTransfers(items);
  let kept = unique;
  if (unique.length > maximum) {
    const active = unique
      .filter((transfer) => !transfer.complete)
      .slice(-maximum);
    const completed = unique.filter((transfer) => transfer.complete);
    const remaining = Math.max(0, maximum - active.length);
    kept = [...(remaining ? completed.slice(-remaining) : []), ...active];
  }
  const keptUrls = new Set(
    kept.map((transfer) => transfer.previewUrl).filter(Boolean),
  );
  for (const transfer of items) {
    if (
      transfer.previewUrl?.startsWith("blob:") &&
      !keptUrls.has(transfer.previewUrl) &&
      !retainedPreviewUrls.has(transfer.previewUrl)
    ) {
      URL.revokeObjectURL(transfer.previewUrl);
    }
  }
  return enforceLocalPreviewBudget(
    kept,
    (url) => URL.revokeObjectURL(url),
    retainedPreviewUrls,
  );
}

/** Resolve a rendered file-offer copy back to its mutable transfer state. */
export function canonicalTransferForAction(
  transfers: Transfer[],
  rendered: Transfer,
): Transfer {
  return (
    transfers.find(
      (transfer) =>
        transfer.transferId === rendered.transferId &&
        Boolean(transfer.outgoing) === Boolean(rendered.outgoing),
    ) ?? rendered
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
    ...(typeof message.payload?.contentSha256 === "string"
      ? { contentSha256: message.payload.contentSha256 }
      : {}),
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

export function fileTransferPresentation(
  messages: Message[],
  transfers: Transfer[],
): FileTransferPresentation {
  const uniqueTransfers = coalesceTransfers(transfers);
  const transfersByKey = new Map(
    uniqueTransfers.map((transfer) => [transferKey(transfer), transfer]),
  );
  const linkedKeys = new Set<string>();
  const byMessageId = new Map<string, Transfer>();
  for (const message of messages) {
    if (message.payload.kind !== "file_offer") continue;
    const key = messageTransferKey(message);
    const live = transfersByKey.get(key);
    // The backend can publish a durable offer just before the allocation
    // response gives the optimistic preview its final transfer ID. During
    // that narrow window both objects represent one send. Prefer the unique
    // local preview and mark both identities linked so the timeline never
    // flashes (or gets stuck with) two attachment bubbles.
    const pending = pendingTransferForMessage(message, uniqueTransfers);
    if (live) linkedKeys.add(key);
    if (pending) linkedKeys.add(transferKey(pending));
    const transfer = synchronizeOutgoingOffer(
      pending ?? live ?? transferFromPersistedOffer(message),
      message,
    );
    const caption = message.payload.caption;
    byMessageId.set(
      message.messageId,
      typeof caption !== "string" || caption === transfer.caption
        ? transfer
        : { ...transfer, caption },
    );
  }
  return {
    byMessageId,
    unlinked: uniqueTransfers.filter(
      (transfer) => !linkedKeys.has(transferKey(transfer)),
    ),
  };
}
