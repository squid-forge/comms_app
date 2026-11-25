const SESSION_PROOF_KEY = "secure-comms-session-proof";
const SESSION_PROOF_PATTERN = /^proof_[A-Za-z0-9_-]{32,256}$/;

let inMemoryProof = "";

export function clearSessionProof(): void {
  inMemoryProof = "";
  try {
    sessionStorage.removeItem(SESSION_PROOF_KEY);
  } catch {
    // The in-memory proof has already been cleared.
  }
}

/** Retain the non-cookie half of local API authentication for this tab. */
export function storeSessionProof(value: unknown): boolean {
  if (typeof value !== "string" || !SESSION_PROOF_PATTERN.test(value)) {
    return false;
  }
  inMemoryProof = value;
  try {
    sessionStorage.setItem(SESSION_PROOF_KEY, value);
  } catch {
    // The current page can still authenticate when storage is unavailable.
  }
  return true;
}

/** Read the proof without ever accepting malformed storage content. */
export function sessionProof(): string {
  if (SESSION_PROOF_PATTERN.test(inMemoryProof)) return inMemoryProof;
  try {
    const stored = sessionStorage.getItem(SESSION_PROOF_KEY) || "";
    if (SESSION_PROOF_PATTERN.test(stored)) {
      inMemoryProof = stored;
      return stored;
    }
  } catch {
    // Hardened webviews may disable session storage.
  }
  return "";
}
