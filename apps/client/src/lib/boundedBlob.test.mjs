import assert from "node:assert/strict";
import { test } from "node:test";
import { readBoundedBlob } from "./boundedBlob.ts";

test("a file response preserves content and type at the byte limit", async () => {
  const response = new Response(new Blob(["file"], { type: "text/plain" }));
  const blob = await readBoundedBlob(response, 4);
  assert.equal(blob.type, "text/plain");
  assert.equal(await blob.text(), "file");
});

test("an oversized streaming response is canceled without a Content-Length", async () => {
  let canceled = false;
  const stream = new ReadableStream({
    pull: (controller) => controller.enqueue(new Uint8Array(4)),
    cancel: () => {
      canceled = true;
    },
  });
  await assert.rejects(readBoundedBlob(new Response(stream), 5), RangeError);
  assert.equal(canceled, true);
});
