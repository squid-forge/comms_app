const JPEG_MARKER_PREFIX = 0xff;
const JPEG_START = 0xd8;
const JPEG_APP_11 = 0xeb;
const MAGIC = [0x50, 0x43, 0x50, 0x46] as const; // "PCPF"
const VERSION = 2;
const RESET_FLAG = 1;
const FIXED_HEADER_BYTES = 20;
const PATCH_BYTES = 20;
const METADATA_OFFSET = 6;

const MAX_PROGRESSIVE_FRAME_DIMENSION = 4096;
const MAX_PROGRESSIVE_PATCHES = 512;

export interface ProgressiveFramePatch {
  segmentId: number;
  sourceX: number;
  sourceY: number;
  sourceWidth: number;
  sourceHeight: number;
  destinationX: number;
  destinationY: number;
  destinationWidth: number;
  destinationHeight: number;
}

export interface ProgressiveFrameDescriptor {
  frameId: number;
  canvasWidth: number;
  canvasHeight: number;
  atlasWidth: number;
  atlasHeight: number;
  reset: boolean;
  patches: ProgressiveFramePatch[];
}

export interface ParsedProgressiveFrame extends ProgressiveFrameDescriptor {
  jpegBytes: Uint8Array;
}

/**
 * Add a private APP11 descriptor to a normal JPEG atlas. JPEG decoders ignore
 * the marker, while a compatible receiver uses it to place atlas regions on
 * the persistent screen canvas. Keeping the payload a valid JPEG preserves the
 * existing bounded media transport and avoids a second binary codec.
 */
export function encodeProgressiveFrameJpeg(
  jpegBytes: Uint8Array,
  descriptor: ProgressiveFrameDescriptor,
): Uint8Array {
  assertJpeg(jpegBytes);
  assertDescriptor(descriptor);
  const metadataBytes =
    FIXED_HEADER_BYTES + descriptor.patches.length * PATCH_BYTES;
  const segmentLength = metadataBytes + 2;
  if (segmentLength > 0xffff) {
    throw new Error("progressive frame descriptor is too large");
  }

  const result = new Uint8Array(jpegBytes.length + metadataBytes + 4);
  result.set(jpegBytes.subarray(0, 2), 0);
  result[2] = JPEG_MARKER_PREFIX;
  result[3] = JPEG_APP_11;
  const view = new DataView(result.buffer);
  view.setUint16(4, segmentLength);
  const header = METADATA_OFFSET;
  for (let index = 0; index < MAGIC.length; index += 1) {
    result[header + index] = MAGIC[index] ?? 0;
  }
  result[header + 4] = VERSION;
  result[header + 5] = descriptor.reset ? RESET_FLAG : 0;
  view.setUint32(header + 6, descriptor.frameId);
  view.setUint16(header + 10, descriptor.canvasWidth);
  view.setUint16(header + 12, descriptor.canvasHeight);
  view.setUint16(header + 14, descriptor.atlasWidth);
  view.setUint16(header + 16, descriptor.atlasHeight);
  view.setUint16(header + 18, descriptor.patches.length);

  let offset = header + FIXED_HEADER_BYTES;
  for (const patch of descriptor.patches) {
    view.setUint32(offset, patch.segmentId);
    view.setUint16(offset + 4, patch.sourceX);
    view.setUint16(offset + 6, patch.sourceY);
    view.setUint16(offset + 8, patch.sourceWidth);
    view.setUint16(offset + 10, patch.sourceHeight);
    view.setUint16(offset + 12, patch.destinationX);
    view.setUint16(offset + 14, patch.destinationY);
    view.setUint16(offset + 16, patch.destinationWidth);
    view.setUint16(offset + 18, patch.destinationHeight);
    offset += PATCH_BYTES;
  }
  result.set(jpegBytes.subarray(2), metadataBytes + 6);
  return result;
}

export function isProgressiveFrameJpeg(bytes: Uint8Array): boolean {
  if (
    bytes.length < METADATA_OFFSET + FIXED_HEADER_BYTES ||
    bytes[0] !== JPEG_MARKER_PREFIX ||
    bytes[1] !== JPEG_START ||
    bytes[2] !== JPEG_MARKER_PREFIX ||
    bytes[3] !== JPEG_APP_11
  ) {
    return false;
  }
  for (let index = 0; index < MAGIC.length; index += 1) {
    if (bytes[METADATA_OFFSET + index] !== MAGIC[index]) return false;
  }
  return bytes[METADATA_OFFSET + 4] === VERSION;
}

/** True when the atlas fully replaces the canvas and needs no prior frames. */
export function isResetProgressiveFrameJpeg(bytes: Uint8Array): boolean {
  return (
    isProgressiveFrameJpeg(bytes) &&
    ((bytes[METADATA_OFFSET + 5] ?? 0) & RESET_FLAG) !== 0
  );
}

/** Parse and fully bounds-check a progressive JPEG descriptor. */
export function parseProgressiveFrameJpeg(
  bytes: Uint8Array,
): ParsedProgressiveFrame | null {
  if (!isProgressiveFrameJpeg(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const segmentLength = view.getUint16(4);
  const metadataBytes = segmentLength - 2;
  const metadataEnd = 4 + segmentLength;
  if (
    metadataBytes < FIXED_HEADER_BYTES ||
    metadataEnd > bytes.length ||
    segmentLength < 2
  ) {
    return null;
  }
  const header = METADATA_OFFSET;
  const patchCount = view.getUint16(header + 18);
  if (
    patchCount < 1 ||
    patchCount > MAX_PROGRESSIVE_PATCHES ||
    metadataBytes !== FIXED_HEADER_BYTES + patchCount * PATCH_BYTES
  ) {
    return null;
  }
  const descriptor: ProgressiveFrameDescriptor = {
    reset: ((bytes[header + 5] ?? 0) & RESET_FLAG) !== 0,
    frameId: view.getUint32(header + 6),
    canvasWidth: view.getUint16(header + 10),
    canvasHeight: view.getUint16(header + 12),
    atlasWidth: view.getUint16(header + 14),
    atlasHeight: view.getUint16(header + 16),
    patches: [],
  };
  let offset = header + FIXED_HEADER_BYTES;
  for (let index = 0; index < patchCount; index += 1) {
    descriptor.patches.push({
      segmentId: view.getUint32(offset),
      sourceX: view.getUint16(offset + 4),
      sourceY: view.getUint16(offset + 6),
      sourceWidth: view.getUint16(offset + 8),
      sourceHeight: view.getUint16(offset + 10),
      destinationX: view.getUint16(offset + 12),
      destinationY: view.getUint16(offset + 14),
      destinationWidth: view.getUint16(offset + 16),
      destinationHeight: view.getUint16(offset + 18),
    });
    offset += PATCH_BYTES;
  }
  try {
    assertDescriptor(descriptor);
  } catch {
    return null;
  }
  return { ...descriptor, jpegBytes: bytes };
}

function assertJpeg(bytes: Uint8Array): void {
  if (
    bytes.length < 4 ||
    bytes[0] !== JPEG_MARKER_PREFIX ||
    bytes[1] !== JPEG_START
  ) {
    throw new Error("progressive frame atlas must be a JPEG");
  }
}

function assertDescriptor(descriptor: ProgressiveFrameDescriptor): void {
  assertUint32(descriptor.frameId, "frame id");
  assertDimension(descriptor.canvasWidth, "canvas width");
  assertDimension(descriptor.canvasHeight, "canvas height");
  assertDimension(descriptor.atlasWidth, "atlas width");
  assertDimension(descriptor.atlasHeight, "atlas height");
  if (
    descriptor.patches.length < 1 ||
    descriptor.patches.length > MAX_PROGRESSIVE_PATCHES
  ) {
    throw new Error("progressive frame patch count is invalid");
  }
  for (const patch of descriptor.patches) {
    assertUint32(patch.segmentId, "segment id");
    for (const [value, label] of [
      [patch.sourceX, "source x"],
      [patch.sourceY, "source y"],
      [patch.destinationX, "destination x"],
      [patch.destinationY, "destination y"],
    ] as const) {
      assertUint16(value, label);
    }
    for (const [value, label] of [
      [patch.sourceWidth, "source width"],
      [patch.sourceHeight, "source height"],
      [patch.destinationWidth, "destination width"],
      [patch.destinationHeight, "destination height"],
    ] as const) {
      if (!Number.isInteger(value) || value < 1 || value > 0xffff) {
        throw new Error("progressive frame " + label + " is invalid");
      }
    }
    if (
      patch.sourceX + patch.sourceWidth > descriptor.atlasWidth ||
      patch.sourceY + patch.sourceHeight > descriptor.atlasHeight ||
      patch.destinationX + patch.destinationWidth > descriptor.canvasWidth ||
      patch.destinationY + patch.destinationHeight > descriptor.canvasHeight
    ) {
      throw new Error("progressive frame patch is outside its image bounds");
    }
  }
}

function assertDimension(value: number, label: string): void {
  if (
    !Number.isInteger(value) ||
    value < 1 ||
    value > MAX_PROGRESSIVE_FRAME_DIMENSION
  ) {
    throw new Error("progressive frame " + label + " is invalid");
  }
}

function assertUint16(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff) {
    throw new Error("progressive frame " + label + " is invalid");
  }
}

function assertUint32(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0 || value > 0xffff_ffff) {
    throw new Error("progressive frame " + label + " is invalid");
  }
}
