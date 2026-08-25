import assert from "node:assert/strict";
import test from "node:test";
import { transferEtaLabel, updateTransferEta } from "./transferEta.ts";

function transfer(overrides = {}) {
  return {
    transferId: "file-1",
    fileName: "archive.bin",
    totalChunks: 10,
    receivedChunks: 0,
    complete: false,
    ...overrides,
  };
}

test("estimates remaining time from authoritative chunk progress", () => {
  const item = transfer();
  updateTransferEta(item, 0, 1_000);
  item.receivedChunks = 2;
  updateTransferEta(item, 2, 3_000);
  assert.equal(item.etaSeconds, 8);
  assert.equal(transferEtaLabel(item), "ETA 8s");
});

test("pause removes a stale estimate and resumes from a fresh sample", () => {
  const item = transfer({ receivedChunks: 2 });
  updateTransferEta(item, 0, 1_000);
  updateTransferEta(item, 2, 3_000);
  item.paused = true;
  updateTransferEta(item, 2, 20_000);
  assert.equal(item.etaSeconds, undefined);
  assert.equal(transferEtaLabel(item), "ETA paused");

  item.paused = false;
  updateTransferEta(item, 4, 22_000);
  assert.equal(item.etaSeconds, 6);
});

test("completed transfers do not display an ETA", () => {
  const item = transfer({ receivedChunks: 10, complete: true, etaSeconds: 5 });
  updateTransferEta(item, 10, 5_000);
  assert.equal(transferEtaLabel(item), "");
});
