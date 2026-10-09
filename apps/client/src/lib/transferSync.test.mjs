import assert from "node:assert/strict";
import test from "node:test";
import {
  capTransfers,
  canonicalTransferForAction,
  fileTransferPresentation,
  hydrateIncomingTransfers,
  reconcileResumedTransfers,
  removedTransferTombstone,
  transferFromPersistedOffer,
} from "./transferSync.ts";

function linkedTransfers(messages, transfers) {
  return fileTransferPresentation(messages, transfers).byMessageId;
}

test("a completed resume clears obsolete pause state", () => {
  const live = {
    transferId: "finished-paused",
    fileName: "archive.bin",
    totalChunks: 2,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
    paused: true,
    pausedBy: "error",
    pauseReasons: ["error"],
    status: "Connection interrupted · Resume to retry",
  };
  const result = reconcileResumedTransfers(
    [live],
    [],
    [
      {
        ...live,
        receivedChunks: 2,
        complete: true,
        paused: false,
      },
    ],
  );
  assert.equal(result.items[0].status, "Delivered");
  assert.equal(result.items[0].paused, false);
  assert.deepEqual(result.items[0].pauseReasons, []);
  assert.deepEqual(result.outgoingToResume, []);
});

test("durable metadata cannot replace a live delivery status", () => {
  const live = {
    transferId: "active-status",
    fileName: "archive.bin",
    totalChunks: 4,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
    status: "Sending 2–3 of 4…",
  };
  const result = reconcileResumedTransfers(
    [live],
    [],
    [
      {
        ...live,
        stagedChunks: 4,
        status: "Resuming from encrypted staging…",
      },
    ],
  );
  assert.equal(result.items[0], live);
  assert.equal(result.items[0].status, "Sending 2–3 of 4…");
});

test("a late allocation response collapses its restored transfer into the preview bubble", () => {
  const preview = {
    transferId: "pending-local-picture",
    fileName: "photo.png",
    mimeType: "image/png",
    totalChunks: 1,
    receivedChunks: 0,
    complete: false,
    outgoing: true,
    previewUrl: "blob:local-picture",
    status: "Preparing…",
  };
  const restored = {
    ...preview,
    transferId: "file-server-picture",
    previewUrl: undefined,
    status: "Source needed — select this file again",
  };
  const raced = reconcileResumedTransfers(
    [preview],
    [],
    [restored],
    1_000,
  ).items;
  assert.equal(raced.length, 2);

  preview.transferId = restored.transferId;
  preview.status = "Sending…";
  const transfers = capTransfers(raced);

  assert.equal(transfers.length, 1);
  assert.equal(transfers[0], preview);
  assert.equal(transfers[0].previewUrl, "blob:local-picture");

  const message = sentOffer(false);
  message.payload.transferId = restored.transferId;
  message.payload.fileName = "photo.png";
  message.payload.mimeType = "image/png";
  const presentation = fileTransferPresentation([message], transfers);
  assert.equal(
    presentation.byMessageId.get(message.messageId).transferId,
    preview.transferId,
  );
  assert.equal(
    presentation.byMessageId.get(message.messageId).previewUrl,
    preview.previewUrl,
  );
  assert.deepEqual(presentation.unlinked, []);
});

test("an allocated offer and its pending local preview render as one bubble", () => {
  const preview = {
    transferId: "pending-local-picture",
    clientTransferId: "client-file-local-picture",
    fileName: "photo.png",
    mimeType: "image/png",
    caption: "Reference image",
    totalChunks: 1,
    receivedChunks: 0,
    complete: false,
    outgoing: true,
    previewUrl: "blob:local-picture",
    totalBytes: 2048,
    status: "Preparing…",
  };
  const message = sentOffer(false);
  message.payload.transferId = "file-server-picture";
  message.payload.fileName = preview.fileName;
  message.payload.mimeType = preview.mimeType;
  message.payload.caption = preview.caption;
  message.payload.size = preview.totalBytes;
  message.payload.clientTransferId = preview.clientTransferId;
  const restored = {
    ...transferFromPersistedOffer(message),
    status: "Transfer in progress",
  };

  const presentation = fileTransferPresentation([message], [preview, restored]);

  assert.equal(presentation.byMessageId.get(message.messageId), preview);
  assert.deepEqual(presentation.unlinked, []);
});

test("identical concurrent sends link to their own pending previews", () => {
  const pending = ["one", "two"].map((suffix) => ({
    transferId: `pending-${suffix}`,
    clientTransferId: `client-file-${suffix}`,
    fileName: "photo.png",
    mimeType: "image/png",
    caption: "Same note",
    totalChunks: 1,
    receivedChunks: 0,
    complete: false,
    outgoing: true,
    totalBytes: 2048,
    status: "Preparing…",
  }));
  const messages = pending.map((transfer, index) => {
    const message = sentOffer(false);
    message.messageId = `file-offer-${index}`;
    message.payload.transferId = `file-server-${index}`;
    message.payload.clientTransferId = transfer.clientTransferId;
    message.payload.fileName = transfer.fileName;
    message.payload.mimeType = transfer.mimeType;
    message.payload.caption = transfer.caption;
    message.payload.size = transfer.totalBytes;
    return message;
  });

  const presentation = fileTransferPresentation(messages, pending);

  assert.equal(presentation.byMessageId.get(messages[0].messageId), pending[0]);
  assert.equal(presentation.byMessageId.get(messages[1].messageId), pending[1]);
  assert.deepEqual(presentation.unlinked, []);
});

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

test("a live in-flight send keeps its status across durable resume reconciliation", () => {
  const live = {
    transferId: "out-live",
    fileName: "video.mp4",
    totalChunks: 6,
    receivedChunks: 3,
    complete: false,
    outgoing: true,
    status: "Sending 4–6 of 6…",
  };
  const snapshot = {
    transferId: "out-live",
    fileName: "video.mp4",
    totalChunks: 6,
    stagedChunks: 6,
    receivedChunks: 3,
    complete: false,
    outgoing: true,
  };

  const result = reconcileResumedTransfers([live], [], [snapshot], 1_000);

  assert.equal(result.items[0], live);
  assert.equal(live.status, "Sending 4–6 of 6…");
  assert.equal(live.paused, false);
  assert.deepEqual(live.pauseReasons, []);
});

test("a durable receiver pause renders as paused by peer and blocks auto-resume", () => {
  const snapshot = {
    transferId: "out-peer-paused",
    fileName: "album.zip",
    totalChunks: 4,
    stagedChunks: 4,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
    pausedByPeer: true,
  };

  const result = reconcileResumedTransfers([], [], [snapshot], 1_000);

  assert.equal(result.items[0].status, "Paused by your contact");
  assert.equal(result.items[0].pausedBy, "receiver");
  assert.deepEqual(result.items[0].pauseReasons, ["receiver"]);
  assert.deepEqual(result.outgoingToResume, []);
});

test("a live error pause unions with durable pause reasons instead of being discarded", () => {
  const live = {
    transferId: "out-errored",
    fileName: "deck.pdf",
    totalChunks: 2,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
    paused: true,
    pausedBy: "error",
    pauseReasons: ["error"],
    status: "Connection interrupted · Resume to retry",
  };
  const snapshot = {
    transferId: "out-errored",
    fileName: "deck.pdf",
    totalChunks: 2,
    stagedChunks: 2,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
    pausedByPeer: true,
  };

  const result = reconcileResumedTransfers([live], [], [snapshot], 1_000);

  assert.equal(result.items[0], live);
  assert.equal(live.paused, true);
  assert.equal(live.status, "Paused by your contact");
  assert.equal(live.pausedBy, "receiver");
  assert.deepEqual(new Set(live.pauseReasons), new Set(["error", "receiver"]));
  assert.deepEqual(result.outgoingToResume, []);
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

test("the same transfer token in each direction keeps separate canonical files", () => {
  const sent = sentOffer(false);
  const received = {
    ...sent,
    messageId: "received-file-offer",
    direction: "received",
  };
  const outgoing = transferFromPersistedOffer(sent);
  const incoming = { ...transferFromPersistedOffer(received), outgoing: false };

  const presentation = fileTransferPresentation(
    [sent, received],
    [outgoing, incoming],
  );

  assert.equal(presentation.byMessageId.get(sent.messageId), outgoing);
  assert.equal(presentation.byMessageId.get(received.messageId), incoming);
  assert.deepEqual(presentation.unlinked, []);
  assert.equal(
    canonicalTransferForAction([outgoing, incoming], incoming),
    incoming,
  );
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
  assert.equal(paused.status, "Paused by you and your contact");

  const [locallyResumed] = hydrateIncomingTransfers(
    [{ ...paused, paused: false, pauseReasons: undefined }],
    [paused],
    3_000,
  );
  assert.deepEqual(locallyResumed.pauseReasons, ["sender"]);
  assert.equal(locallyResumed.status, "Paused by your contact");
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

test("a final sender acknowledgement replaces stale live sending status", () => {
  const live = {
    ...transferFromPersistedOffer(sentOffer(false)),
    receivedChunks: 2,
    status: "Sending 3 of 3…",
  };

  const rendered = linkedTransfers([sentOffer(true)], [live]).get(
    "file-offer-file-1",
  );

  assert.equal(rendered.complete, true);
  assert.equal(rendered.receivedChunks, 3);
  assert.equal(rendered.status, "Delivered");
  assert.equal(live.complete, false);
});

test("an older sender offer never regresses live acknowledgement progress", () => {
  const message = sentOffer(false);
  message.payload.receivedChunks = 1;
  const live = {
    ...transferFromPersistedOffer(message),
    receivedChunks: 2,
    status: "Sending…",
  };

  assert.equal(linkedTransfers([message], [live]).get(message.messageId), live);
  assert.equal(live.receivedChunks, 2);
});

test("a persisted received offer mirrors the receiver's completion state", () => {
  const received = {
    ...sentOffer(true),
    messageId: "received-file-offer",
    direction: "received",
  };
  const transfer = transferFromPersistedOffer(received);
  assert.equal(transfer.complete, true);
  assert.equal(transfer.receivedChunks, 3);
  assert.equal(transfer.outgoing, false);
  assert.equal(transfer.status, "Received");
});

test("an incomplete received offer still waits for data", () => {
  const received = {
    ...sentOffer(false),
    messageId: "received-file-offer",
    direction: "received",
  };
  const transfer = transferFromPersistedOffer(received);
  assert.equal(transfer.complete, false);
  assert.equal(transfer.status, "Waiting for data…");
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
  const initial = linkedTransfers([received], []);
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
  const updated = linkedTransfers([received], [authoritative]);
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

  const linked = linkedTransfers([received], [removed]).get(received.messageId);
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

  const linked = linkedTransfers([message], [live]).get(message.messageId);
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
    linkedTransfers([message], [live]).get(message.messageId).caption,
    "Known safe caption",
  );
});

test("completed incoming snapshots clear stale local and peer pauses", () => {
  const [received] = hydrateIncomingTransfers(
    [
      {
        transferId: "received-complete",
        fileName: "file.bin",
        totalChunks: 2,
        receivedChunks: 2,
        complete: true,
      },
    ],
    [
      {
        transferId: "received-complete",
        fileName: "file.bin",
        totalChunks: 2,
        receivedChunks: 1,
        complete: false,
        paused: true,
        pauseReasons: ["sender", "receiver"],
      },
    ],
  );
  assert.equal(received.complete, true);
  assert.equal(received.paused, false);
  assert.deepEqual(received.pauseReasons, []);
  assert.equal(received.status, "Received");
});
