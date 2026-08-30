import assert from "node:assert/strict";
import test from "node:test";
import {
  deduplicateConversationMessages,
  upsertConversationMessage,
  withoutMessage,
} from "./messageList.ts";

function fileOffer(messageId, transferId, complete = false) {
  return {
    messageId,
    direction: "sent",
    receivedAt: "2026-08-30T12:00:00Z",
    fromDisplayName: "Sender",
    payload: { kind: "file_offer", transferId, complete },
  };
}

test("file delivery updates replace a sender bubble by transfer identity", () => {
  const initial = fileOffer("offer-live-event", "image-1");
  const completed = fileOffer("offer-http-response", "image-1", true);

  const messages = upsertConversationMessage([initial], completed);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].messageId, "offer-http-response");
  assert.equal(messages[0].payload.complete, true);
});

test("synchronized duplicate file offers collapse to their newest update", () => {
  const messages = deduplicateConversationMessages([
    fileOffer("offer-original", "image-1"),
    fileOffer("another-file", "image-2"),
    fileOffer("offer-complete", "image-1", true),
  ]);

  assert.deepEqual(
    messages.map((message) => message.messageId),
    ["offer-complete", "another-file"],
  );
});

test("opposite-direction files keep separate bubbles on transfer-id collision", () => {
  const outgoing = fileOffer("outgoing", "shared-transfer-id");
  const incoming = {
    ...fileOffer("incoming", "shared-transfer-id"),
    direction: "received",
  };

  const messages = deduplicateConversationMessages([outgoing, incoming]);

  assert.deepEqual(
    messages.map((message) => message.messageId),
    ["outgoing", "incoming"],
  );
});

test("withoutMessage removes the matching entry and keeps the rest in order", () => {
  const messages = [
    {
      messageId: "a",
      direction: "sent",
      receivedAt: "",
      fromDisplayName: "",
      payload: { kind: "chat" },
    },
    {
      messageId: "b",
      direction: "received",
      receivedAt: "",
      fromDisplayName: "",
      payload: { kind: "chat" },
    },
    {
      messageId: "c",
      direction: "sent",
      receivedAt: "",
      fromDisplayName: "",
      payload: { kind: "chat" },
    },
  ];
  const result = withoutMessage(messages, "b");
  assert.deepEqual(
    result.map((message) => message.messageId),
    ["a", "c"],
  );
  // The original list is not mutated.
  assert.equal(messages.length, 3);
});

test("withoutMessage returns the list unchanged when nothing matches", () => {
  const messages = [
    {
      messageId: "a",
      direction: "sent",
      receivedAt: "",
      fromDisplayName: "",
      payload: { kind: "chat" },
    },
  ];
  assert.equal(withoutMessage(messages, "missing").length, 1);
});
