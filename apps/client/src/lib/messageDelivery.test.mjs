import assert from "node:assert/strict";
import test from "node:test";
import {
  createPendingChatMessage,
  deliveryFailureStatus,
  reconcileDeliveryMessages,
  updateDeliveryStatus,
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

test("history synchronization renders one bubble for duplicate image offers", () => {
  const first = {
    messageId: "file-offer-event",
    direction: "sent",
    receivedAt: "2026-08-30T12:00:00Z",
    fromDisplayName: "Alice",
    payload: {
      kind: "file_offer",
      transferId: "image-transfer-1",
      mimeType: "image/png",
      complete: false,
    },
  };
  const completed = {
    ...first,
    messageId: "file-offer-response",
    payload: { ...first.payload, complete: true },
  };

  const reconciled = reconcileDeliveryMessages([first, completed], []);

  assert.equal(reconciled.length, 1);
  assert.equal(reconciled[0].messageId, "file-offer-response");
  assert.equal(reconciled[0].payload.complete, true);
});

test("only definitive HTTP rejection is labeled not sent", () => {
  assert.equal(deliveryFailureStatus(400), "failed");
  assert.equal(deliveryFailureStatus(503), "unconfirmed");
  assert.equal(deliveryFailureStatus(), "unconfirmed");
});

test("sender delivery transitions replace the optimistic message immutably", () => {
  const original = [pending];
  const updated = updateDeliveryStatus(
    original,
    pending.messageId,
    "delivered",
  );

  assert.notEqual(updated, original);
  assert.notEqual(updated[0], pending);
  assert.equal(updated[0].deliveryStatus, "delivered");
  assert.equal(pending.deliveryStatus, "sending");
});
