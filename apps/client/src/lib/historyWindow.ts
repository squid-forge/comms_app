import type { Message } from "./types";
import { isRecord } from "./validation.ts";

export interface HistoryWindow {
  nearLimit: boolean;
  trimmed: boolean;
  oldestMessageId: string | null;
  canSaveCheckpoint: boolean;
}

export function parseHistoryWindow(value: unknown): HistoryWindow | undefined {
  if (
    !isRecord(value) ||
    typeof value.nearLimit !== "boolean" ||
    typeof value.trimmed !== "boolean" ||
    typeof value.canSaveCheckpoint !== "boolean" ||
    (typeof value.oldestMessageId !== "string" &&
      value.oldestMessageId !== null)
  )
    return undefined;
  return {
    nearLimit: value.nearLimit,
    trimmed: value.trimmed,
    oldestMessageId: value.oldestMessageId,
    canSaveCheckpoint: value.canSaveCheckpoint,
  };
}

export function applyHistoryBoundary(
  messages: Message[],
  history: HistoryWindow,
): Message[] {
  if (!history.trimmed || !history.oldestMessageId) return messages;
  const first = messages.findIndex(
    (message) => message.messageId === history.oldestMessageId,
  );
  if (first <= 0) return messages;
  return messages.filter(
    (message, index) =>
      index >= first ||
      (message.direction === "sent" &&
        message.messageId.startsWith("pending-")),
  );
}
