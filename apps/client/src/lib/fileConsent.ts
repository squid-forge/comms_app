import type { Message } from "./types";

export type FileReceiveChoice =
  "sessionMemory" | "encryptedCache" | "selectedDestination" | "decline";
export type FileConsentStatus = "pending" | "accepted" | "declined";

export interface FileReceiveDecision {
  offerId: string;
  commitment: { transferId: string; contentSha256: string; size: number };
  choice: FileReceiveChoice;
}

export function incomingConsentOffer(message: Message | null) {
  if (
    message?.direction !== "received" ||
    message.payload.kind !== "file_offer"
  )
    return;
  const { transferId, contentSha256, size } = message.payload;
  if (
    !transferId?.startsWith("file_consent_") ||
    !contentSha256 ||
    !/^[0-9a-f]{64}$/u.test(contentSha256) ||
    typeof size !== "number" ||
    !Number.isSafeInteger(size) ||
    size <= 0
  )
    return;
  return {
    offerId: message.messageId,
    commitment: { transferId, contentSha256, size },
  };
}
