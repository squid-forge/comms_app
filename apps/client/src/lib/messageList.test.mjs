import assert from "node:assert/strict";
import test from "node:test";
import { withoutMessage } from "./messageList.ts";

test("withoutMessage removes the matching entry and keeps the rest in order", () => {
  const messages = [
    { messageId: "a", direction: "sent", receivedAt: "", fromDisplayName: "", payload: { kind: "chat" } },
    { messageId: "b", direction: "received", receivedAt: "", fromDisplayName: "", payload: { kind: "chat" } },
    { messageId: "c", direction: "sent", receivedAt: "", fromDisplayName: "", payload: { kind: "chat" } },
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
    { messageId: "a", direction: "sent", receivedAt: "", fromDisplayName: "", payload: { kind: "chat" } },
  ];
  assert.equal(withoutMessage(messages, "missing").length, 1);
});
