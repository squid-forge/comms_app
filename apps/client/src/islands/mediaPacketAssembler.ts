import { base64UrlToBytes } from "../lib/base64.js";
import type { ValidMediaPacket } from "../lib/mediaProtocol.js";

const MAX_ASSEMBLED_PACKET_BYTES = 8 * 1024 * 1024;

interface PartialMediaPacket {
  chunks: Array<string | undefined>;
  encodedBytes: number;
  mimeType: string;
  received: number;
  sequence: number;
  standalone: boolean;
  timestampMs: number;
}

export interface AssembledMediaPacket {
  bytes: Uint8Array;
  mimeType: string;
  sequence: number;
  standalone: boolean;
}

/** Reassembles bounded, validated transport chunks into one media slice. */
export class MediaPacketAssembler {
  private encodedBytes = 0;
  private readonly packets = new Map<string, PartialMediaPacket>();

  constructor(private readonly maxEncodedBytes = MAX_ASSEMBLED_PACKET_BYTES) {}

  add(
    packet: ValidMediaPacket,
    maxPartialPackets: number,
  ): AssembledMediaPacket | null {
    const packetLimit =
      Number.isFinite(maxPartialPackets) && maxPartialPackets >= 1
        ? Math.floor(maxPartialPackets)
        : 1;
    let record = this.packets.get(packet.packetId);
    if (record && !matchesPacket(record, packet)) return null;
    if (!record) {
      while (this.packets.size >= packetLimit) {
        if (!this.evictOldest()) return null;
      }
      record = {
        chunks: new Array<string | undefined>(packet.chunkCount),
        encodedBytes: 0,
        mimeType: packet.mimeType,
        received: 0,
        sequence: packet.sequence,
        standalone: packet.standalone,
        timestampMs: packet.timestampMs,
      };
      this.packets.set(packet.packetId, record);
    }

    if (record.chunks[packet.chunkIndex] === undefined) {
      while (
        this.encodedBytes + packet.dataBase64.length > this.maxEncodedBytes &&
        this.packets.size
      ) {
        const stalest = this.stalestPacketId();
        if (!stalest || stalest === packet.packetId) {
          this.remove(packet.packetId);
          return null;
        }
        this.remove(stalest);
      }
      if (this.encodedBytes + packet.dataBase64.length > this.maxEncodedBytes) {
        this.remove(packet.packetId);
        return null;
      }
      record.chunks[packet.chunkIndex] = packet.dataBase64;
      record.received += 1;
      record.encodedBytes += packet.dataBase64.length;
      this.encodedBytes += packet.dataBase64.length;
    }
    if (record.received < packet.chunkCount) return null;

    this.remove(packet.packetId);
    if (!record.chunks.every((part): part is string => part !== undefined)) {
      return null;
    }
    let parts: Uint8Array[];
    try {
      parts = record.chunks.map(base64UrlToBytes);
    } catch {
      return null;
    }
    const total = parts.reduce((sum, bytes) => sum + bytes.length, 0);
    if (total < 1 || total > this.maxEncodedBytes) return null;
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return {
      bytes,
      mimeType: record.mimeType,
      sequence: record.sequence,
      standalone: record.standalone,
    };
  }

  clear(): void {
    this.packets.clear();
    this.encodedBytes = 0;
  }

  dropBefore(sequence: number): void {
    for (const [packetId, record] of this.packets) {
      if (record.sequence < sequence) this.remove(packetId);
    }
  }

  private evictOldest(): boolean {
    const packetId = this.stalestPacketId();
    if (!packetId) return false;
    this.remove(packetId);
    return true;
  }

  /**
   * The stalest packet by stream sequence, not by insertion order. Chunks can
   * complete out of order, so evicting by insertion could drop a newer packet
   * while leaving an already-superseded one allocated.
   */
  private stalestPacketId(): string | null {
    let stalestId: string | null = null;
    let stalestSequence = Number.POSITIVE_INFINITY;
    for (const [packetId, record] of this.packets) {
      if (record.sequence < stalestSequence) {
        stalestSequence = record.sequence;
        stalestId = packetId;
      }
    }
    return stalestId;
  }

  private remove(packetId: string): void {
    const record = this.packets.get(packetId);
    if (!record) return;
    this.encodedBytes = Math.max(0, this.encodedBytes - record.encodedBytes);
    this.packets.delete(packetId);
  }
}

function matchesPacket(
  record: PartialMediaPacket,
  packet: ValidMediaPacket,
): boolean {
  return (
    record.chunks.length === packet.chunkCount &&
    record.mimeType === packet.mimeType &&
    record.sequence === packet.sequence &&
    record.timestampMs === packet.timestampMs &&
    record.standalone === packet.standalone
  );
}
