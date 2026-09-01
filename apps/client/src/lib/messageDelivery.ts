import type { Message } from "./types.js";
import { deduplicateConversationMessages } from "./messageList.ts";

const LOCAL_DELIVERY_STATES = new Set(["sending", "failed", "unconfirmed"]);

export function createPendingChatMessage(
  body: string,
  replyTo: string,
  fromDisplayName: string,
  clientMessageId: string,
): Message {
  return {
    messageId: `pending-${clientMessageId}`,
    direction: "sent",
    receivedAt: new Date().toISOString(),
    fromDisplayName,
    payload: {
      kind: "chat",
      body,
      clientMessageId,
      ...(replyTo ? { replyTo } : {}),
    },
    deliveryStatus: "sending",
  };
}

export function withoutAcknowledgedPending(
  messages: Message[],
  acknowledgement: Message,
): Message[] {
  const clientMessageId = acknowledgement.payload.clientMessageId;
  if (!clientMessageId) return messages;
  return messages.filter(
    (message) =>
      message.payload.clientMessageId !== clientMessageId ||
      !LOCAL_DELIVERY_STATES.has(message.deliveryStatus || ""),
  );
}

export function updateDeliveryStatus(
  messages: Message[],
  messageId: string,
  deliveryStatus: NonNullable<Message["deliveryStatus"]>,
): Message[] {
  let changed = false;
  const updated = messages.map((message) => {
    if (
      message.messageId !== messageId ||
      message.deliveryStatus === deliveryStatus
    )
      return message;
    changed = true;
    return { ...message, deliveryStatus };
  });
  return changed ? updated : messages;
}

export function reconcileDeliveryMessages(
  synchronized: Message[],
  local: Message[],
): Message[] {
  const delivered = synchronized.map((message) =>
    message.direction === "sent" && message.payload.kind === "chat"
      ? { ...message, deliveryStatus: "delivered" as const }
      : message,
  );
  const synchronizedClientIds = new Set(
    delivered.map((message) => message.payload.clientMessageId).filter(Boolean),
  );
  const pending = local.filter(
    (message) =>
      LOCAL_DELIVERY_STATES.has(message.deliveryStatus || "") &&
      !synchronizedClientIds.has(message.payload.clientMessageId),
  );
  return deduplicateConversationMessages([...delivered, ...pending]).slice(
    -100,
  );
}

export function deliveryFailureStatus(
  status?: number,
): "failed" | "unconfirmed" {
  return typeof status === "number" && status < 500 ? "failed" : "unconfirmed";
}
