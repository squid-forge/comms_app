// Generated from schemas/protocol.schema.json. Do not edit by hand.

export type SecureCommsPeerPayloadProtocol =
  | Chat
  | ChatDelete
  | ConversationClear
  | FileDelete
  | FileNote
  | FileOffer
  | FileChunk
  | FileChunkBatch
  | FileTransferControl
  | FileTransferStatus
  | FileStatusQuery
  | FileConsentQuery
  | ContactStatusQuery
  | PqOffer
  | MediaControlPayload
  | MediaPacketPayload
  | MediaPacketBatchPayload;
export type FileOffer = FileMetadata & {
  kind: "file_offer";
  transferId?: unknown;
  fileName?: unknown;
  mimeType?: unknown;
  caption?: unknown;
  contentSha256?: unknown;
  totalChunks?: unknown;
  /**
   * Exact byte commitment for a consent-required offer
   */
  size?: number;
  clientTransferId?: string;
};
export type FileChunk = FileMetadata & {
  kind: "file_chunk";
  transferId?: unknown;
  fileName?: unknown;
  mimeType?: unknown;
  caption?: unknown;
  contentSha256?: unknown;
  totalChunks?: unknown;
  index: number;
  dataBase64: string;
};
export type FileChunkInput = FileMetadata & {
  transferId?: unknown;
  fileName?: unknown;
  mimeType?: unknown;
  caption?: unknown;
  contentSha256?: unknown;
  totalChunks?: unknown;
  index: number;
  dataBase64: string;
};
export type MediaControl = {
  version: 1;
  sessionId: string;
  stream: "control";
  event:
    | "invite"
    | "accept"
    | "decline"
    | "start"
    | "stop"
    | "state"
    | "hangup"
    | "error"
    | "caption"
    | "signal";
  state?: MediaState | null;
  error?: string | null;
  caption?: MediaCaption | null;
  signal?: MediaSignal | null;
};

export interface Chat {
  kind: "chat";
  body: string;
  /**
   * Shared chat envelope id or file transfer id
   */
  replyTo?: string;
  /**
   * Sender-generated id for reconciling local delivery acknowledgements
   */
  clientMessageId?: string;
}
export interface ChatDelete {
  kind: "chat_delete";
  messageId: string;
}
export interface ConversationClear {
  kind: "conversation_clear";
}
export interface FileDelete {
  kind: "file_delete";
  transferId: string;
}
export interface FileNote {
  kind: "file_note";
  transferId: string;
  note: string;
}
export interface FileMetadata {
  transferId: string;
  fileName: string;
  mimeType: string;
  caption: string;
  contentSha256: string;
  totalChunks: number;
}
export interface FileChunkBatch {
  kind: "file_chunk_batch";
  /**
   * @minItems 1
   * @maxItems 2
   */
  chunks: [FileChunkInput] | [FileChunkInput, FileChunkInput];
}
export interface FileTransferControl {
  kind: "file_transfer_control";
  transferId: string;
  paused: boolean;
}
export interface FileTransferStatus {
  kind: "file_transfer_status";
  transferId: string;
  contentSha256: string;
  totalChunks: number;
  receivedChunks: number;
  complete: true;
}
export interface FileStatusQuery {
  kind: "file_status_query";
  /**
   * Sender-recovery query for the receiver's durable transfer status
   */
  transferId: string;
}
export interface FileConsentQuery {
  kind: "file_consent_query";
  transferId: string;
  contentSha256: string;
  size: number;
}
export interface ContactStatusQuery {
  kind: "contact_status_query";
  nonce: string;
}
export interface PqOffer {
  kind: "pq_offer";
  /**
   * Identifier of one post-quantum upgrade attempt; retries reuse it
   */
  offerId: string;
  /**
   * Base64url ML-KEM-768 offer public key (FIPS 203)
   */
  kemPublicKey: string;
}
export interface MediaControlPayload {
  kind: "iroh_media_control";
  control: MediaControl;
}
export interface MediaState {
  mediaEpoch?: number;
  video: MediaVideoState;
  audio: MediaAudioState;
  connection: "direct" | "relay" | "disconnected" | "unknown";
}
export interface MediaVideoState {
  codec: "vp8" | "jpeg";
  targetFps: number;
  resolution: "480p" | "720p";
  mergeMode:
    "screenCamera" | "sideBySide" | "screenOnly" | "cameraOnly" | "audioOnly";
  quality: "low" | "balanced" | "high";
  feeds: MediaVideoFeeds;
  webcam?: MediaWebcamOverlay | null;
}
export interface MediaVideoFeeds {
  screen: boolean;
  camera: boolean;
}
export interface MediaWebcamOverlay {
  enabled: boolean;
  position: "topLeft" | "topRight" | "bottomLeft" | "bottomRight";
  sizePercent: number;
}
export interface MediaAudioState {
  codec: "opus";
  microphoneEnabled: boolean;
  systemAudioEnabled: boolean;
  muxed: boolean;
}
export interface MediaCaption {
  sequence: number;
  text: string;
  language?: string;
}
export interface MediaSignal {
  kind: "offer" | "answer" | "candidate";
  sdp?: string;
  candidate?: string;
  sdpMid?: string;
  sdpMLineIndex?: number;
}
export interface MediaPacketPayload {
  kind: "iroh_media_packet";
  packet: MediaPacket;
}
export interface MediaPacket {
  version: 1;
  sessionId: string;
  mediaEpoch: number;
  stream: "muxed" | "video" | "audio";
  packetId: string;
  sequence: number;
  chunkIndex: number;
  chunkCount: number;
  timestampMs: number;
  durationMs: number;
  mimeType: string;
  standalone: boolean;
  dataBase64: string;
}
export interface MediaPacketBatchPayload {
  kind: "iroh_media_packet_batch";
  /**
   * @minItems 1
   * @maxItems 16
   */
  packets:
    | [MediaPacket]
    | [MediaPacket, MediaPacket]
    | [MediaPacket, MediaPacket, MediaPacket]
    | [MediaPacket, MediaPacket, MediaPacket, MediaPacket]
    | [MediaPacket, MediaPacket, MediaPacket, MediaPacket, MediaPacket]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ]
    | [
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
        MediaPacket,
      ];
}
