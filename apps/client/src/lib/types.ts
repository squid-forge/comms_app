import type { Contact } from "./contacts";
import type { SecureCommsPeerPayloadProtocol } from "./generated/protocol";
import type { FileConsentStatus } from "./fileConsent";

type PeerPayloadKind = SecureCommsPeerPayloadProtocol["kind"];

export type Notice = {
  message: string;
  level: "info" | "ok" | "error";
} | null;

export interface MessagePayload {
  kind?: PeerPayloadKind;
  body?: string;
  replyTo?: string;
  clientMessageId?: string;
  clientTransferId?: string;
  transferId?: string;
  fileName?: string;
  mimeType?: string;
  caption?: string;
  contentSha256?: string;
  totalChunks?: number;
  receivedChunks?: number;
  size?: number;
  complete?: boolean;
  receiveConsent?: FileConsentStatus;
  [key: string]: unknown;
}

export interface Message {
  messageId: string;
  pairingId?: string;
  direction: "sent" | "received";
  receivedAt: string;
  fromDisplayName: string;
  payload: MessagePayload;
  deliveryStatus?: "sending" | "delivered" | "failed" | "unconfirmed";
}

export interface Transfer {
  storageMode?: string;
  awaitingConsent?: boolean;
  transferId: string;
  clientTransferId?: string;
  fileName: string;
  totalChunks: number;
  receivedChunks: number;
  stagedChunks?: number;
  complete: boolean;
  removed?: boolean;
  path?: string;
  savedPath?: string;
  outgoing?: boolean;
  previewUrl?: string;
  previewAvailable?: boolean;
  downloadUrl?: string;
  previewBytes?: number;
  mimeType?: string;
  caption?: string;
  contentSha256?: string;
  status?: string;
  totalBytes?: number;
  inFlightEnd?: number;
  observedAt?: number;
  paused?: boolean;
  pausedBy?: "sender" | "receiver" | "error";
  pausedByPeer?: boolean;
  pauseReasons?: FilePauseReason[];
  etaSampleAt?: number;
  etaSampleChunks?: number;
  chunksPerSecond?: number;
  etaSeconds?: number;
}

export type FilePauseReason = "sender" | "receiver" | "error";

interface PeerSettings {
  label: string;
  relationshipId: string;
  pairingId: string;
  verified: boolean;
  /** Protocol capabilities the peer advertised; null when unknown (older app). */
  peerCapabilities?: string[] | null;
}

interface StorageSettings {
  mode: string;
  gpgRecipient: string;
}

export interface ClientSettings {
  displayName: string;
  identityConfigured: boolean;
  peer: PeerSettings;
  storage: StorageSettings;
  contacts: Contact[];
}

export interface FileProtocolConfig {
  chunkBytes: number;
  batchChunks: number;
}

export interface MediaQualityConfig {
  quality: string;
  resolution: string;
  width: number;
  height: number;
  fps: number;
  videoBitrate: number;
  audioBitrate: number;
}

interface MediaProtocolConfig {
  packetBytes: number;
  batchPackets: number;
  recorderSliceMs: number;
  maxPendingBlobs: number;
  maxPartialPackets: number;
  maxRemoteQueue: number;
  qualities: MediaQualityConfig[];
}

export interface ProtocolConfig {
  file: FileProtocolConfig;
  media: MediaProtocolConfig;
}

export interface Context {
  settings: ClientSettings;
  protocol: ProtocolConfig;
}

interface IncomingCall {
  /** Unanswered presentation request id; answers are routed per caller. */
  sessionId: string;
  /** Pairing of the caller so several users can ring at once. */
  pairingId?: string;
  /** Display name resolved from the local contacts when known. */
  callerName?: string;
}

export interface MediaView {
  callState: string;
  /** Every request still ringing, one entry per caller. */
  incoming?: IncomingCall[] | null;
  localStream?: MediaStream | null;
  remoteReady?: boolean;
  screenEnabled?: boolean;
  cameraEnabled?: boolean;
  micEnabled?: boolean;
  systemAudioEnabled?: boolean;
  quality?: string;
  remoteScreenEnabled?: boolean;
  remoteCameraEnabled?: boolean;
  remoteMicEnabled?: boolean;
  remoteSystemAudioEnabled?: boolean;
  remoteQuality?: string;
  /** Human-readable label of the active streaming path. */
  pathLabel?: string;
  /** Quality of the active streaming path for badge styling. */
  pathQuality?: "good" | "fair" | "poor" | "unknown";
  /** The peer's reported transport, mirrored from their media state. */
  remoteConnection?: string;
  lastError?: string;
}

export interface MediaStateSnapshot {
  active: boolean;
  sessionId?: string;
  callState: string;
  accepted: boolean;
  localPublishing: boolean;
  remotePublishing: boolean;
  localMediaEpoch: number;
  remoteMediaEpoch: number;
  owner: boolean;
  /** Unanswered presentation requests, one entry per caller. */
  incoming: { sessionId: string; pairingId?: string }[];
}

export interface FileSendProgress {
  transferId: string;
  phase?: "awaitingConsent" | "staging" | "delivering";
  stagedChunks?: number;
  active: boolean;
  sent: number;
  total: number;
  inFlightEnd: number;
  lastError: string;
  paused: boolean;
  pausedBy: "sender" | "receiver" | "error" | "";
  pauseReasons: FilePauseReason[];
}

export interface FileSendResult {
  transferId: string;
  totalChunks: number;
  offerMessage: Message | null;
  persistenceWarning?: string;
}

export interface ShareOptions {
  screen: boolean;
  camera: boolean;
  microphone: boolean;
  systemAudio: boolean;
  quality: string;
  /** Streaming transport; WebRTC falls back to the app stream automatically. */
  protocol?: "app" | "webrtc";
}

export interface CaptureCapabilities {
  screen: boolean;
  camera: boolean;
  microphone: boolean;
  systemAudio: boolean;
}

interface PlatformStorage {
  directoryScoped: boolean;
  configured: boolean;
  label: string;
}

export interface PlatformInfo {
  runtime: "tauri" | "browser";
  os: string;
  family: string;
  storage: PlatformStorage;
  capture: CaptureCapabilities;
}

export type WebSocketEvent =
  | { type: "settings"; settings: ClientSettings }
  | {
      type: "peer_message" | "message_deleted";
      pairingId: string;
      message: Message;
      history?: import("./historyWindow").HistoryWindow;
    }
  | {
      type: "file_transfer";
      pairingId: string;
      transfer: Transfer;
      direction: "incoming";
    }
  | { type: "conversation_cleared"; pairingId: string }
  | { type: "resync_required" };
