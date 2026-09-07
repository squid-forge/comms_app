import { api } from "../lib/api.js";
import { monotonicNow } from "../lib/monotonicClock.js";
import { bytesToBase64Url } from "../lib/base64.js";
import {
  MAX_MEDIA_PACKET_ID_CHARS,
  MAX_PACKET_CHUNKS,
} from "../lib/mediaProtocol.js";

interface SendMediaBlobOptions {
  blob: Blob;
  capturedAtMs: number;
  onBatch?: (metric: { bytes: number; durationMs: number }) => void;
  durationMs: number;
  mediaEpoch: number;
  mimeType: string;
  packetBatch: number;
  packetBytes: number;
  sequence: number;
  sessionId: string;
  isCurrent?: () => boolean;
  standalone: boolean;
}

export async function sendMediaBlob(options: SendMediaBlobOptions) {
  const bytes = new Uint8Array(await options.blob.arrayBuffer());
  if (options.isCurrent && !options.isCurrent()) return;
  const packetId = buildMediaPacketId(
    options.sessionId,
    options.mediaEpoch,
    options.sequence,
  );
  const chunkCount = Math.ceil(bytes.length / options.packetBytes);
  if (chunkCount > MAX_PACKET_CHUNKS)
    throw new Error("recorded media slice exceeds the transport packet limit");
  const packets = Array.from({ length: chunkCount }, (_, chunkIndex) => ({
    version: 1,
    sessionId: options.sessionId,
    mediaEpoch: options.mediaEpoch,
    stream: "muxed",
    packetId,
    sequence: options.sequence,
    chunkIndex,
    chunkCount,
    timestampMs: options.capturedAtMs,
    durationMs: options.durationMs,
    mimeType: options.mimeType,
    standalone: options.standalone,
    dataBase64: bytesToBase64Url(
      bytes.slice(
        chunkIndex * options.packetBytes,
        (chunkIndex + 1) * options.packetBytes,
      ),
    ),
  }));
  for (let index = 0; index < packets.length; index += options.packetBatch) {
    if (options.isCurrent && !options.isCurrent()) return;
    const startedAt = monotonicNow();
    await api.mediaPacketBatch(
      packets.slice(index, index + options.packetBatch),
    );
    const byteStart = index * options.packetBytes;
    const byteEnd = Math.min(
      bytes.length,
      (index + options.packetBatch) * options.packetBytes,
    );
    options.onBatch?.({
      bytes: Math.max(0, byteEnd - byteStart),
      durationMs: monotonicNow() - startedAt,
    });
  }
}

function buildMediaPacketId(
  sessionId: string,
  mediaEpoch: number,
  sequence: number,
): string {
  const literal = `pkt-${sessionId}-${mediaEpoch}-${sequence}`;
  if (literal.length <= MAX_MEDIA_PACKET_ID_CHARS) return literal;
  const suffix = `-${mediaEpoch}-${sequence}`;
  const maxSession = MAX_MEDIA_PACKET_ID_CHARS - "pkt-".length - suffix.length;
  return `pkt-${sessionId.slice(0, maxSession > 0 ? maxSession : 1)}${suffix}`;
}
