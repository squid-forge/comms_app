import { isSafeNonNegativeInteger } from "../lib/mediaProtocol.js";
import { isRecord } from "../lib/validation.js";

const CALL_SESSION_KEY = "secure-comms-call-session";
const MAX_RESTORED_CALL_AGE_MS = 8 * 60 * 60 * 1000;

export type PersistedCallState = "connected" | "idle" | "incoming" | "inviting";

export interface RestoredCallSession {
  acceptedSessionId: string;
  callState: string;
  epoch: number;
  pendingIncomingSessionId: string;
  sessionId: string;
}

interface CallSessionSnapshot extends RestoredCallSession {
  callState: PersistedCallState;
}

export function loadMediaCallSession(): RestoredCallSession | null {
  try {
    const value = sessionStorage.getItem(CALL_SESSION_KEY);
    if (!value) return null;
    const saved: unknown = JSON.parse(value);
    const callStates = new Set<string>(["incoming", "inviting", "connected"]);
    if (
      !isRecord(saved) ||
      typeof saved.sessionId !== "string" ||
      saved.sessionId.length === 0 ||
      saved.sessionId.length > 160 ||
      typeof saved.savedAt !== "number" ||
      Date.now() - saved.savedAt > MAX_RESTORED_CALL_AGE_MS ||
      typeof saved.callState !== "string" ||
      !callStates.has(saved.callState)
    ) {
      sessionStorage.removeItem(CALL_SESSION_KEY);
      return null;
    }
    return {
      sessionId: saved.sessionId,
      acceptedSessionId:
        typeof saved.acceptedSessionId === "string"
          ? saved.acceptedSessionId.slice(0, 160)
          : "",
      pendingIncomingSessionId:
        typeof saved.pendingIncomingSessionId === "string"
          ? saved.pendingIncomingSessionId.slice(0, 160)
          : "",
      epoch: isSafeNonNegativeInteger(saved.epoch) ? saved.epoch : 0,
      callState: saved.callState,
    };
  } catch {
    return null;
  }
}

export function persistMediaCallSession(snapshot: CallSessionSnapshot) {
  try {
    if (!snapshot.sessionId || snapshot.callState === "idle") {
      clearMediaCallSession();
      return;
    }
    sessionStorage.setItem(
      CALL_SESSION_KEY,
      JSON.stringify({ ...snapshot, savedAt: Date.now() }),
    );
  } catch {
    // Session continuity is best-effort; media transport remains functional without it.
  }
}

export function clearMediaCallSession() {
  try {
    sessionStorage.removeItem(CALL_SESSION_KEY);
  } catch {
    // Ignore storage restrictions in hardened webviews.
  }
}
