import assert from "node:assert/strict";
import test from "node:test";
import {
  canonicalTransferForAction,
  hydrateIncomingTransfers,
  linkFileOfferTransfers,
  reconcileResumedTransfers,
  removedTransferTombstone,
  transferFromPersistedOffer,
} from "./transferSync.ts";

test("durable outgoing snapshots reuse live objects and select resumable work", () => {
  const live = {
    transferId: "out-1",
    fileName: "archive.bin",
    totalChunks: 4,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
  };
  const result = reconcileResumedTransfers(
    [live],
    [],
    [
      { ...live, receivedChunks: 2, stagedChunks: 4 },
      {
        transferId: "out-2",
        fileName: "paused.bin",
        totalChunks: 2,
        receivedChunks: 0,
        complete: false,
        outgoing: true,
        paused: true,
      },
    ],
    1_000,
  );
  assert.equal(result.items[0], live);
  assert.equal(live.receivedChunks, 2);
  assert.equal(live.status, "Resuming from encrypted staging…");
  assert.deepEqual(
    result.outgoingToResume.map((transfer) => transfer.transferId),
    ["out-1"],
  );
  assert.deepEqual(result.items[1].pauseReasons, ["sender"]);
});

test("file actions resolve caption-rendered copies to canonical state", () => {
  const canonical = {
    transferId: "file-1",
    fileName: "report.pdf",
    totalChunks: 3,
    receivedChunks: 1,
    complete: false,
    outgoing: false,
  };
  const rendered = { ...canonical, caption: "Rendered message note" };
  assert.equal(canonicalTransferForAction([canonical], rendered), canonical);
  assert.equal(canonicalTransferForAction([], rendered), rendered);
});

test("a partially staged outbound transfer requests its source instead of attempting delivery", () => {
  const partial = {
    transferId: "out-partial",
    fileName: "large.bin",
    totalChunks: 8,
    stagedChunks: 3,
    receivedChunks: 0,
    complete: false,
    outgoing: true,
  };
  const result = reconcileResumedTransfers([], [], [partial], 1_000);

  assert.equal(
    result.items[0].status,
    "Source needed — select this file again",
  );
  assert.deepEqual(result.outgoingToResume, []);
});

test("receiver pause survives authoritative transfer reconciliation", () => {
  const current = {
    transferId: "file-1",
    fileName: "report.pdf",
    mimeType: "application/pdf",
    totalChunks: 4,
    receivedChunks: 1,
    complete: false,
    outgoing: false,
    pauseReasons: ["sender"],
  };
  const [paused] = hydrateIncomingTransfers(
    [{ ...current, paused: true, pauseReasons: undefined }],
    [current],
    2_000,
  );
  assert.deepEqual(
    new Set(paused.pauseReasons),
    new Set(["sender", "receiver"]),
  );
  assert.equal(paused.status, "Paused by you and peer");

  const [locallyResumed] = hydrateIncomingTransfers(
    [{ ...paused, paused: false, pauseReasons: undefined }],
    [paused],
    3_000,
  );
  assert.deepEqual(locallyResumed.pauseReasons, ["sender"]);
  assert.equal(locallyResumed.status, "Paused by peer");
});

test("incoming hydration preserves authenticated object-URL previews", () => {
  const current = {
    transferId: "file-1",
    fileName: "photo.png",
    mimeType: "image/png",
    totalChunks: 1,
    receivedChunks: 1,
    complete: true,
    outgoing: false,
    previewUrl: "blob:authenticated-preview",
  };
  const [hydrated] = hydrateIncomingTransfers([current], [current]);
  assert.equal(hydrated.previewUrl, current.previewUrl);
  assert.equal(hydrated.downloadUrl, "/api/files/download/file-1");
});

function sentOffer(complete) {
  return {
    messageId: "file-offer-file-1",
    direction: "sent",
    receivedAt: "2026-07-15T00:00:00Z",
    fromDisplayName: "Sender",
    payload: {
      kind: "file_offer",
      transferId: "file-1",
      fileName: "report.pdf",
      mimeType: "application/pdf",
      totalChunks: 3,
      receivedChunks: complete ? 3 : 0,
      complete,
      size: 120000,
    },
  };
}

test("a persisted final acknowledgement reconstructs a completed sent file", () => {
  const transfer = transferFromPersistedOffer(sentOffer(true));
  assert.equal(transfer.complete, true);
  assert.equal(transfer.receivedChunks, 3);
  assert.equal(transfer.status, "Delivered");
});

test("an unacknowledged sent offer is not mislabeled as a delivered file", () => {
  const transfer = transferFromPersistedOffer(sentOffer(false));
  assert.equal(transfer.complete, false);
  assert.equal(transfer.outgoing, true);
  assert.equal(transfer.status, "Transfer interrupted");
});

test("a receiver transfer update replaces the zero-progress offer fallback", () => {
  const received = {
    ...sentOffer(false),
    messageId: "received-file-offer",
    direction: "received",
  };
  const initial = linkFileOfferTransfers([received], []);
  assert.equal(initial.get(received.messageId).receivedChunks, 0);

  const authoritative = {
    transferId: "file-1",
    fileName: "report.pdf",
    mimeType: "application/pdf",
    totalChunks: 3,
    receivedChunks: 3,
    complete: true,
    outgoing: false,
    status: "Received",
  };
  const updated = linkFileOfferTransfers([received], [authoritative]);
  assert.equal(updated.get(received.messageId), authoritative);
  assert.equal(updated.get(received.messageId).receivedChunks, 3);
  assert.equal(updated.get(received.messageId).complete, true);
});

test("a removed local file stays removed when its persisted offer is rendered", () => {
  const received = {
    ...sentOffer(false),
    messageId: "received-file-offer",
    direction: "received",
  };
  const removed = removedTransferTombstone({
    transferId: "file-1",
    fileName: "report.pdf",
    totalChunks: 3,
    receivedChunks: 3,
    complete: true,
    outgoing: false,
    previewUrl: "/api/files/preview/file-1",
    downloadUrl: "/api/files/download/file-1",
  });

  const linked = linkFileOfferTransfers([received], [removed]).get(
    received.messageId,
  );
  assert.equal(linked, removed);
  assert.equal(linked.removed, true);
  assert.equal(linked.previewUrl, "");
  assert.equal(linked.status, "Removed from this device");
});

test("an updated persisted note overrides stale live transfer metadata", () => {
  const message = {
    ...sentOffer(true),
    payload: { ...sentOffer(true).payload, caption: "Updated for both sides" },
  };
  const live = {
    ...transferFromPersistedOffer(message),
    caption: "Old local caption",
  };

  const linked = linkFileOfferTransfers([message], [live]).get(
    message.messageId,
  );
  assert.equal(linked.caption, "Updated for both sides");
});

test("malformed persisted captions never replace typed transfer metadata", () => {
  const message = {
    ...sentOffer(true),
    payload: { ...sentOffer(true).payload, caption: { body: "not a string" } },
  };
  const live = {
    ...transferFromPersistedOffer(message),
    caption: "Known safe caption",
  };

  assert.equal(transferFromPersistedOffer(message).caption, "");
  assert.equal(
    linkFileOfferTransfers([message], [live]).get(message.messageId).caption,
    "Known safe caption",
  );
});
