import {
  WebRtcFallbackPolicy,
  answerSignal,
  candidateSignal,
  offerSignal,
  type MediaSignalMessage,
} from "../lib/webrtcSignal.js";
import {
  sampleWebRtcStats,
  WEBRTC_STATS_INTERVAL_MS,
} from "../lib/webrtcStats.js";
import type { PathObservation } from "../lib/streamPath.js";

export const MAX_PENDING_CANDIDATES = 32;

function pollConnectedStats(
  pc: RTCPeerConnection,
  onStats: ((observation: PathObservation) => void) | undefined,
): (() => void) | undefined {
  if (!onStats) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const sample = async () => {
    if (pc.connectionState === "connected") {
      const observation = await sampleWebRtcStats(pc, Date.now());
      if (!stopped && observation && pc.connectionState === "connected") {
        onStats(observation);
      }
    }
    if (!stopped)
      timer = setTimeout(() => void sample(), WEBRTC_STATS_INTERVAL_MS);
  };
  void sample();
  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}

async function addCandidate(
  pc: RTCPeerConnection,
  signal: MediaSignalMessage,
): Promise<void> {
  await pc
    .addIceCandidate({
      candidate: signal.candidate,
      sdpMid: signal.sdpMid || null,
      sdpMLineIndex: signal.sdpMLineIndex,
    })
    .catch(() => {});
}

async function receiveCandidate(
  pc: RTCPeerConnection,
  pending: MediaSignalMessage[],
  signal: MediaSignalMessage,
): Promise<void> {
  if (!pc.remoteDescription) {
    if (pending.length < MAX_PENDING_CANDIDATES) pending.push(signal);
    return;
  }
  await addCandidate(pc, signal);
}

/**
 * Optional peer-to-peer streaming. A publisher captures the shared stream and
 * a viewer renders the remote one; both negotiate through the media control
 * channel and give up cleanly so the app stream can take over. Live link
 * quality is sampled continuously so callers can rank and shift paths.
 */

interface PublisherOptions {
  stream: MediaStream;
  send: (signal: MediaSignalMessage) => void;
  onConnected: () => void;
  onFailed: () => void;
  onStats?: (observation: PathObservation) => void;
}

export class WebRtcPublisher {
  private pc: RTCPeerConnection | null = null;
  private readonly pendingCandidates: MediaSignalMessage[] = [];
  private stopStatsPolling: (() => void) | undefined;
  private readonly policy: WebRtcFallbackPolicy;
  private readonly options: PublisherOptions;

  constructor(options: PublisherOptions) {
    this.options = options;
    this.policy = new WebRtcFallbackPolicy(options.onFailed);
  }

  async start(): Promise<void> {
    const pc = new RTCPeerConnection();
    this.pc = pc;
    for (const track of this.options.stream.getTracks()) {
      pc.addTrack(track, this.options.stream);
    }
    pc.onicecandidate = ({ candidate }) => {
      const signal = candidateSignal(candidate ?? {});
      if (signal) this.options.send(signal);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        this.options.onConnected();
        this.stopStatsPolling ??= pollConnectedStats(pc, this.options.onStats);
      }
      this.policy.connectionStateChanged(pc.connectionState);
    };
    this.policy.arm();
    const offer = await pc.createOffer();
    if (this.pc !== pc) return;
    await pc.setLocalDescription(offer);
    if (this.pc !== pc) return;
    this.options.send(offerSignal(offer.sdp ?? ""));
  }

  async handleSignal(signal: MediaSignalMessage): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    if (signal.kind === "answer") {
      await pc.setRemoteDescription({ type: "answer", sdp: signal.sdp });
      if (this.pc !== pc) return;
      for (const candidate of this.pendingCandidates.splice(0)) {
        await addCandidate(pc, candidate);
      }
    } else if (signal.kind === "candidate") {
      await receiveCandidate(pc, this.pendingCandidates, signal);
    }
  }

  stop(): void {
    this.pendingCandidates.length = 0;
    this.stopStats();
    this.policy.stop();
    this.pc?.close();
    this.pc = null;
  }

  /** End the attempt now; the fallback callback runs once. */
  fail(): void {
    this.stopStats();
    this.policy.giveUp();
  }

  private stopStats(): void {
    this.stopStatsPolling?.();
    this.stopStatsPolling = undefined;
  }
}

interface ViewerOptions {
  send: (signal: MediaSignalMessage) => void;
  onStream: (stream: MediaStream) => void;
  onFailed: () => void;
  onStats?: (observation: PathObservation) => void;
}

export class WebRtcViewer {
  private pc: RTCPeerConnection | null = null;
  private readonly pendingCandidates: MediaSignalMessage[] = [];
  private stopStatsPolling: (() => void) | undefined;
  private readonly policy: WebRtcFallbackPolicy;
  private readonly options: ViewerOptions;

  constructor(options: ViewerOptions) {
    this.options = options;
    this.policy = new WebRtcFallbackPolicy(options.onFailed);
  }

  start(): void {
    const pc = new RTCPeerConnection();
    this.pc = pc;
    pc.ontrack = ({ streams }) => {
      const stream = streams[0];
      if (stream) {
        this.options.onStream(stream);
        this.policy.connected();
      }
    };
    pc.onicecandidate = ({ candidate }) => {
      const signal = candidateSignal(candidate ?? {});
      if (signal) this.options.send(signal);
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "connected") {
        this.stopStatsPolling ??= pollConnectedStats(pc, this.options.onStats);
      }
      this.policy.connectionStateChanged(pc.connectionState);
    };
    this.policy.arm();
  }

  async handleSignal(signal: MediaSignalMessage): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    if (signal.kind === "offer") {
      await pc.setRemoteDescription({ type: "offer", sdp: signal.sdp });
      for (const candidate of this.pendingCandidates.splice(0)) {
        await addCandidate(pc, candidate);
      }
      if (this.pc !== pc) return;
      const answer = await pc.createAnswer();
      if (this.pc !== pc) return;
      await pc.setLocalDescription(answer);
      if (this.pc !== pc) return;
      this.options.send(answerSignal(answer.sdp ?? ""));
    } else if (signal.kind === "candidate") {
      await receiveCandidate(pc, this.pendingCandidates, signal);
    }
  }

  stop(): void {
    this.pendingCandidates.length = 0;
    this.stopStats();
    this.policy.stop();
    this.pc?.close();
    this.pc = null;
  }

  /** End the attempt now; the fallback callback runs once. */
  fail(): void {
    this.stopStats();
    this.policy.giveUp();
  }

  private stopStats(): void {
    this.stopStatsPolling?.();
    this.stopStatsPolling = undefined;
  }
}
