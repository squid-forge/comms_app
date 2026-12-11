/**
 * Streaming path awareness: measurements, a ranked list of the candidate
 * transports, and the shift policy that moves a live share off a failing or
 * degraded path. Pure decision logic keeps the ranking and shift rules
 * unit-testable outside the media pipeline.
 */

export type StreamPathKind = "webrtc" | "app";
export type PathQuality = "good" | "fair" | "poor" | "unknown";

/** One observation of a streaming transport. */
export interface PathObservation {
  kind: StreamPathKind;
  /** Smoothed round-trip time in milliseconds. */
  latencyMs: number;
  /** Lost / total packets as a 0..1 ratio, when measured. */
  lossRatio?: number;
  /** WebRTC only: whether ICE selected a non-relay candidate pair. */
  direct?: boolean;
  /** Cumulative bytes the transport reports sending, when measured. */
  bytesSent?: number;
  /** Cumulative bytes the transport reports receiving, when measured. */
  bytesReceived?: number;
  /** Explicit failure signal (terminal connection state, send failure). */
  failed?: boolean;
  observedAt: number;
}

export interface PathAssessment {
  kind: StreamPathKind;
  label: string;
  quality: PathQuality;
  latencyMs: number | null;
  lossRatio: number;
  direct: boolean | null;
  failed: boolean;
  stale: boolean;
  score: number;
  reasons: string[];
}

export interface ShiftDecision {
  shift: boolean;
  reason: string;
}

const GOOD_LATENCY_MS = 150;
const FAIR_LATENCY_MS = 400;
const LOSS_PENALTY = 30;
const RELAY_PENALTY = 10;

const PATH_OBSERVATION_TTL_MS = 30_000;
export const SHIFT_COOLDOWN_MS = 15_000;
const SHIFT_SCORE_GAIN = 20;

const PATH_ORDER: readonly StreamPathKind[] = ["webrtc", "app"];

export function classifyPathLatency(latencyMs: number): PathQuality {
  if (!Number.isFinite(latencyMs) || latencyMs < 0) return "unknown";
  if (latencyMs <= GOOD_LATENCY_MS) return "good";
  if (latencyMs <= FAIR_LATENCY_MS) return "fair";
  return "poor";
}

function baseLabel(kind: StreamPathKind, direct: boolean | null): string {
  if (kind === "app") return "App stream";
  if (direct === false) return "WebRTC relay";
  return direct ? "Direct WebRTC" : "WebRTC";
}

/**
 * Score one path for the ranking list. Higher is better; failed paths score
 * zero and unmeasured paths stay below any healthy measurement.
 */
export function assessStreamPath(
  observation: PathObservation | undefined,
  now = Date.now(),
  kindOverride?: StreamPathKind,
): PathAssessment {
  const kind = observation?.kind ?? kindOverride ?? "webrtc";
  const stale =
    !observation ||
    !Number.isFinite(observation.observedAt) ||
    now - observation.observedAt > PATH_OBSERVATION_TTL_MS;
  const latencyMs =
    observation && Number.isFinite(observation.latencyMs)
      ? Math.max(0, observation.latencyMs)
      : null;
  const lossRatio =
    observation?.lossRatio && Number.isFinite(observation.lossRatio)
      ? Math.min(1, Math.max(0, observation.lossRatio))
      : 0;
  const direct = observation?.direct ?? null;
  const failed = observation?.failed === true;
  const quality: PathQuality = failed
    ? "poor"
    : stale || latencyMs === null
      ? "unknown"
      : classifyPathLatency(latencyMs);

  let score = 100;
  const reasons: string[] = [];
  if (failed) {
    score = 0;
    reasons.push("failing");
  } else if (stale || latencyMs === null) {
    score = 15;
    reasons.push("no recent measurement");
  } else {
    score -= Math.min(60, latencyMs / 10);
    reasons.push(`${Math.round(latencyMs)} ms round trip`);
    if (lossRatio > 0) {
      score -= Math.min(LOSS_PENALTY, lossRatio * 300);
      reasons.push(`${Math.round(lossRatio * 100)}% packet loss`);
    } else {
      reasons.push("no packet loss");
    }
    if (direct === false) {
      score -= RELAY_PENALTY;
      reasons.push("relay route");
    } else if (direct) {
      reasons.push("direct route");
    }
  }

  return {
    kind,
    label: baseLabel(kind, direct),
    quality,
    latencyMs,
    lossRatio,
    direct,
    failed,
    stale,
    score: Math.max(0, Math.round(score)),
    reasons,
  };
}

/**
 * Rank the candidate paths best-first. Ties break on the preferred transport
 * order so the list stays stable between samples.
 */
export function rankStreamPaths(
  observations: readonly PathObservation[],
  now = Date.now(),
): PathAssessment[] {
  const byKind = new Map<StreamPathKind, PathObservation>();
  for (const observation of observations)
    byKind.set(observation.kind, observation);
  const kinds = [...PATH_ORDER, ...byKind.keys()].filter(
    (kind, index, all) => all.indexOf(kind) === index,
  );
  return kinds
    .map((kind) => assessStreamPath(byKind.get(kind), now, kind))
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return PATH_ORDER.indexOf(left.kind) - PATH_ORDER.indexOf(right.kind);
    });
}

export interface ShiftInput {
  current: StreamPathKind;
  ranked: readonly PathAssessment[];
  lastShiftAt?: number;
  now?: number;
}

/**
 * Decide whether the active path should be abandoned for a better one.
 * Shifting needs a clearly better measured alternative and a cooldown so a
 * flapping link cannot thrash the share between transports. A failed active
 * path shifts as soon as any healthy alternative exists.
 */
export function shouldShiftPath({
  current,
  ranked,
  lastShiftAt = 0,
  now = Date.now(),
}: ShiftInput): ShiftDecision {
  const active = ranked.find((entry) => entry.kind === current);
  if (!active) return { shift: false, reason: "active path is unmeasured" };
  const cooledDown = !lastShiftAt || now - lastShiftAt >= SHIFT_COOLDOWN_MS;
  if (active.failed) {
    // A dead path has no fallback quality to compare against: any surviving
    // alternative beats stalling the share.
    const alternative = ranked.find(
      (entry) => entry.kind !== current && !entry.failed,
    );
    if (!alternative)
      return { shift: false, reason: "no alternative path is available" };
    return cooledDown
      ? {
          shift: true,
          reason: `leaving ${active.label}: path failing, ${alternative.label} is available`,
        }
      : {
          shift: false,
          reason: "recently shifted; waiting before another shift",
        };
  }
  const alternative = ranked.find(
    (entry) =>
      entry.kind !== current && entry.quality !== "unknown" && !entry.failed,
  );
  if (!alternative)
    return { shift: false, reason: "no measured alternative path" };
  if (active.quality !== "poor")
    return { shift: false, reason: "active path is healthy enough" };
  if (!cooledDown)
    return {
      shift: false,
      reason: "recently shifted; waiting before another shift",
    };
  if (alternative.score - active.score < SHIFT_SCORE_GAIN)
    return { shift: false, reason: "alternative path is not clearly better" };
  return {
    shift: true,
    reason: `leaving ${active.label} at ${active.latencyMs ?? "?"} ms for ${alternative.label}`,
  };
}

/** Human-readable one-liner for badges and status chips. */
export function pathStatusLabel(assessment: PathAssessment): string {
  if (assessment.failed) return `${assessment.label} · failing`;
  if (assessment.stale || assessment.latencyMs === null)
    return assessment.label;
  const latency = `${Math.round(assessment.latencyMs)} ms`;
  return assessment.quality === "poor"
    ? `${assessment.label} · ${latency} · weak`
    : `${assessment.label} · ${latency}`;
}
