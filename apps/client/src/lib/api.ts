import { monotonicNow } from "./monotonicClock.ts";
import type {
  Context,
  FileProtocolConfig,
  MediaStateSnapshot,
  Message,
  Transfer,
} from "./types";
import type { Contact } from "./contacts";
import {
  sanitizeClientSettings,
  sanitizeMessage,
  sanitizeTransfer,
} from "./clientEvents.ts";
import { sanitizeDisplayName } from "./sanitize.ts";
import { sessionProof } from "./sessionProof.ts";
import { isRecord } from "./validation.ts";

const CLIENT_INSTANCE_KEY = "secure-comms-client-instance";
const CLIENT_INSTANCE_CHANNEL = "secure-comms-client-instances";
let clientInstancePromise: Promise<string> | null = null;
const clientInstanceChannels: BroadcastChannel[] = [];

export class ClientRequestError extends Error {
  diagnosticDetail: string;
  status?: number;

  constructor(message: string, diagnosticDetail: string, status?: number) {
    super(message);
    this.name = "ClientRequestError";
    this.diagnosticDetail = diagnosticDetail;
    if (status !== undefined) this.status = status;
  }
}

export interface ApiRequestMetric {
  path: string;
  method: string;
  durationMs: number;
  uploadBytes: number;
  peerDelivery: boolean;
  ok: boolean;
}

const requestMetricObservers = new Set<(metric: ApiRequestMetric) => void>();

export function observeApiRequests(
  observer: (metric: ApiRequestMetric) => void,
): () => void {
  requestMetricObservers.add(observer);
  return () => requestMetricObservers.delete(observer);
}

export function userMessageForRequestFailure({
  path,
  status,
  serverMessage = "",
  timedOut = false,
  networkFailure = false,
}: {
  path: string;
  status?: number;
  serverMessage?: string;
  timedOut?: boolean;
  networkFailure?: boolean;
}) {
  const peerAction =
    /messages|conversation|client\/files|files\/chunks|media-control|media-packets/.test(
      path,
    );
  const normalized = serverMessage.toLowerCase();
  if (timedOut) {
    return peerAction
      ? "The contact did not respond in time. Check the conversation before retrying to avoid a duplicate action."
      : "The app did not respond in time. Retry the connection.";
  }
  if (networkFailure) {
    return "The app connection is unavailable. Retry the connection or restart Secure Comms.";
  }
  if (status === 401) {
    return "Your session is no longer valid. Retry the connection to start a fresh session.";
  }
  if (normalized.includes("verify the active peer")) {
    return "Open Contacts and verify this contact's identity before continuing.";
  }
  if (
    status === 503 ||
    normalized.includes("failed to contact peer") ||
    normalized.includes("peer rejected") ||
    normalized.includes("peer capsule")
  ) {
    return "The contact is unavailable. Check that both devices are online and the contact is verified.";
  }
  if (status === 403) {
    return "Your connection is no longer authorized. Retry the connection or restart Secure Comms.";
  }
  if (
    normalized.includes("unsupported") ||
    normalized.includes("incompatible")
  ) {
    return "The contact's app version does not support this action.";
  }
  if (
    normalized.includes("configure a peer") ||
    normalized.includes("save a trusted peer")
  ) {
    return "Open Contacts and add a contact before using this action.";
  }
  if (normalized.includes("gpg recipient")) {
    return "Encrypted saving is not configured for this app.";
  }
  if (normalized.includes("receive cache quota")) {
    return "Received-file storage is full. Remove completed local copies and try again.";
  }
  if (
    normalized.includes("another client window") ||
    normalized.includes("another client")
  ) {
    return "This presentation or transfer is active in another Secure Comms window.";
  }
  if (
    status === 400 &&
    path.includes("peer-link") &&
    normalized.includes("own handshake link")
  ) {
    return "This pairing link belongs to your app. Use the link from your contact's app.";
  }
  if (status === 400 && path.includes("peer-link")) {
    return "The pairing link is invalid or expired. Ask your contact for a new link.";
  }
  if (status === 400 && path.includes("identity")) {
    return "Enter a valid display name and try again.";
  }
  if (status === 400 && path.includes("media")) {
    return "This action is unavailable at this stage of the presentation.";
  }
  if (status === 400 && path.includes("files")) {
    return "The file action could not be completed. Check the file and try again.";
  }
  if (status === 507) {
    return "The file could not be prepared. Free storage space, check the save folder, then resume.";
  }
  if (status !== undefined && status >= 500) {
    return "The app could not complete the request. Try again or restart Secure Comms.";
  }
  if (status === 400) {
    return "This action could not be completed. Refresh the app and try again.";
  }
  return status
    ? `The request could not be completed (${status}).`
    : "The request could not be completed.";
}

function clientInstanceId() {
  if (clientInstancePromise) return clientInstancePromise;
  clientInstancePromise = claimClientInstanceId();
  return clientInstancePromise;
}

async function claimClientInstanceId() {
  let id = "";
  try {
    const saved = sessionStorage.getItem(CLIENT_INSTANCE_KEY);
    if (saved && /^[A-Za-z0-9_-]{1,96}$/.test(saved)) id = saved;
  } catch {
    // A per-page identifier still gives the backend a safe ownership boundary.
  }
  if (!id) id = randomClientInstanceId();

  // sessionStorage survives refresh, but browsers may copy it into a duplicated
  // tab. Claim the value across live tabs so only the refreshed owner can clear
  // its vanished MediaStream.
  if (typeof BroadcastChannel === "function") {
    try {
      const channel = new BroadcastChannel(CLIENT_INSTANCE_CHANNEL);
      const probeId = randomClientInstanceId();
      let occupied = false;
      channel.addEventListener("message", (event) => {
        const data: unknown = event.data;
        if (!isRecord(data)) return;
        if (
          data.type === "probe" &&
          data.id === id &&
          typeof data.probeId === "string"
        ) {
          channel.postMessage({ type: "occupied", probeId: data.probeId });
        }
        if (data.type === "occupied" && data.probeId === probeId) {
          occupied = true;
        }
      });
      channel.postMessage({ type: "probe", id, probeId });
      await new Promise((resolve) => window.setTimeout(resolve, 40));
      if (occupied) id = randomClientInstanceId();
      clientInstanceChannels.push(channel);
    } catch {
      // The session-scoped identifier remains usable when channels are disabled.
    }
  }

  try {
    sessionStorage.setItem(CLIENT_INSTANCE_KEY, id);
  } catch {
    // Hardened webviews may disable session storage.
  }
  return id;
}

function randomClientInstanceId() {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `browser-${Date.now()}-${crypto.getRandomValues(new Uint32Array(2)).join("-")}`;
}

export function isLocalApiPath(path: string) {
  if (
    !path.startsWith("/api/") ||
    path.startsWith("//") ||
    path.includes("\\") ||
    path.includes("#") ||
    containsPathControlCharacters(path)
  )
    return false;

  // URL parsing removes literal and percent-encoded dot segments before
  // fetch sends a request. Validate the normalized path too, otherwise a value
  // that looks like `/api/...` here could reach a non-API route on the backend.
  try {
    const normalized = new URL(path, "http://127.0.0.1");
    return (
      normalized.origin === "http://127.0.0.1" &&
      normalized.pathname.startsWith("/api/")
    );
  } catch {
    return false;
  }
}

/**
 * Reject the full set of control and separator code points that could smuggle
 * data past a naive printable check: C0 controls (U+0000-U+001F), DEL and the
 * C1 range (U+007F-U+009F, including NEL/RI), plus Unicode line/paragraph
 * separators (U+2028, U+2029). Bidi format characters are left to the display
 * sanitizer; they are percent-encoded by the URL parser and cannot reshape the
 * route here.
 */
function containsPathControlCharacters(path: string): boolean {
  for (const character of path) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (
      codePoint <= 0x1f ||
      (codePoint >= 0x7f && codePoint <= 0x9f) ||
      codePoint === 0x2028 ||
      codePoint === 0x2029
    )
      return true;
  }
  return false;
}

async function request<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
  timeoutMs = 30_000,
): Promise<T> {
  if (!isLocalApiPath(path)) {
    throw new ClientRequestError(
      "The app blocked an invalid local-service request.",
      `Blocked non-local API path: ${JSON.stringify(path)}`,
    );
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = monotonicNow();
  const peerDelivery = isPeerDeliveryPath(path);
  let uploadBytes = 0;
  let metricEmitted = false;
  try {
    const instanceId = await clientInstanceId();
    const proof = sessionProof();
    const binary = body instanceof Blob;
    const encodedBody = binary
      ? body
      : body === undefined
        ? undefined
        : JSON.stringify(body);
    uploadBytes =
      encodedBody instanceof Blob
        ? encodedBody.size
        : encodedBody
          ? utf8Bytes(encodedBody)
          : 0;
    const requestInit: RequestInit = {
      method,
      credentials: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
      headers: {
        "x-secure-comms-client-instance": instanceId,
        ...(proof ? { "x-secure-comms-session-proof": proof } : {}),
        ...(body === undefined
          ? {}
          : {
              "content-type": binary
                ? "application/octet-stream"
                : "application/json",
            }),
      },
      ...(encodedBody === undefined ? {} : { body: encodedBody }),
    };
    const response = await fetch(path, requestInit);
    const data: unknown = await response.json().catch(() => ({}));
    emitRequestMetric({
      path,
      method,
      durationMs: monotonicNow() - startedAt,
      uploadBytes,
      peerDelivery,
      ok: response.ok,
    });
    metricEmitted = true;
    if (!response.ok) {
      const serverMessage =
        isRecord(data) && typeof data.error === "string" ? data.error : "";
      throw new ClientRequestError(
        userMessageForRequestFailure({
          path,
          status: response.status,
          serverMessage,
        }),
        `${method} ${path} returned ${response.status}${serverMessage ? `: ${serverMessage}` : ""}`,
        response.status,
      );
    }
    return data as T;
  } catch (error) {
    if (!metricEmitted) {
      emitRequestMetric({
        path,
        method,
        durationMs: monotonicNow() - startedAt,
        uploadBytes,
        peerDelivery,
        ok: false,
      });
    }
    if (error instanceof ClientRequestError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ClientRequestError(
        userMessageForRequestFailure({ path, timedOut: true }),
        `${method} ${path} timed out after ${timeoutMs}ms`,
      );
    }
    throw new ClientRequestError(
      userMessageForRequestFailure({ path, networkFailure: true }),
      `${method} ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    window.clearTimeout(timeout);
  }
}

function emitRequestMetric(metric: ApiRequestMetric): void {
  for (const observer of requestMetricObservers) {
    try {
      observer(metric);
    } catch {
      // Monitoring must never interfere with a user action.
    }
  }
}

function isPeerDeliveryPath(path: string): boolean {
  return /^\/api\/client\/(?:messages|conversation\/both|media-control|media-packets\/batch|files\/(?:transfers\/(?:deliver|status)|transfer-control|[^/]+\/(?:both|note)))/u.test(
    path,
  );
}

function utf8Bytes(value: string): number {
  return typeof TextEncoder === "function"
    ? new TextEncoder().encode(value).byteLength
    : value.length;
}

async function requestBlob(path: string, timeoutMs = 90_000): Promise<Blob> {
  if (!isLocalApiPath(path)) {
    throw new ClientRequestError(
      "The app blocked an invalid local-service request.",
      `Blocked non-local API path: ${JSON.stringify(path)}`,
    );
  }
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);
  try {
    const instanceId = await clientInstanceId();
    const proof = sessionProof();
    const response = await fetch(path, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
      headers: {
        "x-secure-comms-client-instance": instanceId,
        ...(proof ? { "x-secure-comms-session-proof": proof } : {}),
      },
    });
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => ({}));
      const serverMessage =
        isRecord(data) && typeof data.error === "string" ? data.error : "";
      throw new ClientRequestError(
        userMessageForRequestFailure({
          path,
          status: response.status,
          serverMessage,
        }),
        `GET ${path} returned ${response.status}${serverMessage ? `: ${serverMessage}` : ""}`,
        response.status,
      );
    }
    return await response.blob();
  } catch (error) {
    if (error instanceof ClientRequestError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ClientRequestError(
        userMessageForRequestFailure({ path, timedOut: true }),
        `GET ${path} timed out after ${timeoutMs}ms`,
      );
    }
    throw new ClientRequestError(
      userMessageForRequestFailure({ path, networkFailure: true }),
      `GET ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    window.clearTimeout(timeout);
  }
}

export async function localFileRequestHeaders(): Promise<
  Record<string, string>
> {
  const instanceId = await clientInstanceId();
  const proof = sessionProof();
  return {
    "x-secure-comms-client-instance": instanceId,
    ...(proof ? { "x-secure-comms-session-proof": proof } : {}),
  };
}

export async function streamFileDownload(
  path: string,
  onChunk: (chunk: Uint8Array) => void | Promise<void>,
  stallTimeoutMs = 120_000,
): Promise<void> {
  if (!isLocalApiPath(path)) {
    throw new ClientRequestError(
      "The app blocked an invalid local-service request.",
      `Blocked non-local API path: ${JSON.stringify(path)}`,
    );
  }
  const controller = new AbortController();
  let timeout = window.setTimeout(() => controller.abort(), stallTimeoutMs);
  const refreshTimeout = () => {
    window.clearTimeout(timeout);
    timeout = window.setTimeout(() => controller.abort(), stallTimeoutMs);
  };
  try {
    const response = await fetch(path, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      referrerPolicy: "no-referrer",
      signal: controller.signal,
      headers: await localFileRequestHeaders(),
    });
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => ({}));
      const serverMessage =
        isRecord(data) && typeof data.error === "string" ? data.error : "";
      throw new ClientRequestError(
        userMessageForRequestFailure({
          path,
          status: response.status,
          serverMessage,
        }),
        `GET ${path} returned ${response.status}${serverMessage ? `: ${serverMessage}` : ""}`,
        response.status,
      );
    }
    const reader = response.body?.getReader();
    if (!reader)
      throw new Error("The file download could not start. Try again.");
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      refreshTimeout();
      if (!value?.length) continue;
      for (let offset = 0; offset < value.length; offset += 256 * 1024) {
        await onChunk(value.subarray(offset, offset + 256 * 1024));
        refreshTimeout();
      }
    }
  } catch (error) {
    if (error instanceof ClientRequestError) throw error;
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new ClientRequestError(
        "The file save stalled. Check available storage and try again.",
        `GET ${path} stalled for ${stallTimeoutMs}ms`,
      );
    }
    throw new ClientRequestError(
      userMessageForRequestFailure({ path, networkFailure: true }),
      `GET ${path} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  } finally {
    window.clearTimeout(timeout);
  }
}

interface MessagesResponse {
  pairingId: string;
  messages: Message[];
}

interface HandshakeResponse {
  handshakeLink: string;
}

interface PersistenceAwareResponse {
  persistenceWarning?: string;
}

interface MessageResponse extends PersistenceAwareResponse {
  accepted: boolean;
  pairingId: string;
  envelopeId?: string;
  message?: Message;
  persisted?: boolean;
}

interface FileTransferStartResponse {
  transferId: string;
  protocol: FileProtocolConfig;
  stagedChunks: number;
  resumed: boolean;
}

interface FileBatchResponse extends MessageResponse {
  transfer?: Transfer;
}

interface FileSaveResponse {
  saved: boolean;
  complete: boolean;
  transferId: string;
  storageMode: "permanentGpg";
  downloadUrl: string;
}

interface FileResumeResponse {
  resumes: Transfer[];
  outgoingResumes?: Transfer[];
}

interface FileTransferStatusResponse {
  transferId: string;
  queried: boolean;
  complete: boolean;
  receivedChunks: number;
  totalChunks: number;
}

interface MediaSessionResponse {
  sessionId: string;
}

interface WebSocketTicketResponse {
  ticket: string;
  expiresInSeconds: number;
}

export interface SessionRotationResponse {
  requestProof: string;
  absoluteLifetimeSeconds: number;
  rotateAfterSeconds: number;
}

interface ConversationClearResponse extends PersistenceAwareResponse {
  cleared: boolean;
  peerCleared?: boolean;
  scope: "local" | "both";
  pairingRetained: boolean;
}

export const api = {
  settings: async () =>
    sanitizeContext(await request<Context>("/api/client/settings")),
  messages: async () => {
    const response = await request<MessagesResponse>("/api/client/messages");
    return {
      ...response,
      messages: response.messages.map(sanitizeMessage),
    };
  },
  identity: (displayName: string) =>
    request<Context>("/api/client/identity", "PATCH", {
      displayName: sanitizeDisplayName(displayName),
    }).then(sanitizeContext),
  handshake: () => request<HandshakeResponse>("/api/client/handshake-link"),
  peer: (link: string) =>
    request<Context>("/api/client/peer-link", "POST", { link }).then(
      sanitizeContext,
    ),
  activePeer: (relationshipId: string) =>
    request<Context>("/api/client/active-peer", "POST", {
      relationshipId,
    }).then(sanitizeContext),
  removeRelationship: (relationshipId: string) =>
    request<Context>(
      `/api/client/relationships/${encodeURIComponent(relationshipId)}`,
      "DELETE",
    ).then(sanitizeContext),
  peerVerification: (pairingId: string, verified: boolean) =>
    request<Context>("/api/client/peer-verification", "PATCH", {
      pairingId,
      verified,
    }).then(sanitizeContext),
  rotateInviteKey: () =>
    request<Context>("/api/client/rotate-invite-key", "POST").then(
      sanitizeContext,
    ),
  contacts: (contacts: Contact[]) =>
    request<{ contacts: Contact[] }>("/api/client/contacts", "PUT", {
      contacts,
    }),
  message: (body: string, replyTo = "", clientMessageId = "") =>
    request<MessageResponse>(
      "/api/client/messages",
      "POST",
      {
        body,
        ...(replyTo ? { replyTo } : {}),
        ...(clientMessageId ? { clientMessageId } : {}),
      },
      90_000,
    ),
  deleteMessage: (messageId: string) =>
    request<
      { deleted: boolean; peerDeleted?: boolean } & PersistenceAwareResponse
    >(`/api/client/messages/${encodeURIComponent(messageId)}`, "DELETE"),
  clearConversationLocal: () =>
    request<ConversationClearResponse>(
      "/api/client/conversation/cache",
      "DELETE",
    ),
  clearConversationBoth: () =>
    request<ConversationClearResponse>(
      "/api/client/conversation/both",
      "DELETE",
      undefined,
      90_000,
    ),
  deleteFileBoth: (transferId: string) =>
    request<
      { deleted: boolean; peerDeleted?: boolean } & PersistenceAwareResponse
    >(
      `/api/client/files/${encodeURIComponent(transferId)}/both`,
      "DELETE",
      undefined,
      90_000,
    ),
  attachFileNote: (transferId: string, note: string) =>
    request<
      { attached: boolean; peerAttached?: boolean } & PersistenceAwareResponse
    >(
      `/api/client/files/${encodeURIComponent(transferId)}/note`,
      "POST",
      { note },
      90_000,
    ),
  fileTransfer: (file: unknown) =>
    request<FileTransferStartResponse>(
      "/api/client/files/transfers",
      "POST",
      file,
    ),
  fileUpload: (transferId: string, index: number, bytes: Blob) =>
    request<FileBatchResponse>(
      `/api/client/files/transfers/${encodeURIComponent(transferId)}/chunks/${index}`,
      "PUT",
      bytes,
      90_000,
    ),
  fileDeliver: (transferId: string) =>
    request<FileBatchResponse>(
      "/api/client/files/transfers/deliver",
      "POST",
      { transferId },
      90_000,
    ),
  fileTransferStatus: (transferId: string) =>
    request<FileTransferStatusResponse>(
      "/api/client/files/transfers/status",
      "POST",
      { transferId },
      90_000,
    ),
  fileTransferControl: (transferId: string, paused: boolean) =>
    request(
      "/api/client/files/transfer-control",
      "POST",
      { transferId, paused },
      90_000,
    ),
  fileResume: async () => {
    const response = await request<FileResumeResponse>("/api/files/resume");
    return {
      ...response,
      resumes: response.resumes.map(sanitizeTransfer),
      outgoingResumes: (response.outgoingResumes || []).map(sanitizeTransfer),
    };
  },
  filePreview: (transferId: string) =>
    requestBlob(`/api/files/preview/${encodeURIComponent(transferId)}`),
  fileDownloadBlob: (path: string) => requestBlob(path),
  fileSave: (transferId: string, gpgFingerprint: string) =>
    request<FileSaveResponse>(
      "/api/files/save",
      "POST",
      {
        transferId,
        storageMode: "permanentGpg",
        gpgRecipient: gpgFingerprint,
      },
      90_000,
    ),
  fileRemove: (transferId: string) =>
    request(`/api/files/${encodeURIComponent(transferId)}`, "DELETE"),
  saveConversation: () =>
    request(
      "/api/client/conversations/save",
      "POST",
      { pairingId: null, storageMode: "permanentGpg", gpgRecipient: "" },
      90_000,
    ),
  mediaControl: (control: unknown) =>
    request("/api/client/media-control", "POST", { control }, 90_000),
  mediaSession: () =>
    request<MediaSessionResponse>("/api/client/media-session", "POST"),
  mediaState: () => request<MediaStateSnapshot>("/api/client/media-state"),
  mediaPacketBatch: (packets: unknown) =>
    request("/api/client/media-packets/batch", "POST", { packets }),
  wsTicket: () =>
    request<WebSocketTicketResponse>("/api/client/ws-ticket", "POST"),
  rotateSession: () =>
    request<SessionRotationResponse>("/api/client/session/rotate", "POST"),
};

function sanitizeContext(context: Context): Context {
  return {
    ...context,
    settings: sanitizeClientSettings(context.settings),
  };
}
