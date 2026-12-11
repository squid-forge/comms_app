import { formatAppDiagnostics } from "../lib/appDiagnostics";
import {
  androidStorageDirectory,
  chooseAndroidStorageDirectory,
  clearAndroidStorageDirectory,
  copySensitiveText,
} from "../platform/tauri";
import type { UiLogEntry } from "../lib/uiDiagnostics";
import type { AppRuntime } from "./appRuntime.svelte.js";

export class PlatformActionsController {
  constructor(private readonly host: AppRuntime) {}
  /** Copy a diagnostics report; pass `entries` to copy one log tab only. */
  copyFeedbackReport = (entries?: UiLogEntry[]) => {
    const report = formatAppDiagnostics({
      entries: entries ?? this.host.uiLogs,
      paired: Boolean(this.host.context?.settings?.peer?.pairingId),
      socketState: this.host.socketState,
      localServiceState: this.host.localServiceState,
      callState: this.host.mediaState.callState,
      remoteMediaReady: Boolean(this.host.mediaState.remoteReady),
      messageCount: this.host.messages.length,
      transfers: this.host.transfers,
      platform: this.host.platform,
      infrastructure: this.host.infrastructureMetrics.view,
    });
    void this.copyText(report, "Logs copied.");
  };
  refreshAndroidStorageStatus = async () => {
    const storage = await androidStorageDirectory();
    if (!storage || !this.host.platform) return;
    this.host.platform = {
      ...this.host.platform,
      storage: { directoryScoped: true, ...storage },
    };
  };
  chooseAndroidSaveDirectory = async () => {
    if (this.host.storageBusy) return false;
    this.host.storageBusy = "choose";
    try {
      const result = await chooseAndroidStorageDirectory();
      await this.refreshAndroidStorageStatus();
      if (result?.cancelled) return false;
      if (result?.configured)
        this.host.tell(`Save folder: ${result.label || "selected"}`, "ok");
      return result?.configured === true;
    } finally {
      this.host.storageBusy = "";
    }
  };
  clearAndroidSaveDirectory = async () => {
    if (
      !(await this.host.askConfirmation(
        "Remove access to the save folder? Files already saved there will remain.",
      ))
    )
      return;
    if (this.host.storageBusy) return;
    this.host.storageBusy = "clear";
    try {
      await clearAndroidStorageDirectory();
      await this.refreshAndroidStorageStatus();
      this.host.tell("Save folder access removed.", "ok");
    } finally {
      this.host.storageBusy = "";
    }
  };
  ensureUserSaveTarget = async () => {
    if (!this.host.platform?.storage.directoryScoped) return true;
    if ((await androidStorageDirectory())?.configured) return true;
    return this.chooseAndroidSaveDirectory();
  };
  copyText = async (value: string, message = "Copied to clipboard.") => {
    if (!value) return;
    try {
      const nativeCopy = copySensitiveText(value);
      if (nativeCopy && (await nativeCopy)) {
        this.host.tell(message, "ok");
        return;
      }
      if (!navigator.clipboard)
        throw new Error("Clipboard access is unavailable.");
      await navigator.clipboard.writeText(value);
      this.host.tell(message, "ok");
    } catch {
      this.host.tell(
        "Clipboard access is unavailable. Try copying again.",
        "error",
      );
    }
  };
}
