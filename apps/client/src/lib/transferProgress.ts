import type { Transfer } from "./types";

/**
 * Derive authoritative, monotonic transfer progress from a {@link Transfer}.
 *
 * Returns `{ acknowledgedChunks, totalChunks, percent }` where the chunk counts
 * are clamped to `totalChunks` (minimum 1) and `percent` is forced to `100`
 * when `transfer.complete` is true. Used by `MessageBubble.svelte` to render a
 * progress bar that cannot move backwards. Returns all-zero progress (with
 * `totalChunks: 1`) for a null transfer.
 *
 * Defined in: `apps/client/src/lib/transferProgress.ts`.
 */
export function authoritativeTransferProgress(transfer: Transfer | null) {
  if (!transfer) {
    return { acknowledgedChunks: 0, totalChunks: 1, percent: 0 };
  }
  const totalChunks = Math.max(
    1,
    Math.floor(Number(transfer.totalChunks) || 1),
  );
  const acknowledgedChunks = transfer.complete
    ? totalChunks
    : Math.min(
        totalChunks,
        Math.max(0, Math.floor(Number(transfer.receivedChunks) || 0)),
      );
  return {
    acknowledgedChunks,
    totalChunks,
    percent: Math.min(
      100,
      Math.round((acknowledgedChunks / totalChunks) * 100),
    ),
  };
}
