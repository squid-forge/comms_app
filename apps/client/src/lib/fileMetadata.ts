import { fileSizeError } from "./fileLimits.ts";

const MAX_FILE_NAME_CHARS = 255;
const MAX_MIME_TYPE_CHARS = 120;
const MAX_IMAGE_CONTAINER_ENTRIES = 16_384;
// Rewriting holds the source and cleaned file concurrently. Keep the bound
// conservative for memory-constrained Android WebViews; larger images remain
// streamable but are explicitly reported as not scrubbed.
const MAX_IN_MEMORY_METADATA_REWRITE_BYTES = 8 * 1024 * 1024;

const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const SAFE_PNG_ANCILLARY_CHUNKS = new Set([
  "cHRM",
  "gAMA",
  "sBIT",
  "sRGB",
  "bKGD",
  "tRNS",
  "acTL",
  "fcTL",
  "fdAT",
]);
const SAFE_WEBP_CHUNKS = new Set([
  "VP8 ",
  "VP8L",
  "VP8X",
  "ALPH",
  "ANIM",
  "ANMF",
]);
const PNG_CRITICAL_CHUNKS = new Set(["IHDR", "PLTE", "IDAT", "IEND"]);
const CONTENT_ONLY_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/yaml",
]);
const LOCALLY_GENERATED_FILE = Symbol.for(
  "secure-comms.locally-generated-file",
);

export type MetadataCoverage =
  "scrubbed" | "transport-only" | "unsupported" | "preserved";

interface MetadataRemovalReport {
  cleaner: string;
  removedItems: number;
  removedTypes: string[];
  normalizedTransportFields: string[];
}

export interface PreparedFile {
  file: File;
  coverage: MetadataCoverage;
  removedBytes: number;
  metadata: MetadataRemovalReport;
  warning: string;
}

interface CleanedBytes {
  bytes: Uint8Array;
  removedBytes: number;
  removedItems: number;
  removedTypes: string[];
  cleaner: string;
}

export interface FileMetadataOptions {
  removeEmbeddedMetadata?: boolean;
}

/**
 * Normalize transport-visible metadata and strip privacy metadata from image
 * containers that can be rewritten without decoding or changing media content.
 */
export async function prepareFileForSend(
  file: File,
  options: FileMetadataOptions = {},
): Promise<PreparedFile> {
  const sizeError = fileSizeError(file?.size);
  if (sizeError) throw new Error(sizeError);
  const name = cleanFileName(file.name);
  const normalizedMimeType = cleanMimeType(file.type);
  const prefix = new Uint8Array(
    await file.slice(0, Math.min(file.size, 16)).arrayBuffer(),
  );
  const detectedMimeType = sniffCleanableImage(prefix);
  validateDeclaredType(normalizedMimeType, detectedMimeType);
  const outboundMimeType = detectedMimeType || normalizedMimeType;
  const normalizedTransportFields = transportFieldsNormalized(
    file,
    name,
    outboundMimeType,
  );

  if (options.removeEmbeddedMetadata === false) {
    return {
      file: normalizeTransportFile(file, name, outboundMimeType),
      coverage: "preserved",
      removedBytes: 0,
      metadata: {
        cleaner: "Metadata removal disabled",
        removedItems: 0,
        removedTypes: [],
        normalizedTransportFields,
      },
      warning: "",
    };
  }

  if (detectedMimeType && file.size <= MAX_IN_MEMORY_METADATA_REWRITE_BYTES) {
    const source = new Uint8Array(await file.arrayBuffer());
    const cleaned = cleanEmbeddedImageMetadata(source, detectedMimeType);
    return {
      file: new File([ownedArrayBuffer(cleaned.bytes)], name, {
        type: detectedMimeType,
        lastModified: 0,
      }),
      coverage: "scrubbed",
      removedBytes: cleaned.removedBytes,
      metadata: {
        cleaner: cleaned.cleaner,
        removedItems: cleaned.removedItems,
        removedTypes: cleaned.removedTypes,
        normalizedTransportFields,
      },
      warning: "",
    };
  }

  const generatedVoice = isGeneratedVoiceFile(file, normalizedMimeType);
  const contentOnly =
    normalizedMimeType.startsWith("text/") ||
    CONTENT_ONLY_MIME_TYPES.has(mimeEssence(normalizedMimeType));
  const coverage =
    generatedVoice || contentOnly ? "transport-only" : "unsupported";
  return {
    file: normalizeTransportFile(file, name, outboundMimeType),
    coverage,
    removedBytes: 0,
    metadata: {
      cleaner:
        coverage === "transport-only"
          ? "File details normalizer"
          : "Embedded metadata removal unavailable",
      removedItems: 0,
      removedTypes: [],
      normalizedTransportFields,
    },
    warning:
      coverage === "unsupported"
        ? unsupportedMetadataWarning(name, outboundMimeType)
        : "",
  };
}

export function cleanFileName(value: string): string {
  const candidate = value.split(/[\\/]/u).at(-1)?.normalize("NFC") || "";
  const basename =
    removeUnsafeFileNameCharacters(candidate)
      .replaceAll(/\s+/gu, " ")
      .trim()
      .replace(/[. ]+$/u, "") || "shared-file";
  const safe = basename === "." || basename === ".." ? "shared-file" : basename;
  const characters = [...safe];
  if (characters.length <= MAX_FILE_NAME_CHARS) return safe;

  const dot = safe.lastIndexOf(".");
  const extension =
    dot > 0 && [...safe.slice(dot)].length <= 20 ? safe.slice(dot) : "";
  const available = MAX_FILE_NAME_CHARS - [...extension].length;
  return `${characters.slice(0, available).join("")}${extension}`;
}

export function cleanMimeType(value: string): string {
  const normalized = value.trim().toLowerCase();
  if (
    !normalized ||
    normalized.length > MAX_MIME_TYPE_CHARS ||
    !/^[\x20-\x7e]+$/u.test(normalized)
  )
    return "application/octet-stream";
  const essence = mimeEssence(normalized);
  if (!/^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/u.test(essence))
    return "application/octet-stream";
  return essence;
}

export function cleanEmbeddedImageMetadata(
  bytes: Uint8Array,
  mimeType: string,
): CleanedBytes {
  switch (mimeEssence(mimeType)) {
    case "image/jpeg":
      return stripJpegMetadata(bytes);
    case "image/png":
      return stripPngMetadata(bytes);
    case "image/webp":
      return stripWebpMetadata(bytes);
    default:
      throw new Error(
        "Metadata cannot be safely removed from this image format.",
      );
  }
}

export function sentMetadataStatus(coverage: MetadataCoverage): string {
  if (coverage === "scrubbed") return "Delivered · metadata removed";
  if (coverage === "transport-only")
    return "Delivered · file details normalized";
  if (coverage === "preserved") return "Delivered · metadata removal off";
  return "Delivered · some metadata may remain";
}

export function metadataReportSummary(prepared: PreparedFile): string {
  const { metadata, removedBytes } = prepared;
  const embedded =
    metadata.removedItems > 0
      ? `Removed metadata: ${metadata.removedTypes.join(", ") || "Embedded metadata"}.\nRemoved: ${metadata.removedItems} ${metadata.removedItems === 1 ? "item" : "items"} (${formatBytes(removedBytes)}).`
      : prepared.coverage === "scrubbed"
        ? "Removed metadata: None. No removable embedded metadata found."
        : prepared.coverage === "transport-only"
          ? "Removed metadata: None. Embedded cleaning is not required for this file type."
          : prepared.coverage === "preserved"
            ? "Removed metadata: None. Metadata removal is disabled; embedded bytes were left unchanged by preference."
            : "Removed metadata: None. Embedded metadata could not be removed and may remain.";
  const transport = metadata.normalizedTransportFields.length
    ? `File details normalized: ${metadata.normalizedTransportFields.join(", ")}.`
    : "File details already normalized.";
  return `${embedded}\n${transport}\nTool: ${metadata.cleaner}.`;
}

function validateDeclaredType(
  declaredMimeType: string,
  detectedMimeType: string,
) {
  const declared = canonicalImageMime(mimeEssence(declaredMimeType));
  if (declared && declared !== detectedMimeType) {
    throw new Error(
      "The file contents do not match its image type. The file was not sent.",
    );
  }
  if (
    detectedMimeType &&
    declaredMimeType !== "application/octet-stream" &&
    declared !== detectedMimeType
  ) {
    throw new Error(
      "The file contents do not match its file type. The file was not sent.",
    );
  }
}

function canonicalImageMime(value: string): string {
  if (value === "image/jpg" || value === "image/pjpeg") return "image/jpeg";
  return ["image/jpeg", "image/png", "image/webp"].includes(value) ? value : "";
}

function sniffCleanableImage(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8)
    return "image/jpeg";
  if (
    bytes.length >= PNG_SIGNATURE.length &&
    PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  )
    return "image/png";
  if (
    bytes.length >= 12 &&
    ascii(bytes, 0, 4) === "RIFF" &&
    ascii(bytes, 8, 4) === "WEBP"
  )
    return "image/webp";
  return "";
}

function isGeneratedVoiceFile(file: File, mimeType: string): boolean {
  return (
    Reflect.get(file, LOCALLY_GENERATED_FILE) === true &&
    mimeEssence(mimeType).startsWith("audio/")
  );
}

function unsupportedMetadataWarning(
  fileName: string,
  mimeType: string,
): string {
  const label = commonFormatLabel(fileName, mimeType);
  return `${label} can contain embedded metadata that Secure Comms cannot safely remove. File names, types, and modification times were normalized, but embedded metadata is unchanged. Clean a copy with MAT2 or another trusted local tool before attaching it, or send this copy unchanged?`;
}

function commonFormatLabel(fileName: string, mimeType: string): string {
  const lowerName = fileName.toLowerCase();
  if (mimeType === "application/pdf" || lowerName.endsWith(".pdf"))
    return "PDF files";
  if (/\.(docx?|odt)$/u.test(lowerName)) return "Word-processing documents";
  if (/\.(xlsx?|ods|csv)$/u.test(lowerName)) return "Spreadsheets";
  if (/\.(pptx?|odp)$/u.test(lowerName)) return "Presentation files";
  if (/\.(zip|7z|rar|tar|gz|bz2|xz)$/u.test(lowerName)) return "Archives";
  if (mimeType.startsWith("image/")) return "This image format";
  if (mimeType.startsWith("audio/")) return "This audio format";
  if (mimeType.startsWith("video/")) return "This video format";
  return "This file format";
}

function normalizeTransportFile(
  file: File,
  name: string,
  mimeType: string,
): File {
  return new File([file], name, { type: mimeType, lastModified: 0 });
}

function transportFieldsNormalized(
  file: File,
  name: string,
  mimeType: string,
): string[] {
  const fields: string[] = [];
  if (name !== file.name) fields.push("filename");
  if (mimeType !== file.type) fields.push("MIME type");
  if (file.lastModified !== 0) fields.push("local modified time");
  return fields;
}

function stripJpegMetadata(bytes: Uint8Array): CleanedBytes {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8)
    throw malformedImage("JPEG");

  const parts: Uint8Array[] = [bytes.subarray(0, 2)];
  let cursor = 2;
  let removedBytes = 0;
  let removedItems = 0;
  const removedTypes = new Set<string>();
  let sawEnd = false;
  let entries = 0;

  while (cursor < bytes.length) {
    entries += 1;
    enforceContainerEntryLimit(entries, "JPEG");
    const markerStart = cursor;
    if (bytes[cursor] !== 0xff) throw malformedImage("JPEG");
    while (cursor < bytes.length && bytes[cursor] === 0xff) cursor += 1;
    if (cursor >= bytes.length) throw malformedImage("JPEG");
    const marker = bytes[cursor]!;
    cursor += 1;

    if (marker === 0x00 || marker === 0xd8) throw malformedImage("JPEG");
    if (marker === 0xd9) {
      parts.push(bytes.subarray(markerStart, cursor));
      if (bytes.length > cursor) {
        removedBytes += bytes.length - cursor;
        removedItems += 1;
        removedTypes.add("trailing data");
      }
      sawEnd = true;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      parts.push(bytes.subarray(markerStart, cursor));
      continue;
    }
    if (cursor + 2 > bytes.length) throw malformedImage("JPEG");
    const segmentLength = readU16Be(bytes, cursor);
    if (segmentLength < 2 || cursor + segmentLength > bytes.length)
      throw malformedImage("JPEG");
    const segmentEnd = cursor + segmentLength;

    if (marker === 0xda) {
      let scanEnd = segmentEnd;
      while (scanEnd < bytes.length) {
        if (bytes[scanEnd] !== 0xff) {
          scanEnd += 1;
          continue;
        }
        let codeIndex = scanEnd + 1;
        while (codeIndex < bytes.length && bytes[codeIndex] === 0xff)
          codeIndex += 1;
        if (codeIndex >= bytes.length) throw malformedImage("JPEG");
        const code = bytes[codeIndex]!;
        if (code === 0x00 || code === 0x01 || (code >= 0xd0 && code <= 0xd7)) {
          scanEnd = codeIndex + 1;
          continue;
        }
        break;
      }
      if (scanEnd >= bytes.length) throw malformedImage("JPEG");
      parts.push(bytes.subarray(markerStart, scanEnd));
      cursor = scanEnd;
      continue;
    }

    if (isJpegMetadataMarker(bytes, marker, cursor, segmentLength)) {
      removedBytes += segmentEnd - markerStart;
      removedItems += 1;
      removedTypes.add(jpegMetadataLabel(bytes, marker, cursor, segmentLength));
    } else {
      parts.push(bytes.subarray(markerStart, segmentEnd));
    }
    cursor = segmentEnd;
  }

  if (!sawEnd) throw malformedImage("JPEG");
  return {
    bytes: concatenate(parts),
    removedBytes,
    removedItems,
    removedTypes: [...removedTypes],
    cleaner: "Built-in JPEG segment cleaner",
  };
}

function isJpegMetadataMarker(
  bytes: Uint8Array,
  marker: number,
  segmentStart: number,
  segmentLength: number,
): boolean {
  if (marker === 0xfe) return true;
  if (marker < 0xe0 || marker > 0xef) return false;
  const adobeColorTransform =
    marker === 0xee &&
    segmentLength === 14 &&
    ascii(bytes, segmentStart + 2, 5) === "Adobe";
  return !adobeColorTransform;
}

function jpegMetadataLabel(
  bytes: Uint8Array,
  marker: number,
  segmentStart: number,
  segmentLength: number,
): string {
  if (marker === 0xfe) return "comment";
  const signature = ascii(
    bytes,
    segmentStart + 2,
    Math.min(Math.max(segmentLength - 2, 0), 32),
  );
  if (marker === 0xe1 && /^Exif/iu.test(signature)) return "EXIF";
  if (marker === 0xe1 && /xmp|ns\.adobe\.com/iu.test(signature)) return "XMP";
  if (marker === 0xed) return "IPTC/Photoshop";
  if (marker === 0xe2) return "color profile";
  if (marker === 0xe0) return "APP0/JFIF metadata";
  return `APP${marker - 0xe0} metadata`;
}

function stripPngMetadata(bytes: Uint8Array): CleanedBytes {
  if (
    bytes.length < PNG_SIGNATURE.length ||
    !PNG_SIGNATURE.every((byte, index) => bytes[index] === byte)
  )
    throw malformedImage("PNG");

  const parts: Uint8Array[] = [bytes.subarray(0, PNG_SIGNATURE.length)];
  let cursor = PNG_SIGNATURE.length;
  let removedBytes = 0;
  let removedItems = 0;
  const removedTypes = new Set<string>();
  let sawHeader = false;
  let sawEnd = false;
  let entries = 0;

  while (cursor < bytes.length) {
    entries += 1;
    enforceContainerEntryLimit(entries, "PNG");
    if (cursor + 12 > bytes.length) throw malformedImage("PNG");
    const dataLength = readU32Be(bytes, cursor);
    if (dataLength > bytes.length - cursor - 12) throw malformedImage("PNG");
    const type = ascii(bytes, cursor + 4, 4);
    if (!/^[A-Za-z]{4}$/u.test(type)) throw malformedImage("PNG");
    const chunkEnd = cursor + 12 + dataLength;
    if (!sawHeader && type !== "IHDR") throw malformedImage("PNG");
    sawHeader = true;

    const ancillary = (type.charCodeAt(0) & 0x20) !== 0;
    if (!ancillary && !PNG_CRITICAL_CHUNKS.has(type))
      throw malformedImage("PNG");
    if (!ancillary || SAFE_PNG_ANCILLARY_CHUNKS.has(type)) {
      parts.push(bytes.subarray(cursor, chunkEnd));
    } else {
      removedBytes += chunkEnd - cursor;
      removedItems += 1;
      removedTypes.add(pngMetadataLabel(type));
    }
    cursor = chunkEnd;

    if (type === "IEND") {
      if (dataLength !== 0) throw malformedImage("PNG");
      if (bytes.length > cursor) {
        removedBytes += bytes.length - cursor;
        removedItems += 1;
        removedTypes.add("trailing data");
      }
      sawEnd = true;
      break;
    }
  }

  if (!sawHeader || !sawEnd) throw malformedImage("PNG");
  return {
    bytes: concatenate(parts),
    removedBytes,
    removedItems,
    removedTypes: [...removedTypes],
    cleaner: "Built-in PNG chunk cleaner",
  };
}

function pngMetadataLabel(type: string): string {
  if (type === "eXIf") return "EXIF";
  if (["tEXt", "zTXt", "iTXt"].includes(type)) return "text";
  if (type === "tIME") return "timestamp";
  if (type === "iCCP") return "color profile";
  // Unknown four-byte chunk names are attacker-controlled. Group them so a
  // crafted image cannot amplify an 8 MiB input into a huge diagnostic type
  // set while the exact removed-item and byte totals remain available.
  return "other ancillary data";
}

function stripWebpMetadata(bytes: Uint8Array): CleanedBytes {
  if (
    bytes.length < 12 ||
    ascii(bytes, 0, 4) !== "RIFF" ||
    ascii(bytes, 8, 4) !== "WEBP" ||
    readU32Le(bytes, 4) !== bytes.length - 8
  )
    throw malformedImage("WebP");

  const chunks: Uint8Array[] = [];
  let cursor = 12;
  let removedBytes = 0;
  let removedItems = 0;
  const removedTypes = new Set<string>();
  let hasImageData = false;
  let entries = 0;

  while (cursor < bytes.length) {
    entries += 1;
    enforceContainerEntryLimit(entries, "WebP");
    if (cursor + 8 > bytes.length) throw malformedImage("WebP");
    const type = ascii(bytes, cursor, 4);
    const dataLength = readU32Le(bytes, cursor + 4);
    const paddedLength = dataLength + (dataLength & 1);
    if (
      dataLength > bytes.length - cursor - 8 ||
      paddedLength > bytes.length - cursor - 8
    )
      throw malformedImage("WebP");
    const chunkEnd = cursor + 8 + paddedLength;

    if (SAFE_WEBP_CHUNKS.has(type)) {
      const chunk = bytes.slice(cursor, chunkEnd);
      if (type === "VP8X") {
        if (dataLength < 10) throw malformedImage("WebP");
        if ((chunk[8]! & 0x2c) !== 0) {
          removedItems += 1;
          removedTypes.add("container metadata flags");
        }
        chunk[8] = chunk[8]! & ~0x2c;
      }
      chunks.push(chunk);
      if (type === "VP8 " || type === "VP8L" || type === "ANMF")
        hasImageData = true;
    } else {
      removedBytes += chunkEnd - cursor;
      removedItems += 1;
      removedTypes.add(webpMetadataLabel(type));
    }
    cursor = chunkEnd;
  }

  if (!hasImageData) throw malformedImage("WebP");
  const body = concatenate(chunks);
  const output = new Uint8Array(12 + body.length);
  output.set(bytes.subarray(0, 12));
  output.set(body, 12);
  writeU32Le(output, 4, output.length - 8);
  return {
    bytes: output,
    removedBytes,
    removedItems,
    removedTypes: [...removedTypes],
    cleaner: "Built-in WebP chunk cleaner",
  };
}

function webpMetadataLabel(type: string): string {
  if (type === "EXIF") return "EXIF";
  if (type === "XMP ") return "XMP";
  if (type === "ICCP") return "color profile";
  return "other WebP metadata";
}

function mimeEssence(value: string): string {
  return value.split(";", 1)[0]?.trim().toLowerCase() || "";
}

function removeUnsafeFileNameCharacters(value: string): string {
  return [...value]
    .filter((character) => !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(character))
    .join("");
}

function malformedImage(format: string): Error {
  return new Error(
    `${format} metadata cleaning failed because the file is malformed; it was not sent.`,
  );
}

function enforceContainerEntryLimit(entries: number, format: string): void {
  if (entries <= MAX_IMAGE_CONTAINER_ENTRIES) return;
  throw new Error(
    `${format} metadata cleaning stopped because the container is too complex; it was not sent.`,
  );
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function readU16Be(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! << 8) | bytes[offset + 1]!;
}

function readU32Be(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(
    0,
    false,
  );
}

function readU32Le(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset + offset, 4).getUint32(
    0,
    true,
  );
}

function writeU32Le(bytes: Uint8Array, offset: number, value: number) {
  new DataView(bytes.buffer, bytes.byteOffset + offset, 4).setUint32(
    0,
    value,
    true,
  );
}

function concatenate(parts: Uint8Array[]): Uint8Array {
  const output = new Uint8Array(
    parts.reduce((total, part) => total + part.length, 0),
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
}

function ownedArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  return Uint8Array.from(bytes).buffer;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}
