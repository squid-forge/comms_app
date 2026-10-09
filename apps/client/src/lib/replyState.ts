import type { Message } from "./types";
import { sanitizeDisplayName, sanitizeFreeText } from "./sanitize.ts";

export interface ReplyPreview {
  messageId: string;
  author: string;
  text: string;
  available: boolean;
}

export function findReplyTarget(
  messages: Message[],
  messageId: string | undefined,
): Message | null {
  if (!messageId) return null;
  return (
    messages.find(
      (message) =>
        message.messageId === messageId ||
        (message.payload.kind === "file_offer" &&
          message.payload.transferId === messageId),
    ) ?? null
  );
}

export function replyReference(message: Message): string {
  return message.payload.kind === "file_offer" && message.payload.transferId
    ? message.payload.transferId
    : message.messageId;
}

export function replyPreview(
  message: Message | null,
  fallbackMessageId = "",
): ReplyPreview {
  if (!message) {
    return {
      messageId: fallbackMessageId,
      author: "Original message",
      text: "This message is no longer available.",
      available: false,
    };
  }
  const raw =
    message.payload.kind === "file_offer"
      ? message.payload.caption || message.payload.fileName || "Shared file"
      : message.payload.body || "Message";
  const text = sanitizeFreeText(raw, 140).replaceAll(/\s+/g, " ").trim();
  return {
    messageId: message.messageId,
    author: sanitizeDisplayName(message.fromDisplayName) || "Contact",
    text: truncate(text || "Message", 140),
    available: true,
  };
}

export function messageDomId(messageId: string): string {
  return `conversation-message-${messageId}`;
}

function truncate(value: string, maxLength: number): string {
  return value.length <= maxLength
    ? value
    : `${value.slice(0, maxLength - 1)}…`;
}
