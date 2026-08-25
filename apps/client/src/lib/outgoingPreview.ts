export const MAX_OUTGOING_PREVIEW_BYTES = 16 * 1024 * 1024;

const PREVIEWABLE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "video/mp4",
  "video/webm",
  "video/ogg",
  "audio/mpeg",
  "audio/mp4",
  "audio/ogg",
  "audio/wav",
  "audio/webm",
  "audio/flac",
]);

export interface OutgoingPreview {
  previewUrl: string;
  previewBytes: number;
}

export type PreviewMediaKind = "image" | "video" | "audio" | "";

export function createOutgoingPreview(
  file: File,
  createObjectUrl: (file: File) => string = (value) =>
    URL.createObjectURL(value),
): OutgoingPreview {
  if (
    file.size > MAX_OUTGOING_PREVIEW_BYTES ||
    !isPreviewableMimeType(file.type)
  ) {
    return { previewUrl: "", previewBytes: 0 };
  }
  return {
    previewUrl: createObjectUrl(file),
    previewBytes: file.size,
  };
}

export function isPreviewableMimeType(mimeType: string): boolean {
  return Boolean(previewMediaKind(mimeType));
}

/** Normalize a browser MIME value and classify only formats this UI previews. */
export function previewMediaKind(mimeType: string): PreviewMediaKind {
  const essence = mimeType.split(";", 1)[0]?.trim().toLowerCase() || "";
  if (!PREVIEWABLE_MIME_TYPES.has(essence)) return "";
  if (essence.startsWith("image/")) return "image";
  if (essence.startsWith("video/")) return "video";
  if (essence.startsWith("audio/")) return "audio";
  return "";
}
