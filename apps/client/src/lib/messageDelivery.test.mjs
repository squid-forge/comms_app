import assert from "node:assert/strict";
import test from "node:test";
import {
  createPendingChatMessage,
  deliveryFailureStatus,
  reconcileDeliveryMessages,
  withoutAcknowledgedPending,
} from "./messageDelivery.ts";

const pending = createPendingChatMessage(
  "hello",
  "",
  "Alice",
  "client-message-1",
);
const delivered = {
  ...pending,
  messageId: "envelope-1",
  deliveryStatus: undefined,
};

test("a peer acknowledgement replaces its correlated optimistic message", () => {
  assert.deepEqual(withoutAcknowledgedPending([pending], delivered), []);
  const reconciled = reconcileDeliveryMessages([delivered], [pending]);
  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].messageId, "envelope-1");
  assert.equal(reconciled[0].deliveryStatus, "delivered");
});

test("unrelated pending messages survive synchronization", () => {
  const other = createPendingChatMessage(
    "other",
    "",
    "Alice",
    "client-message-2",
  );
  const reconciled = reconcileDeliveryMessages([delivered], [other]);
  assert.deepEqual(
    reconciled.map((message) => message.messageId),
    ["envelope-1", "pending-client-message-2"],
  );
});

test("only definitive HTTP rejection is labeled not sent", () => {
  assert.equal(deliveryFailureStatus(400), "failed");
  assert.equal(deliveryFailureStatus(503), "unconfirmed");
  assert.equal(deliveryFailureStatus(), "unconfirmed");
});
