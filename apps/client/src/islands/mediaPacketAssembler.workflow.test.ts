import { describe, expect, it } from "vitest";
import { bytesToBase64Url } from "../lib/base64";
import type { ValidMediaPacket } from "../lib/mediaProtocol";
import { MediaPacketAssembler } from "./mediaPacketAssembler";

function packet(overrides: Partial<ValidMediaPacket> = {}): ValidMediaPacket {
  return {
    chunkCount: 2,
    chunkIndex: 0,
    dataBase64: bytesToBase64Url(new Uint8Array([1, 2])),
    mediaEpoch: 1,
    mimeType: "image/jpeg",
    packetId: "packet-1",
    sequence: 7,
    sessionId: "session-1",
    standalone: false,
    stream: "muxed",
    timestampMs: 10,
    ...overrides,
  };
}

describe("MediaPacketAssembler", () => {
  it("reassembles out-of-order chunks exactly once", () => {
    const assembler = new MediaPacketAssembler();
    const second = packet({
      chunkIndex: 1,
      dataBase64: bytesToBase64Url(new Uint8Array([3, 4])),
    });

    expect(assembler.add(second, 4)).toBeNull();
    expect(assembler.add(second, 4)).toBeNull();
    expect(assembler.add(packet(), 4)).toEqual({
      bytes: new Uint8Array([1, 2, 3, 4]),
      mimeType: "image/jpeg",
      sequence: 7,
      standalone: false,
    });
  });

  it("rejects conflicting packet metadata without corrupting valid chunks", () => {
    const assembler = new MediaPacketAssembler();
    expect(assembler.add(packet(), 4)).toBeNull();
    expect(
      assembler.add(packet({ chunkIndex: 1, mimeType: "video/webm" }), 4),
    ).toBeNull();
    expect(
      assembler.add(
        packet({
          chunkIndex: 1,
          dataBase64: bytesToBase64Url(new Uint8Array([3, 4])),
        }),
        4,
      ),
    ).toMatchObject({ bytes: new Uint8Array([1, 2, 3, 4]) });
  });

  it("bounds partial state and drops obsolete sequences", () => {
    const assembler = new MediaPacketAssembler(8);
    expect(
      assembler.add(packet({ packetId: "old", sequence: 1 }), 2),
    ).toBeNull();
    assembler.dropBefore(2);
    expect(
      assembler.add(
        packet({
          packetId: "old",
          sequence: 1,
          chunkIndex: 1,
          dataBase64: "AwQ",
        }),
        2,
      ),
    ).toBeNull();
    expect(
      assembler.add(
        packet({ packetId: "oversized", dataBase64: "A".repeat(9) }),
        2,
      ),
    ).toBeNull();
    assembler.clear();
    expect(assembler.add(packet({ packetId: "new" }), 2)).toBeNull();
  });

  it("evicts the stalest sequence under pressure, not the first inserted", () => {
    const assembler = new MediaPacketAssembler(505);
    // Insert a newer sequence first so insertion order disagrees with stream
    // order; eviction must reclaim the stalest packet by sequence.
    expect(
      assembler.add(
        packet({ packetId: "newer", sequence: 9, dataBase64: "AAAA" }),
        4,
      ),
    ).toBeNull();
    expect(
      assembler.add(
        packet({ packetId: "stale", sequence: 2, dataBase64: "AAAA" }),
        4,
      ),
    ).toBeNull();
    // The oversized chunk forces eviction; the stale packet is reclaimed and
    // the newer partial survives to complete.
    expect(
      assembler.add(
        packet({
          packetId: "newer",
          sequence: 9,
          chunkIndex: 1,
          dataBase64: "B".repeat(500),
        }),
        4,
      ),
    ).toMatchObject({ sequence: 9 });
  });
});
