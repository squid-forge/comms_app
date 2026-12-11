/**
 * Pairing QR helpers. Encoding and decoding happen in the Rust backend; the
 * web side only prepares grayscale camera frames and validates results.
 */
import { bytesToBase64 } from "./base64.ts";

const MAX_SCAN_SIDE = 480;
const MIN_SCAN_SIDE = 21;

export const MIN_SCAN_ZOOM = 0.5;
export const MAX_SCAN_ZOOM = 3;

export type ScanRegion = {
  /** Source rectangle sampled from the camera frame or image. */
  sx: number;
  sy: number;
  sw: number;
  sh: number;
  /** Destination rectangle inside the output frame. */
  dx: number;
  dy: number;
  dw: number;
  dh: number;
  /** Output frame size sent to the backend scanner. */
  width: number;
  height: number;
};

export function scanFrameDimensions(
  videoWidth: number,
  videoHeight: number,
  maxSide = MAX_SCAN_SIDE,
): { width: number; height: number } {
  const longest = Math.max(videoWidth, videoHeight);
  if (longest <= maxSide) {
    return {
      width: Math.max(videoWidth, MIN_SCAN_SIDE),
      height: Math.max(videoHeight, MIN_SCAN_SIDE),
    };
  }
  const scale = maxSide / longest;
  return {
    width: Math.max(Math.round(videoWidth * scale), MIN_SCAN_SIDE),
    height: Math.max(Math.round(videoHeight * scale), MIN_SCAN_SIDE),
  };
}

/**
 * Map a scan resize zoom onto the source crop and the output frame.
 *
 * At 100% the whole source is downscaled to the scan budget. Above 100% a
 * centred crop is magnified so a small code fills more of the frame; below
 * 100% the whole source is sampled into a proportionally smaller frame.
 */
export function scanZoomRegion(
  sourceWidth: number,
  sourceHeight: number,
  zoom: number,
  maxSide = MAX_SCAN_SIDE,
): ScanRegion {
  const clamped = Math.min(MAX_SCAN_ZOOM, Math.max(MIN_SCAN_ZOOM, zoom));
  if (clamped >= 1) {
    const sw = Math.max(1, Math.round(sourceWidth / clamped));
    const sh = Math.max(1, Math.round(sourceHeight / clamped));
    const sx = Math.round((sourceWidth - sw) / 2);
    const sy = Math.round((sourceHeight - sh) / 2);
    const { width, height } = scanFrameDimensions(sw, sh, maxSide);
    return {
      sx,
      sy,
      sw,
      sh,
      dx: 0,
      dy: 0,
      dw: width,
      dh: height,
      width,
      height,
    };
  }
  const { width, height } = scanFrameDimensions(
    Math.max(MIN_SCAN_SIDE, Math.round(sourceWidth * clamped)),
    Math.max(MIN_SCAN_SIDE, Math.round(sourceHeight * clamped)),
    maxSide,
  );
  return {
    sx: 0,
    sy: 0,
    sw: sourceWidth,
    sh: sourceHeight,
    dx: 0,
    dy: 0,
    dw: width,
    dh: height,
    width,
    height,
  };
}

/** Convert RGBA pixels to base64 8-bit luminance for the backend scanner. */
export function grayscaleFrame(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): string {
  const pixels = new Uint8Array(width * height);
  for (let pixel = 0; pixel < pixels.length; pixel += 1) {
    const offset = pixel * 4;
    const red = rgba[offset] ?? 255;
    const green = rgba[offset + 1] ?? 255;
    const blue = rgba[offset + 2] ?? 255;
    pixels[pixel] = Math.round(0.299 * red + 0.587 * green + 0.114 * blue);
  }
  return bytesToBase64(pixels);
}

export function isPairingLink(text: string): boolean {
  return /^securecomms:\/\/connect\?[A-Za-z0-9._~&=+%:/-]{1,2048}$/u.test(
    text.trim(),
  );
}
