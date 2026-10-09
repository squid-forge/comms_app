// Isolates local request preparation; this is not an end-to-end throughput test.
import { performance } from "node:perf_hooks";
import { bytesToBase64Url } from "../apps/client/src/lib/base64.ts";

const chunkBytes = 512 * 1024;
const file = new File([new Uint8Array(2 * chunkBytes).fill(42)], "fixture.bin");
const samples = 50;
const timings = { json: [], binary: [] };
let jsonBytes = 0;

for (let sample = 0; sample < samples + 5; sample += 1) {
  const before = performance.now();
  const chunks = [];
  for (let index = 0; index < 2; index += 1) {
    chunks.push({
      transferId: "file-benchmark",
      fileName: file.name,
      mimeType: "application/octet-stream",
      caption: "",
      contentSha256: "a".repeat(64),
      totalChunks: 2,
      index,
      dataBase64: bytesToBase64Url(
        new Uint8Array(
          await file
            .slice(index * chunkBytes, (index + 1) * chunkBytes)
            .arrayBuffer(),
        ),
      ),
    });
  }
  const json = JSON.stringify({ chunks });
  const jsonTime = performance.now() - before;
  jsonBytes = Buffer.byteLength(json);
  const binaryStart = performance.now();
  const binary = file.slice(0, 2 * chunkBytes);
  const binaryTime = performance.now() - binaryStart;
  if (binary.size !== file.size) throw new Error("Binary slice changed length");
  if (sample >= 5) {
    timings.json.push(jsonTime);
    timings.binary.push(binaryTime);
  }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return (sorted[24] + sorted[25]) / 2;
}

console.log(
  JSON.stringify(
    {
      environment: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
      },
      samples,
      rawBytes: file.size,
      jsonBytes,
      binaryBytes: file.size,
      jsonPreparationMedianMs: median(timings.json),
      binaryPreparationMedianMs: median(timings.binary),
      excluded:
        "HTTP headers, fetch implementation, Rust encryption, disk, peer delivery, and browser/device scheduling",
    },
    null,
    2,
  ),
);
