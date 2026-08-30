import type { InfrastructureMetricsView } from "./infrastructureMetrics.ts";
import type { UiLogEntry } from "./uiDiagnostics.ts";
import { formatUiReport } from "./uiDiagnostics.ts";
import type { PlatformInfo, Transfer } from "./types.ts";

interface AppDiagnosticsInput {
  entries: UiLogEntry[];
  paired: boolean;
  socketState: string;
  localServiceState: string;
  callState: string;
  remoteMediaReady: boolean;
  messageCount: number;
  transfers: Transfer[];
  platform: PlatformInfo | null;
  infrastructure: InfrastructureMetricsView;
}

export function formatAppDiagnostics(input: AppDiagnosticsInput): string {
  return formatUiReport([...input.entries].reverse(), {
    activeView: "messages-and-presentations",
    paired: input.paired,
    socketState: input.socketState,
    localServiceState: input.localServiceState,
    callState: input.callState,
    remoteMediaReady: input.remoteMediaReady,
    messageCount: input.messageCount,
    transferCount: input.transfers.length,
    incompleteTransfers: input.transfers.filter(
      (transfer) => !transfer.complete && !transfer.removed,
    ).length,
    platform: input.platform
      ? {
          runtime: input.platform.runtime,
          os: input.platform.os,
          family: input.platform.family,
        }
      : "unknown",
    infrastructure: {
      health: input.infrastructure.health,
      bottleneck: input.infrastructure.bottleneck,
      peerUploadBps: Math.round(input.infrastructure.uploadBps),
      peerDownloadBps: Math.round(input.infrastructure.downloadBps),
      peerRttMs: Math.round(input.infrastructure.peerRttMs),
      localServiceRttMs: Math.round(input.infrastructure.localRttMs),
      eventLoopLagMs: Math.round(input.infrastructure.eventLoopLagMs),
      encoderMs: Math.round(input.infrastructure.encoderMs),
      targetVideoBps: Math.round(input.infrastructure.targetVideoBps),
      compressionPressure: Number(
        input.infrastructure.compressionPressure.toFixed(2),
      ),
      compressionRatio: Number(
        input.infrastructure.compressionRatio.toFixed(1),
      ),
      mediaQueue: `${input.infrastructure.mediaQueueDepth}/${input.infrastructure.mediaQueueCapacity}`,
      droppedMediaItems: input.infrastructure.droppedMediaItems,
      failedPeerRequests: input.infrastructure.failedPeerRequests,
      historySamples: input.infrastructure.history.length,
    },
  });
}
