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
  });
}
