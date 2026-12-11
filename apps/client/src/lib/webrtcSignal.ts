/**
 * WebRTC negotiation messages for optional peer-to-peer streaming.
 *
 * Offers, answers, and candidates travel over the existing media control
 * channel; the audio/video itself flows directly between peers. When a direct
 * path cannot be established the publisher falls back to the app stream, so
 * the feature never blocks sharing.
 */
type MediaSignalKind = "offer" | "answer" | "candidate";

export interface MediaSignalMessage {
  kind: MediaSignalKind;
  sdp: string;
  candidate: string;
  sdpMid: string;
  sdpMLineIndex: number;
}

const WEBRTC_CONNECT_TIMEOUT_MS = 8_000;

const MAX_SDP_CHARS = 12_288;
const MAX_CANDIDATE_CHARS = 1024;
const MAX_MID_CHARS = 64;

export function webrtcAvailable(): boolean {
  return (
    typeof (globalThis as { RTCPeerConnection?: unknown }).RTCPeerConnection ===
    "function"
  );
}

export function offerSignal(sdp: string): MediaSignalMessage {
  return { kind: "offer", sdp, candidate: "", sdpMid: "", sdpMLineIndex: 0 };
}

export function answerSignal(sdp: string): MediaSignalMessage {
  return { kind: "answer", sdp, candidate: "", sdpMid: "", sdpMLineIndex: 0 };
}

export function candidateSignal(candidate: {
  candidate?: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
}): MediaSignalMessage | null {
  const text = (candidate.candidate ?? "").trim();
  if (!text) return null;
  return {
    kind: "candidate",
    candidate: text,
    sdpMid: (candidate.sdpMid ?? "").slice(0, MAX_MID_CHARS),
    sdpMLineIndex: Math.max(0, Math.round(candidate.sdpMLineIndex ?? 0)),
    sdp: "",
  };
}

export function parseMediaSignal(value: unknown): MediaSignalMessage | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const kind = record["kind"];
  if (kind !== "offer" && kind !== "answer" && kind !== "candidate")
    return null;
  const sdp = typeof record["sdp"] === "string" ? record["sdp"] : "";
  const candidate =
    typeof record["candidate"] === "string" ? record["candidate"] : "";
  const sdpMid = typeof record["sdpMid"] === "string" ? record["sdpMid"] : "";
  const sdpMLineIndex =
    typeof record["sdpMLineIndex"] === "number" &&
    Number.isInteger(record["sdpMLineIndex"]) &&
    record["sdpMLineIndex"] >= 0
      ? record["sdpMLineIndex"]
      : 0;
  if (sdp.length > MAX_SDP_CHARS || candidate.length > MAX_CANDIDATE_CHARS)
    return null;
  if (sdpMid.length > MAX_MID_CHARS) return null;
  if ((kind === "offer" || kind === "answer") && !sdp.trim()) return null;
  if (kind === "candidate" && !candidate.trim()) return null;
  return { kind, sdp, candidate, sdpMid, sdpMLineIndex };
}

/** Connection states that will never recover without a new negotiation. */
export function isTerminalConnectionState(state: string): boolean {
  return state === "failed" || state === "closed";
}

/**
 * Decide when a WebRTC attempt should give up and fall back to the app
 * stream. Disconnected links get a grace period before being declared dead,
 * and a connection that dies *after* succeeding also falls back once so a
 * mid-session failure never leaves the share stalled on a dead path.
 */
export class WebRtcFallbackPolicy {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private settled = false;
  private abandoned = false;
  private stopped = false;
  private readonly onFallback: () => void;
  private readonly timeoutMs: number;

  constructor(
    onFallback: () => void,
    timeoutMs: number = WEBRTC_CONNECT_TIMEOUT_MS,
  ) {
    this.onFallback = onFallback;
    this.timeoutMs = timeoutMs;
  }

  connected(): void {
    this.clear();
    this.settled = true;
  }

  connectionStateChanged(state: string): void {
    if (this.stopped || this.abandoned) return;
    if (state === "connected") {
      this.connected();
      return;
    }
    if (isTerminalConnectionState(state)) {
      // Mid-session deaths fall back the same way a failed negotiation does.
      this.giveUp();
      return;
    }
    if (state === "disconnected") {
      // A transient route blip may recover on its own before the deadline.
      this.arm();
    }
  }

  /** Start the give-up deadline; a later `connected()` cancels it. */
  arm(): void {
    if (this.stopped || this.abandoned || this.timer) return;
    this.timer = setTimeout(() => this.giveUp(), this.timeoutMs);
  }

  giveUp(): void {
    if (this.stopped || this.abandoned) return;
    this.abandoned = true;
    this.settled = false;
    this.clear();
    this.onFallback();
  }

  stop(): void {
    this.stopped = true;
    this.clear();
  }

  /** Whether the link ever reached `connected`. */
  get wasSettled(): boolean {
    return this.settled;
  }

  private clear(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
