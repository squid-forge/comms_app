export type SocketState = "connecting" | "connected" | "disconnected";
export type LocalServiceState =
  "starting" | "connected" | "degraded" | "unauthorized" | "disconnected";

export function localServiceStatus(
  service: LocalServiceState,
  socket: SocketState,
): string {
  if (service === "starting") return "Starting local service…";
  if (service === "unauthorized") return "Session needs reopening";
  if (service === "disconnected") return "Local service unavailable";
  if (service === "degraded") return "Local service degraded";
  return socket === "connected"
    ? "Local service connected"
    : "Live updates reconnecting…";
}

export function peerConnectionStatus(
  pairingId: string,
  verified: boolean,
  peerCapabilities?: string[] | null,
): string {
  if (!pairingId) return "Not paired";
  const base = verified ? "Peer identity verified" : "Paired · verify identity";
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
    ? "Encrypted permanent storage"
    : "Temporary storage";
}

const CALL_STATUS: Readonly<Record<string, string>> = {
  idle: "Idle",
  inviting: "Inviting peer…",
  incoming: "Presentation request",
  connected: "Ready to present",
  streaming: "Streaming",
  reconnecting: "Restoring stream…",
};

export function callStatus(state: string): string {
  return CALL_STATUS[state] ?? "Updating…";
}
