import type { Transfer } from "./types.js";

const RATE_SMOOTHING = 0.35;

/** Update a transfer's chunk-rate estimate from authoritative progress. */
export function updateTransferEta(
  transfer: Transfer,
  acknowledgedChunks: number,
  observedAt = Date.now(),
): void {
  const total = Math.max(1, Math.floor(Number(transfer.totalChunks) || 1));
  const acknowledged = Math.min(
    total,
    Math.max(0, Math.floor(Number(acknowledgedChunks) || 0)),
  );
  const previousChunks = transfer.etaSampleChunks;
  const previousAt = transfer.etaSampleAt;

  if (transfer.complete || acknowledged >= total) {
    transfer.etaSampleChunks = acknowledged;
    transfer.etaSampleAt = observedAt;
    delete transfer.etaSeconds;
    return;
  }

  if (transfer.paused) {
    transfer.etaSampleChunks = acknowledged;
    transfer.etaSampleAt = observedAt;
    delete transfer.etaSeconds;
    return;
  }

  if (
    previousChunks === undefined ||
    previousAt === undefined ||
    acknowledged < previousChunks
  ) {
    transfer.etaSampleChunks = acknowledged;
    transfer.etaSampleAt = observedAt;
    delete transfer.etaSeconds;
    return;
  }

  if (acknowledged <= previousChunks) return;
  const elapsedSeconds = (observedAt - previousAt) / 1_000;
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds <= 0) return;

  const instantaneousRate = (acknowledged - previousChunks) / elapsedSeconds;
  const previousRate = transfer.chunksPerSecond;
  transfer.chunksPerSecond =
    previousRate && Number.isFinite(previousRate) && previousRate > 0
      ? previousRate * (1 - RATE_SMOOTHING) + instantaneousRate * RATE_SMOOTHING
      : instantaneousRate;
  transfer.etaSampleChunks = acknowledged;
  transfer.etaSampleAt = observedAt;
  transfer.etaSeconds = Math.max(
    1,
    Math.ceil((total - acknowledged) / transfer.chunksPerSecond),
  );
}

export function transferEtaLabel(transfer: Transfer | null): string {
  if (!transfer || transfer.complete) return "";
  if (transfer.paused) return "ETA paused";
  const seconds = Math.ceil(Number(transfer.etaSeconds));
  if (!Number.isFinite(seconds) || seconds <= 0) {
    return transfer.receivedChunks > 0 ? "Calculating ETA…" : "";
  }
  return `ETA ${formatDuration(seconds)}`;
}

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3_600) {
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder ? `${minutes}m ${remainder}s` : `${minutes}m`;
  }
  const hours = Math.floor(seconds / 3_600);
  const minutes = Math.ceil((seconds % 3_600) / 60);
  return minutes ? `${hours}h ${minutes}m` : `${hours}h`;
}
