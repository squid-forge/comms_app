import assert from "node:assert/strict";
import test from "node:test";
import {
  findReplyTarget,
  messageDomId,
  replyReference,
  replyPreview,
} from "./replyState.ts";

const messages = [
  {
    messageId: "msg_1",
    direction: "received",
    receivedAt: "2026-07-27T10:00:00Z",
    fromDisplayName: "Peer",
    payload: { kind: "chat", body: "  A message\nwith spacing  " },
  },
  {
    messageId: "file-offer-file_1",
    direction: "sent",
    receivedAt: "2026-07-27T10:01:00Z",
    fromDisplayName: "Me",
    payload: {
      kind: "file_offer",
      transferId: "file_1",
      fileName: "notes.pdf",
      caption: "Read this first",
    },
  },
];

test("reply targets resolve by the stable shared message id", () => {
  assert.equal(findReplyTarget(messages, "msg_1"), messages[0]);
  assert.equal(findReplyTarget(messages, "file_1"), messages[1]);
  assert.equal(findReplyTarget(messages, "missing"), null);
});

test("file replies use the transfer id shared by both devices", () => {
  assert.equal(replyReference(messages[0]), "msg_1");
  assert.equal(replyReference(messages[1]), "file_1");
  assert.notEqual(replyReference(messages[1]), messages[1].messageId);
});

test("reply previews normalize chat and file summaries", () => {
  assert.deepEqual(replyPreview(messages[0]), {
    messageId: "msg_1",
    author: "Peer",
    text: "A message with spacing",
    available: true,
  });
  assert.equal(replyPreview(messages[1]).text, "Read this first");
  assert.equal(replyPreview(null, "gone").available, false);
});

test("message ids map to deterministic DOM targets", () => {
  assert.equal(
    messageDomId("file-offer-file_1"),
    "conversation-message-file-offer-file_1",
  );
});
