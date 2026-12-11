/**
 * Sampling of live WebRTC transport quality. `RTCPeerConnection.getStats()`
 * is reduced to one `PathObservation` per poll so the shared ranking logic in
 * `streamPath.ts` stays transport-agnostic and testable.
 */

import type { PathObservation, StreamPathKind } from "./streamPath.ts";

export const WEBRTC_STATS_INTERVAL_MS = 3_000;

interface StatsEntryLike {
  type?: string;
  [key: string]: unknown;
}

/**
 * Normalize the report shapes runtimes return: a modern iterable of stats
 * entries, or a legacy Map-like keyed by report id.
 */
function statsEntries(report: unknown): StatsEntryLike[] {
  if (!report || typeof report !== "object") return [];
  const stats = report as Partial<Iterable<unknown>> & {
    values?: () => Iterable<unknown>;
  };
  // RTCStatsReport's default iterator yields [id, entry] tuples.
  const values =
    typeof stats.values === "function"
      ? stats.values()
      : typeof stats[Symbol.iterator] === "function"
        ? (stats as Iterable<unknown>)
        : [];
  return Array.from(values).filter(
    (entry): entry is StatsEntryLike =>
      typeof entry === "object" && entry !== null,
  );
}

function numberField(entry: StatsEntryLike | undefined, key: string): number {
  const value = entry?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** First positive counter wins; runtimes report bytes on different entries. */
function pickBytes(...values: number[]): number {
  return values.find((value) => value > 0) ?? 0;
}

/**
 * Reduce a WebRTC stats report to one observation: round-trip time and loss
 * from the selected candidate pair and inbound stream, plus whether the route
 * is direct or relayed. Returns `null` when the report carries no selected
 * pair yet (negotiation still in progress).
 */
export function webRtcObservation(
  report: unknown,
  observedAt: number,
  kind: StreamPathKind = "webrtc",
): PathObservation | null {
  const entries = statsEntries(report);
  const pairs = entries.filter(
    (entry) => entry.type === "candidate-pair" && entry.state === "succeeded",
  );
  const selectedId = entries.find(
    (entry) => entry.type === "transport" && entry.selectedCandidatePairId,
  )?.selectedCandidatePairId;
  const pair =
    pairs.find(
      (entry) => entry.id === selectedId && selectedId !== undefined,
    ) ??
    pairs.find((entry) => entry.nominated === true) ??
    pairs.at(0) ??
    null;
  if (!pair) return null;

  const local = entries.find((entry) => entry.id === pair.localCandidateId);
  const localType = local?.candidateType;
  const remoteType = entries.find(
    (entry) => entry.id === pair.remoteCandidateId,
  )?.candidateType;
  const direct =
    localType === "relay" || remoteType === "relay"
      ? false
      : typeof localType === "string"
        ? true
        : undefined;

  const rttSeconds = numberField(pair, "currentRoundTripTime");
  const latencyMs = rttSeconds > 0 ? rttSeconds * 1_000 : 0;

  const inbound = entries.filter((entry) => entry.type === "inbound-rtp");
  const primary = inbound.find((entry) => entry.kind === "video") ?? inbound[0];
  const received = Math.max(0, numberField(primary, "packetsReceived"));
  const lost = Math.max(0, numberField(primary, "packetsLost"));
  const feedback = entries.filter(
    (entry) => entry.type === "remote-inbound-rtp",
  );
  const remoteLoss = numberField(
    feedback.find((entry) => entry.kind === "video") ?? feedback[0],
    "fractionLost",
  );
  const lossRatio =
    received + lost > 0
      ? lost / (received + lost)
      : Math.min(1, Math.max(0, remoteLoss));

  // Cumulative byte counters let the metrics controller split bandwidth per
  // protocol. Candidate-pair counters are preferred; some runtimes omit them,
  // so fall back to transport totals and finally to the RTP stream sums. Only
  // finite, non-negative counters are forwarded.
  const transport = entries.find((entry) => entry.type === "transport");
  const outboundBytes = entries
    .filter((entry) => entry.type === "outbound-rtp")
    .reduce((sum, entry) => sum + numberField(entry, "bytesSent"), 0);
  const inboundBytes = entries
    .filter((entry) => entry.type === "inbound-rtp")
    .reduce((sum, entry) => sum + numberField(entry, "bytesReceived"), 0);
  const bytesSent = pickBytes(
    numberField(pair, "bytesSent"),
    numberField(transport, "bytesSent"),
    outboundBytes,
  );
  const bytesReceived = pickBytes(
    numberField(pair, "bytesReceived"),
    numberField(transport, "bytesReceived"),
    inboundBytes,
  );

  return {
    kind,
    latencyMs,
    lossRatio,
    ...(direct === undefined ? {} : { direct }),
    ...(bytesSent > 0 ? { bytesSent } : {}),
    ...(bytesReceived > 0 ? { bytesReceived } : {}),
    failed: false,
    observedAt,
  };
}

/** Poll a peer connection's stats report, tolerating runtimes without it. */
export async function sampleWebRtcStats(
  pc: { getStats?: () => unknown },
  observedAt: number,
  kind: StreamPathKind = "webrtc",
): Promise<PathObservation | null> {
  if (typeof pc.getStats !== "function") return null;
  try {
    const report = await pc.getStats();
    return webRtcObservation(report, observedAt, kind);
  } catch {
    return null;
  }
}
