import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { sha256Hex } from "./fileIntegrity.ts";

test("computes a lowercase SHA-256 file commitment", async () => {
  assert.equal(
    await sha256Hex(new Blob(["abc"])),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
  );
});

test("matches SHA-256 across compression and padding boundaries", async () => {
  for (const size of [0, 55, 56, 63, 64, 65, 127, 128]) {
    const bytes = Uint8Array.from({ length: size }, (_, index) => index);
    const expected = createHash("sha256").update(bytes).digest("hex");
    assert.equal(await sha256Hex(new Blob([bytes])), expected);
  }
});

test("hashes a blob incrementally without reading one whole-file buffer", async () => {
  const bytes = new Uint8Array(200_003);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = index % 251;
  }
  let streamOpened = false;
  class StreamOnlyBlob extends Blob {
    stream() {
      streamOpened = true;
      return super.stream();
    }

    arrayBuffer() {
      throw new Error("whole-blob arrayBuffer must not be used");
    }
  }
  const expected = createHash("sha256").update(bytes).digest("hex");

  assert.equal(await sha256Hex(new StreamOnlyBlob([bytes])), expected);
  assert.equal(streamOpened, true);
});

test("yields during large hashes so attachment preparation does not monopolize the renderer", async () => {
  const bytes = new Uint8Array(1024 * 1024 + 1).fill(0x5a);
  const expected = createHash("sha256").update(bytes).digest("hex");
  let yields = 0;

  assert.equal(
    await sha256Hex(new Blob([bytes]), async () => {
      yields += 1;
    }),
    expected,
  );
  assert.equal(yields, 1);
});
