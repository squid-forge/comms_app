export type SocketState = "connecting" | "connected" | "disconnected";
export type LocalServiceState =
  "starting" | "connected" | "degraded" | "unauthorized" | "disconnected";

export function localServiceStatus(
  service: LocalServiceState,
  socket: SocketState,
): string {
  if (service === "starting") return "Starting Secure Comms…";
  if (service === "unauthorized") return "Session unavailable · reconnect";
  if (service === "disconnected") return "App connection unavailable";
  if (service === "degraded") return "App connection interrupted";
  return socket === "connected"
    ? "App connected"
    : "Live updates reconnecting…";
}

export function peerConnectionStatus(
  pairingId: string,
  verified: boolean,
  peerCapabilities?: string[] | null,
): string {
  if (!pairingId) return "Not paired";
  const base = verified
    ? "Contact identity verified"
    : "Paired · verify identity";
  // A known advertisement that lacks status queries marks a peer running a
  // protocol generation behind this app; background transfer recovery falls
  // back to redelivery until they update.
  const olderApp =
    Array.isArray(peerCapabilities) &&
    !peerCapabilities.includes("file_status_query");
  return olderApp ? `${base} · older app version` : base;
}

export function storageStatus(mode: string | undefined): string {
  return mode === "permanentGpg"
    ? "Encrypted saved storage"
    : "Temporary storage";
}

const CALL_STATUS: Readonly<Record<string, string>> = {
  idle: "Idle",
  inviting: "Inviting your contact…",
  incoming: "Presentation request",
  connected: "Ready to present",
  streaming: "Streaming",
  reconnecting: "Restoring stream…",
};

export function callStatus(state: string): string {
  return CALL_STATUS[state] ?? "Updating…";
}
