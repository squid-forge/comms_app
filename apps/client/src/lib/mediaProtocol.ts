import type { MediaControl as ProtocolMediaControl } from "./generated/protocol";
import { isAllowedMediaPacketMimeType } from "./mediaFlow.ts";
import { parseLiveCaption, type LiveCaption } from "./mediaCaption.ts";
import { parseMediaSignal, type MediaSignalMessage } from "./webrtcSignal.ts";
import { isRecord } from "./validation.ts";

export const MAX_PACKET_CHUNKS = 128;
export const MAX_MEDIA_PACKET_ID_CHARS = 120;
const MAX_MEDIA_SESSION_ID_CHARS = 120;
const MAX_MEDIA_MIME_TYPE_CHARS = 80;
const MAX_PACKET_BASE64_CHARS = 65_536;
const MEDIA_CONTROL_EVENTS = new Set([
  "invite",
  "accept",
  "decline",
  "start",
  "stop",
  "state",
  "hangup",
  "error",
  "caption",
  "signal",
]);

interface MediaControl extends Pick<
  ProtocolMediaControl,
  "event" | "sessionId"
> {
  caption: LiveCaption | null;
  error: string | null;
  signal: MediaSignalMessage | null;
  state: Record<string, unknown> | null;
}

function isMediaControlEvent(
  value: string,
): value is ProtocolMediaControl["event"] {
  return MEDIA_CONTROL_EVENTS.has(value);
}

export interface ValidMediaPacket {
  chunkCount: number;
  chunkIndex: number;
  dataBase64: string;
  mediaEpoch: number;
  mimeType: string;
  packetId: string;
  sequence: number;
  sessionId: string;
  standalone: boolean;
  stream: "muxed";
  timestampMs: number;
}

export function parseMediaControl(value: unknown): MediaControl | null {
  if (
    !isRecord(value) ||
    typeof value.sessionId !== "string" ||
    value.sessionId.length === 0 ||
    value.sessionId.length > 160 ||
    typeof value.event !== "string" ||
    value.event.length === 0 ||
    value.event.length > 40 ||
    !isMediaControlEvent(value.event)
  ) {
    return null;
  }
  const state = isRecord(value.state) ? value.state : null;
  const error = typeof value.error === "string" ? value.error : null;
  const caption =
    value.event === "caption" ? parseLiveCaption(value.caption, 0) : null;
  if (value.event === "caption" && !caption) return null;
  const signal =
    value.event === "signal" ? parseMediaSignal(value.signal) : null;
  if (value.event === "signal" && !signal) return null;
  return {
    caption,
    error,
    event: value.event,
    sessionId: value.sessionId,
    signal,
    state,
  };
}

export function parseMediaPacket(value: unknown): ValidMediaPacket | null {
  if (
    !isRecord(value) ||
    value.stream !== "muxed" ||
    typeof value.packetId !== "string" ||
    value.packetId.length === 0 ||
    value.packetId.length > MAX_MEDIA_PACKET_ID_CHARS ||
    typeof value.sessionId !== "string" ||
    value.sessionId.length === 0 ||
    value.sessionId.length > MAX_MEDIA_SESSION_ID_CHARS ||
    typeof value.mimeType !== "string" ||
    value.mimeType.length === 0 ||
    value.mimeType.length > MAX_MEDIA_MIME_TYPE_CHARS ||
    !isAllowedMediaPacketMimeType(value.mimeType) ||
    !isSafeNonNegativeInteger(value.sequence) ||
    !isSafeNonNegativeInteger(value.timestampMs) ||
    !isSafeNonNegativeInteger(value.mediaEpoch) ||
    !isBoundedInteger(value.chunkCount, 1, MAX_PACKET_CHUNKS) ||
    !isBoundedInteger(value.chunkIndex, 0, value.chunkCount - 1) ||
    typeof value.dataBase64 !== "string" ||
    value.dataBase64.length > MAX_PACKET_BASE64_CHARS
  ) {
    return null;
  }
  return {
    chunkCount: value.chunkCount,
    chunkIndex: value.chunkIndex,
    dataBase64: value.dataBase64,
    mediaEpoch: value.mediaEpoch,
    mimeType: value.mimeType,
    packetId: value.packetId,
    sequence: value.sequence,
    sessionId: value.sessionId,
    standalone: value.standalone === true,
    stream: "muxed",
    timestampMs: value.timestampMs,
  };
}

export function isSafeNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedInteger(
  value: unknown,
  minimum: number,
  maximum: number,
): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum
  );
}
