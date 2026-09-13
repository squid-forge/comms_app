import type {
  ClientSettings,
  Message,
  MessagePayload,
  Transfer,
  WebSocketEvent,
} from "./types.js";
import {
  CHAT_TEXT_MAX_CHARS,
  sanitizeDisplayName,
  sanitizeFreeText,
} from "./sanitize.ts";
import { isRecord } from "./validation.ts";

function isClientSettings(value: unknown): value is ClientSettings {
  if (!isRecord(value) || !isRecord(value.peer) || !isRecord(value.storage))
    return false;
  return (
    typeof value.displayName === "string" &&
    typeof value.identityConfigured === "boolean" &&
    typeof value.peer.label === "string" &&
    typeof value.peer.relationshipId === "string" &&
    typeof value.peer.pairingId === "string" &&
    typeof value.peer.verified === "boolean" &&
    typeof value.storage.mode === "string" &&
    typeof value.storage.gpgRecipient === "string" &&
    Array.isArray(value.contacts)
  );
}

function isMessage(value: unknown): value is Message {
  if (!isRecord(value) || !isRecord(value.payload)) return false;
  return (
    typeof value.messageId === "string" &&
    typeof value.pairingId === "string" &&
    (value.direction === "sent" || value.direction === "received") &&
    typeof value.receivedAt === "string" &&
    typeof value.fromDisplayName === "string"
  );
}

function isTransfer(value: unknown): value is Transfer {
  if (!isRecord(value)) return false;
  return (
    typeof value.transferId === "string" &&
    typeof value.fileName === "string" &&
    Number.isInteger(value.totalChunks) &&
    Number.isInteger(value.receivedChunks) &&
    typeof value.complete === "boolean"
  );
}

export function sanitizeMessage(message: Message): Message {
  const source = message.payload;
  const payload: MessagePayload = { ...source };
  if (source.kind === "file_offer") {
    if (typeof source.fileName === "string") {
      payload.fileName =
        sanitizeDisplayName(source.fileName, 255) || "Shared file";
    }
    if (typeof source.caption === "string") {
      payload.caption = sanitizeFreeText(source.caption, 8000);
    }
  }
  if (source.kind === "chat" && typeof source.body === "string") {
    payload.body = sanitizeFreeText(source.body, CHAT_TEXT_MAX_CHARS);
  }
  return {
    ...message,
    fromDisplayName: sanitizeDisplayName(message.fromDisplayName) || "Peer",
    payload,
  };
}

export function sanitizeClientSettings(
  settings: ClientSettings,
): ClientSettings {
  return {
    ...settings,
    displayName: sanitizeDisplayName(settings.displayName) || "You",
    peer: {
      ...settings.peer,
      label: sanitizeDisplayName(settings.peer.label) || "Peer",
    },
  };
}

export function sanitizeTransfer(transfer: Transfer): Transfer {
  const sanitized: Transfer = {
    ...transfer,
    fileName: sanitizeDisplayName(transfer.fileName, 255) || "Shared file",
  };
  if (typeof transfer.caption === "string") {
    sanitized.caption = sanitizeFreeText(transfer.caption, 8000);
  }
  return sanitized;
}

export function parseClientEvent(value: unknown): WebSocketEvent | null {
  if (!isRecord(value) || typeof value.type !== "string") return null;
  switch (value.type) {
    case "settings":
      return isClientSettings(value.settings)
        ? {
            type: "settings",
            settings: sanitizeClientSettings(value.settings),
          }
        : null;
    case "peer_message":
      return isMessage(value.message) &&
        typeof value.pairingId === "string" &&
        value.message.pairingId === value.pairingId
        ? {
            type: "peer_message",
            pairingId: value.pairingId,
            message: sanitizeMessage(value.message),
          }
        : null;
    case "message_deleted":
      return isMessage(value.message) &&
        typeof value.pairingId === "string" &&
        value.message.pairingId === value.pairingId
        ? {
            type: "message_deleted",
            pairingId: value.pairingId,
            message: sanitizeMessage(value.message),
          }
        : null;
    case "file_transfer":
      return typeof value.pairingId === "string" &&
        isTransfer(value.transfer) &&
        value.direction === "incoming"
        ? {
            type: "file_transfer",
            pairingId: value.pairingId,
            transfer: sanitizeTransfer(value.transfer),
            direction: "incoming",
          }
        : null;
    case "conversation_cleared":
      return typeof value.pairingId === "string"
        ? { type: "conversation_cleared", pairingId: value.pairingId }
        : null;
    case "resync_required":
      return { type: "resync_required" };
    default:
      return null;
  }
}

export function eventMatchesPairing(
  event: WebSocketEvent,
  activePairingId: string,
): boolean {
  return !("pairingId" in event) || event.pairingId === activePairingId;
}
