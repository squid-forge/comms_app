import type { Transfer } from "./types";

export const MAX_LOCAL_PREVIEW_ITEMS = 12;
export const MAX_LOCAL_PREVIEW_BYTES = 64 * 1024 * 1024;

/**
 * Enforce a bounded local preview cache, revoking the oldest `blob:` URLs.
 *
 * Keeps the **newest** local object-URL previews, bounded by both item count
 * (`MAX_LOCAL_PREVIEW_ITEMS`, 12) and byte budget (`MAX_LOCAL_PREVIEW_BYTES`,
 * 64 MiB). Older previews whose `previewUrl` starts with `blob:` are revoked
 * (via `URL.revokeObjectURL` by default) and cleared on the returned `Transfer`.
 * Non-`blob:` URLs (e.g. backend `/api/files/preview/…`) are never revoked.
 *
 * Defined in: `apps/client/src/lib/previewCache.ts`.
 *
 * @param items Transfers to filter, newest-last.
 * @param revoke Optional revoker (defaults to `URL.revokeObjectURL`; injectable for tests).
 * @param retainedUrls Active viewer URLs which must remain valid until closed.
 * @returns A new array of transfers with over-budget previews cleared.
 */
export function enforceLocalPreviewBudget(
  items: Transfer[],
  revoke: (url: string) => void = (url) => URL.revokeObjectURL(url),
  retainedUrls: ReadonlySet<string> = new Set(),
): Transfer[] {
  const kept = [...items];
  let itemCount = 0;
  let byteCount = 0;

  // Reserve the budget for active viewers first. A single active preview may
  // temporarily exceed the cache budget, but it must never become a broken
  // image while the user is viewing it.
  for (const transfer of kept) {
    if (
      !transfer.previewUrl?.startsWith("blob:") ||
      !retainedUrls.has(transfer.previewUrl)
    )
      continue;
    itemCount += 1;
    byteCount += Math.max(0, transfer.previewBytes ?? transfer.totalBytes ?? 0);
  }

  // Prefer recent previews. Older messages remain usable, but their local object
  // URLs are released once this bounded cache reaches either limit.
  for (let index = kept.length - 1; index >= 0; index -= 1) {
    const transfer = kept[index];
    if (!transfer) continue;
    if (!transfer.previewUrl?.startsWith("blob:")) continue;
    if (retainedUrls.has(transfer.previewUrl)) continue;
    const bytes = Math.max(
      0,
      transfer.previewBytes ?? transfer.totalBytes ?? 0,
    );
    if (
      itemCount >= MAX_LOCAL_PREVIEW_ITEMS ||
      byteCount + bytes > MAX_LOCAL_PREVIEW_BYTES
    ) {
      revoke(transfer.previewUrl);
      // Pending send callbacks retain this object; eviction must not detach
      // their updates from the rendered transfer.
      transfer.previewUrl = "";
      transfer.previewBytes = 0;
      continue;
    }
    itemCount += 1;
    byteCount += bytes;
  }

  return kept;
}
