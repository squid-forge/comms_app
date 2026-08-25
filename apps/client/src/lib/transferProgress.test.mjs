import assert from "node:assert/strict";
import test from "node:test";
import { authoritativeTransferProgress } from "./transferProgress.ts";

function outgoingTransfer(receivedChunks, inFlightEnd, complete = false) {
  return {
    transferId: "file-1",
    fileName: "example.bin",
    totalChunks: 6,
    receivedChunks,
    inFlightEnd,
    complete,
    outgoing: true
  };
}

test("in-flight chunks do not advance sender progress before peer acknowledgement", () => {
  const progress = authoritativeTransferProgress(outgoingTransfer(0, 4));
  assert.deepEqual(progress, {
    acknowledgedChunks: 0,
    totalChunks: 6,
    percent: 0
  });
});

test("sender and receiver percentages use the same acknowledged chunk count", () => {
  const sender = authoritativeTransferProgress(outgoingTransfer(4, 6));
  const receiver = authoritativeTransferProgress({
    ...outgoingTransfer(4, 4),
    outgoing: false
  });
  assert.equal(sender.percent, 67);
  assert.deepEqual(sender, receiver);
});

test("completion always normalizes progress to one hundred percent", () => {
  assert.equal(authoritativeTransferProgress(outgoingTransfer(4, 6, true)).percent, 100);
});
