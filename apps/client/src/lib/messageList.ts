import type { Message } from "./types";

/** Return a new message list without the entry matching `messageId`. */
export function withoutMessage(
  messages: Message[],
  messageId: string,
): Message[] {
  return messages.filter((message) => message.messageId !== messageId);
}
