import assert from "node:assert/strict";
import test from "node:test";
import { fileSizeError, MAX_FILE_TRANSFER_BYTES } from "./fileLimits.ts";

test("rejects empty and invalid file sizes", () => {
  assert.match(fileSizeError(0), /file is empty/);
  assert.match(fileSizeError(Number.NaN), /file is empty/);
});
test("does not impose the obsolete 64 MiB browser limit", () => {
  assert.equal(fileSizeError(64 * 1024 * 1024 + 1), "");
  assert.equal(fileSizeError(10 * 1024 * 1024 * 1024), "");
});

test("fails fast on files that exceed the backend transfer ceiling", () => {
  assert.match(
    fileSizeError(MAX_FILE_TRANSFER_BYTES + 1),
    /64 GiB transfer limit/,
  );
  assert.equal(fileSizeError(MAX_FILE_TRANSFER_BYTES), "");
});
