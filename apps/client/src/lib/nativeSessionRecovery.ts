import { isLoopbackBackendUrl } from "./bootstrapUrl.ts";
import type { LocalServiceState } from "./appPresentation.ts";

export function shouldAttemptNativeSessionRecovery(
  serviceState: LocalServiceState,
  settingsRequestFailed: boolean,
): boolean {
  return (
    serviceState === "unauthorized" ||
    serviceState === "disconnected" ||
    (serviceState === "degraded" && settingsRequestFailed)
  );
}

/**
 * Ask the trusted native bridge for a fresh one-use session and navigate only
 * to the strictly validated loopback bootstrap route it returns. Browser-only
 * test sessions return false and keep using ordinary API/socket reconnects.
 */
export async function recoverNativeSession(
  issueBootstrap: () => Promise<string | null>,
  navigate: (url: string) => void,
): Promise<boolean> {
  const bootstrapUrl = await issueBootstrap();
  if (!bootstrapUrl || !isLoopbackBackendUrl(bootstrapUrl)) return false;
  navigate(bootstrapUrl);
  return true;
}
