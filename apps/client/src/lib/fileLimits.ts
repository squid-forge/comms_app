/**
 * Upper bound mirrored from the backend `MAX_FILE_TRANSFER_BYTES`
 * (crates/backend/src/applets/file_transfer.rs). The server enforces this
 * authoritatively; this check fails fast so the user does not stage a file the
 * peer will reject.
 */
export const MAX_FILE_TRANSFER_BYTES = 64 * 1024 * 1024 * 1024;
/** Mirrored from backend `MAX_FILE_CHUNKS`; the backend remains authoritative. */
export const MAX_FILE_TRANSFER_CHUNKS = 131_072;
/** Matches the backend's MAX_FILE_PREVIEW_BYTES. */
export const MAX_RECEIVED_PREVIEW_BYTES = 16 * 1024 * 1024;
export const MAX_BUFFERED_BROWSER_EXPORT_BYTES = 64 * 1024 * 1024;

export function fileSizeError(size: number): string {
  if (!Number.isFinite(size) || size <= 0)
    return "This file is empty. Choose a file with content.";
  if (size > MAX_FILE_TRANSFER_BYTES)
    return "This file exceeds the 64 GiB transfer limit.";
  return "";
}
