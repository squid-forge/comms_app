const TAURI_INVOKE_ATTEMPTS = 20;
const TAURI_INVOKE_DELAY_MS = 50;

import { invoke, isTauri } from "@tauri-apps/api/core";

interface TauriPlatformInfo {
  os: string;
  family: string;
  backendPhase:
    "idle" | "starting" | "running" | "stopping" | "failed" | "unresolved";
  backendBaseUrl?: string;
  backendError?: string;
  savedSessionAvailable?: boolean;
  legacyProfileAvailable?: boolean;
}

export type AndroidSessionChoice = "temporary" | "savedSession" | "legacy";

interface AndroidStorageDirectory {
  configured: boolean;
  label: string;
}

interface NativeBridgeEvent {
  requestId: string;
  error?: string;
}

interface StorageDirectoryResult
  extends AndroidStorageDirectory, NativeBridgeEvent {
  cancelled?: boolean;
}

interface SecureCommsAndroidBridge {
  postMessage: (message: string) => void;
  onmessage: ((event: MessageEvent<string>) => void) | null;
}

interface PendingBridgeRequest {
  reject: (error: Error) => void;
  resolve: (value: NativeBridgeEvent) => void;
}

const pendingBridgeRequests = new Map<string, PendingBridgeRequest>();
let listeningBridge: SecureCommsAndroidBridge | null = null;

export async function tauriPlatformInfo() {
  for (let attempt = 0; attempt < TAURI_INVOKE_ATTEMPTS; attempt += 1) {
    const command = tauriInvoke();
    if (command) {
      return command<TauriPlatformInfo>("platform_info");
    }
    await delay(TAURI_INVOKE_DELAY_MS);
  }

  return null;
}

export async function tauriIssueBootstrap() {
  const invoke = tauriInvoke();
  if (!invoke) return null;
  return invoke<string>("issue_bootstrap");
}

export async function tauriStartSession(
  mode: AndroidSessionChoice,
  passphrase?: string,
) {
  const command = tauriInvoke();
  if (!command) throw new Error("The Android session control is unavailable.");
  await command<void>("start_session", {
    mode,
    passphrase: passphrase || undefined,
  });
}

export async function bindAndroidBackendOrigin(backendClientUrl: string) {
  if (!androidBridge()) return true;
  const result = await nativeBridgeRequest<
    NativeBridgeEvent & {
      accepted?: boolean;
    }
  >("bindBackendOrigin", { backendClientUrl });
  return result.accepted === true;
}

export async function androidStorageDirectory(): Promise<AndroidStorageDirectory | null> {
  if (!androidBridge()) return null;
  const value =
    await nativeBridgeRequest<StorageDirectoryResult>("storageDirectory");
  return {
    configured: value.configured === true,
    label: typeof value.label === "string" ? value.label.slice(0, 80) : "",
  };
}

export function chooseAndroidStorageDirectory() {
  return nativeBridgeRequest<StorageDirectoryResult>("selectStorageDirectory");
}

export function clearAndroidStorageDirectory() {
  return nativeBridgeRequest<NativeBridgeEvent>("clearStorageDirectory");
}

export async function chooseAndroidReceiveDestination(transferId: string) {
  const result = await nativeBridgeRequest<
    NativeBridgeEvent & { token?: string; cancelled?: boolean }
  >("pickReceiveDestination", { transferId });
  if (result.cancelled) return null;
  if (!result.token || !/^[0-9a-f-]{36}$/u.test(result.token))
    throw new Error("Android could not keep the selected folder.");
  return result.token;
}

export function cancelAndroidReceiveDestination(token: string) {
  return nativeBridgeRequest<NativeBridgeEvent>("cancelReceiveDestination", {
    token,
  });
}

export function androidBackgroundMessaging(enabled?: boolean) {
  return nativeBridgeRequest<NativeBridgeEvent & { enabled: boolean }>(
    enabled === undefined ? "backgroundMessaging" : "setBackgroundMessaging",
    enabled === undefined ? {} : { enabled },
  );
}

export function exportFileToAndroidDirectory(
  downloadUrl: string,
  fileName: string,
  mimeType = "application/octet-stream",
  requestHeaders: Record<string, string> = {},
  receive?: { destinationToken: string; expectedBytes: number },
) {
  const sourceUrl = new URL(downloadUrl, window.location.href);
  return nativeBridgeRequest<NativeBridgeEvent>(
    "exportFile",
    {
      sourceUrl: sourceUrl.href,
      suggestedName: fileName,
      mimeType,
      requestProof: requestHeaders["x-secure-comms-session-proof"] || "",
      clientInstance: requestHeaders["x-secure-comms-client-instance"] || "",
      ...receive,
    },
    receive ? 6 * 60 * 60 * 1000 : 90_000,
  );
}

export async function openAndroidApplicationSettings(): Promise<boolean> {
  if (!androidBridge()) return false;
  await nativeBridgeRequest<NativeBridgeEvent>("openApplicationSettings");
  return true;
}

export function copySensitiveText(value: string): Promise<boolean> | null {
  // Keep the browser fallback synchronous so clipboard.writeText remains in
  // the original click activation.
  if (!androidBridge()) return null;
  return nativeBridgeRequest<NativeBridgeEvent>("copySensitiveText", {
    text: value,
  }).then(() => true);
}

function tauriInvoke() {
  return isTauri() ? invoke : null;
}

function androidBridge() {
  const androidWindow = window as Window & {
    SecureCommsAndroid?: SecureCommsAndroidBridge;
  };
  return androidWindow.SecureCommsAndroid ?? null;
}

function requireAndroidBridge(): SecureCommsAndroidBridge {
  const bridge = androidBridge();
  if (!bridge) throw new Error("Android app services are unavailable.");
  return bridge;
}

function nativeBridgeRequest<T extends NativeBridgeEvent>(
  action: string,
  payload: Record<string, unknown> = {},
  timeoutMs = 60_000,
): Promise<T> {
  const bridge = requireAndroidBridge();
  listenForBridgeReplies(bridge);
  const requestId =
    typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `request-${Date.now()}-${crypto.getRandomValues(new Uint32Array(1))[0]}`;
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      cleanup();
      reject(
        new Error(
          "The Android request timed out. Check whether it completed before trying again.",
        ),
      );
    }, timeoutMs);
    const cleanup = () => {
      window.clearTimeout(timer);
      pendingBridgeRequests.delete(requestId);
    };
    pendingBridgeRequests.set(requestId, {
      resolve: (value) => {
        cleanup();
        resolve(value as T);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    try {
      bridge.postMessage(JSON.stringify({ action, requestId, ...payload }));
    } catch (error) {
      cleanup();
      reject(
        error instanceof Error
          ? error
          : new Error("The Android request failed. Try again."),
      );
    }
  });
}

function listenForBridgeReplies(bridge: SecureCommsAndroidBridge) {
  if (listeningBridge === bridge) return;
  if (listeningBridge) {
    listeningBridge.onmessage = null;
    for (const pending of pendingBridgeRequests.values())
      pending.reject(new Error("Android app services changed. Try again."));
  }
  listeningBridge = bridge;
  bridge.onmessage = (event) => {
    if (listeningBridge !== bridge) return;
    let detail: unknown;
    try {
      detail = JSON.parse(event.data);
    } catch {
      return;
    }
    if (!isNativeBridgeEvent(detail)) return;
    const pending = pendingBridgeRequests.get(detail.requestId);
    if (!pending) return;
    if (typeof detail.error === "string" && detail.error)
      pending.reject(new Error(detail.error));
    else pending.resolve(detail);
  };
}

function isNativeBridgeEvent(value: unknown): value is NativeBridgeEvent {
  if (typeof value !== "object" || value === null) return false;
  const requestId = (value as Record<string, unknown>).requestId;
  return (
    typeof requestId === "string" && /^[A-Za-z0-9_-]{16,96}$/.test(requestId)
  );
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}
