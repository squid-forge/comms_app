import type { Message } from "./types";

function fileOfferTransferId(message: Message): string {
  return message.payload.kind === "file_offer" &&
    typeof message.payload.transferId === "string"
    ? message.payload.transferId
    : "";
}

export function logicalMessageIndex(
  messages: Message[],
  candidate: Message,
): number {
  const transferId = fileOfferTransferId(candidate);
  return messages.findIndex(
    (message) =>
      message.messageId === candidate.messageId ||
      (Boolean(transferId) &&
        message.direction === candidate.direction &&
        fileOfferTransferId(message) === transferId),
  );
}

/**
 * Replace the existing logical message in place. File offers use their stable
 * transfer ID because an HTTP response and a live event can carry different
 * envelope IDs for the same sender-side attachment.
 */
export function upsertConversationMessage(
  messages: Message[],
  next: Message,
): Message[] {
  const existing = logicalMessageIndex(messages, next);
  if (existing < 0) return [...messages, next];
  return messages
    .filter(
      (message, index) =>
        index === existing || logicalMessageIndex([message], next) < 0,
    )
    .map((message, index) => (index === existing ? next : message));
}

export function deduplicateConversationMessages(
  messages: Message[],
): Message[] {
  return messages.reduce(upsertConversationMessage, [] as Message[]);
}

/** Return a new message list without the entry matching `messageId`. */
export function withoutMessage(
  messages: Message[],
  messageId: string,
): Message[] {
  return messages.filter((message) => message.messageId !== messageId);
}
