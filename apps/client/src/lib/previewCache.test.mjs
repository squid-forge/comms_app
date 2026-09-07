import assert from "node:assert/strict";
import test from "node:test";
import {
  enforceLocalPreviewBudget,
  MAX_LOCAL_PREVIEW_BYTES,
  MAX_LOCAL_PREVIEW_ITEMS,
} from "./previewCache.ts";

function transfer(index, bytes = 1) {
  return {
    transferId: `file-${index}`,
    fileName: `file-${index}.bin`,
    totalChunks: 1,
    receivedChunks: 1,
    complete: true,
    previewUrl: `blob:preview-${index}`,
    previewBytes: bytes,
  };
}

test("preview cache keeps only the newest bounded number of object URLs", () => {
  const revoked = [];
  const result = enforceLocalPreviewBudget(
    Array.from({ length: MAX_LOCAL_PREVIEW_ITEMS + 2 }, (_, index) =>
      transfer(index),
    ),
    (url) => revoked.push(url),
  );
  assert.deepEqual(revoked, ["blob:preview-1", "blob:preview-0"]);
  assert.equal(
    result.filter((item) => item.previewUrl).length,
    MAX_LOCAL_PREVIEW_ITEMS,
  );
});

test("preview cache enforces its aggregate byte budget", () => {
  const previewBytes = MAX_LOCAL_PREVIEW_BYTES / 4;
  const revoked = [];
  const result = enforceLocalPreviewBudget(
    Array.from({ length: 5 }, (_, index) => transfer(index, previewBytes)),
    (url) => revoked.push(url),
  );
  assert.deepEqual(revoked, ["blob:preview-0"]);
  assert.equal(
    result.reduce((total, item) => total + (item.previewBytes || 0), 0),
    MAX_LOCAL_PREVIEW_BYTES,
  );
});

test("preview cache retains the active viewer URL before newer previews", () => {
  const revoked = [];
  const result = enforceLocalPreviewBudget(
    Array.from({ length: MAX_LOCAL_PREVIEW_ITEMS + 2 }, (_, index) =>
      transfer(index),
    ),
    (url) => revoked.push(url),
    new Set(["blob:preview-0"]),
  );

  assert.equal(result[0].previewUrl, "blob:preview-0");
  assert.deepEqual(revoked, ["blob:preview-2", "blob:preview-1"]);
  assert.equal(
    result.filter((item) => item.previewUrl).length,
    MAX_LOCAL_PREVIEW_ITEMS,
  );
});

test("preview eviction preserves the transfer owned by a running sender", () => {
  const live = {
    ...transfer(1, MAX_LOCAL_PREVIEW_BYTES + 1),
    outgoing: true,
    complete: false,
    receivedChunks: 0,
  };
  const [displayed] = enforceLocalPreviewBudget([live], () => {});
  assert.equal(displayed, live);
  assert.equal(displayed.previewUrl, "");
  live.receivedChunks = 1;
  live.complete = true;
  assert.equal(displayed.receivedChunks, 1);
  assert.equal(displayed.complete, true);
});
