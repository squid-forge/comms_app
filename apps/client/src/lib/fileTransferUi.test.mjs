import assert from "node:assert/strict";
import test from "node:test";
import {
  applyTransferPauseReasons,
  applyFileSendProgress,
  createOutgoingTransfer,
  transferPauseReasons,
} from "./fileTransferUi.ts";

test("creates an outgoing transfer before its server id is allocated", () => {
  const transfer = createOutgoingTransfer(
    new File(["abc"], "large.bin", { type: "application/octet-stream" }),
    "note",
    {},
  );
  const concurrent = createOutgoingTransfer(
    new File(["abc"], "large.bin", { type: "application/octet-stream" }),
    "note",
    {},
  );
  assert.equal(transfer.transferId, `pending-${transfer.clientTransferId}`);
  assert.match(transfer.clientTransferId, /^client-file-/);
  assert.notEqual(transfer.clientTransferId, concurrent.clientTransferId);
  assert.equal(transfer.status, "Preparing…");
  assert.equal(transfer.totalBytes, 3);
});

test("shows receiver pause and acknowledged completion states", () => {
  const transfer = createOutgoingTransfer(new File(["a"], "a.bin"), "", {});
  applyFileSendProgress(transfer, {
    transferId: "file-1",
    active: false,
    sent: 2,
    total: 4,
    inFlightEnd: 2,
    lastError: "",
    paused: true,
    pausedBy: "receiver",
    pauseReasons: ["receiver"],
  });
  assert.equal(transfer.status, "Paused by receiver");
  assert.equal(transfer.receivedChunks, 2);
  applyFileSendProgress(transfer, {
    transferId: "file-1",
    active: false,
    sent: 4,
    total: 4,
    inFlightEnd: 4,
    lastError: "",
    paused: false,
    pausedBy: "",
    pauseReasons: [],
  });
  assert.equal(transfer.complete, true);
  assert.equal(transfer.status, "Delivered");
});

test("crossed pause reasons preserve each side's intent", () => {
  const transfer = {
    transferId: "file-2",
    fileName: "b.bin",
    totalChunks: 2,
    receivedChunks: 1,
    complete: false,
    outgoing: false,
    paused: true,
    pausedBy: "receiver",
    pauseReasons: ["receiver"],
  };
  const crossed = transferPauseReasons(transfer);
  crossed.add("sender");
  applyTransferPauseReasons(transfer, crossed);
  assert.deepEqual(
    new Set(transfer.pauseReasons),
    new Set(["receiver", "sender"]),
  );
  assert.equal(transfer.pausedBy, "receiver");
  assert.equal(transfer.status, "Paused by you and your contact");

  crossed.delete("receiver");
  applyTransferPauseReasons(transfer, crossed);
  assert.equal(transfer.paused, true);
  assert.equal(transfer.pausedBy, "sender");
  assert.equal(transfer.status, "Paused by your contact");
});

test("connection errors remain locally resumable", () => {
  const transfer = {
    transferId: "file-3",
    fileName: "retry.bin",
    totalChunks: 3,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
  };
  applyTransferPauseReasons(transfer, new Set(["error"]));
  assert.equal(transfer.paused, true);
  assert.match(transfer.status, /resume to retry/i);
});

test("stale sender callbacks cannot undo durable peer acknowledgements", () => {
  const transfer = {
    transferId: "file-1",
    fileName: "file.bin",
    outgoing: true,
    totalChunks: 8,
    receivedChunks: 6,
    complete: false,
  };
  applyFileSendProgress(transfer, {
    transferId: "file-1",
    total: 8,
    sent: 2,
    inFlightEnd: 4,
    active: true,
    paused: false,
    pausedBy: "",
    pauseReasons: [],
    lastError: "",
  });
  assert.equal(transfer.receivedChunks, 6);
  assert.ok(transfer.inFlightEnd >= 6);
  transfer.complete = true;
  applyFileSendProgress(transfer, {
    transferId: "file-1",
    total: 8,
    sent: 2,
    inFlightEnd: 4,
    active: false,
    paused: true,
    pausedBy: "error",
    pauseReasons: ["error"],
    lastError: "late timeout",
  });
  assert.equal(transfer.complete, true);
  assert.equal(transfer.receivedChunks, 8);
  assert.equal(transfer.paused, false);
  assert.equal(transfer.status, "Delivered");
});

test("local staging is not labeled as peer delivery", () => {
  const transfer = createOutgoingTransfer(
    new File(["abcdef"], "file.bin"),
    "",
    {},
  );
  applyFileSendProgress(transfer, {
    transferId: "file-1",
    phase: "staging",
    stagedChunks: 2,
    total: 6,
    sent: 0,
    inFlightEnd: 4,
    active: true,
    paused: false,
    pausedBy: "",
    pauseReasons: [],
    lastError: "",
  });
  assert.equal(transfer.status, "Preparing file…");
  assert.equal(transfer.stagedChunks, 2);
  assert.equal(transfer.receivedChunks, 0);
  assert.equal(transfer.complete, false);
});
