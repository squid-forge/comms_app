import { ClientRequestError } from "../lib/api";
import * as actionError from "../lib/actionError";
import {
  type LocalServiceState,
  type SocketState,
} from "../lib/appPresentation";
import {
  type Accent,
  type ContrastMode,
  type ThemeMode,
  type UiScale,
} from "../lib/appearance";
import { type Contact } from "../lib/contacts";
import { DEFAULT_FILE_PRIVACY_PREFERENCES } from "../lib/filePrivacy";
import { type PreferenceLog } from "../lib/localPreferenceWriter";
import { SyncPolicy } from "../lib/syncPolicy";
import type {
  Context,
  MediaStateSnapshot,
  MediaView,
  Message,
  Notice,
  PlatformInfo,
  Transfer,
} from "../lib/types";
import { MediaPipeline } from "./media";
import {
  createUiEntry,
  type UiLogEntry,
  type UiLogLevel,
} from "../lib/uiDiagnostics";
import { InfrastructureMetricsController } from "./infrastructureMetricsController.svelte.js";
import { PairingSetupController } from "./pairingSetupController.svelte.js";

export abstract class AppState {
  context: Context | null = $state<Context | null>(null);
  messages: Message[] = $state<Message[]>([]);
  messagesReady = $state(false);
  transfers: Transfer[] = $state<Transfer[]>([]);
  notice: Notice = $state<Notice>(null);
  handshake = $state("");
  platform: PlatformInfo | null = $state<PlatformInfo | null>(null);
  media: MediaPipeline | null = $state<MediaPipeline | null>(null);
  pendingMediaSnapshot: MediaStateSnapshot | null =
    $state<MediaStateSnapshot | null>(null);
  resyncPromise: Promise<void> | null = $state<Promise<void> | null>(null);
  syncPolicy: SyncPolicy | null = $state<SyncPolicy | null>(null);
  contextMutationSequence = $state(0);
  remoteVideo!: HTMLVideoElement;
  localVideo!: HTMLVideoElement;
  remoteFrame!: HTMLImageElement;
  localFrame!: HTMLImageElement;
  remoteProgressiveFrame!: HTMLCanvasElement;
  mediaState: MediaView = $state<MediaView>({ callState: "idle" });
  socketState: SocketState = $state<SocketState>("connecting");
  localServiceState: LocalServiceState = $state<LocalServiceState>("starting");
  localServiceError = $state("");
  settingsRequestFailed = $state(false);
  syncBusy = $state(false);
  fileTimer = $state(0);
  fileRefreshSequence = $state(0);
  fileRefreshPending = $state(false);
  fileRefreshQueued = $state(false);
  noticeTimer = $state(0);
  stopped = $state(false);
  identityName = $state("");
  contacts: Contact[] = $state<Contact[]>([]);
  contactsOpen = $state(false);
  settingsOpen = $state(false);
  pairingSetup = new PairingSetupController();
  infrastructureMetrics = new InfrastructureMetricsController();
  metricsCleanup = () => {};
  replyingTo: Message | null = $state<Message | null>(null);
  uiLogs: UiLogEntry[] = $state<UiLogEntry[]>([]);
  diagnosticsCleanup = $state(() => {});
  mediaViewer: Transfer | null = $state<Transfer | null>(null);
  savingFile: Transfer | null = $state<Transfer | null>(null);
  lastMediaError = $state("");
  lastMediaErrorAt = $state(0);
  themeMode: ThemeMode = $state<ThemeMode>("system");
  accent: Accent = $state<Accent>("blue");
  contrastMode: ContrastMode = $state<ContrastMode>("standard");
  uiScale: UiScale = $state<UiScale>("comfortable");
  removeFileMetadata = $state(
    DEFAULT_FILE_PRIVACY_PREFERENCES.removeMetadataBeforeSending,
  );
  systemPrefersDark = $state(
    typeof window !== "undefined" &&
      window.matchMedia("(prefers-color-scheme: dark)").matches,
  );
  appearanceMediaCleanup = $state(() => {});
  sessionRotationCleanup = $state(() => {});
  liveAnnouncement = $state("");
  identityBusy = $state(false);
  pairingBusy = $state(false);
  unpairBusy = $state(false);
  conversationClearBusy: "" | "local" | "both" = $state<"" | "local" | "both">(
    "",
  );
  conversationBusy = $state(false);
  callBusy = $state(false);
  storageBusy = $state("");
  confirmDialog!: {
    ask: (message: string) => Promise<boolean>;
  };
  askConfirmation = (message: string) => this.confirmDialog.ask(message);
  recordPreferenceLog = (entry: PreferenceLog) =>
    this.logUi(entry.level, entry.area, entry.message, entry.detail);
  tell = (
    message: string,
    level: "info" | "ok" | "error" = "info",
    detail?: unknown,
  ) => {
    clearTimeout(this.noticeTimer);
    this.notice = { message, level };
    this.logUi(
      level === "error" ? "error" : "info",
      "notification",
      message,
      detail,
    );
    this.noticeTimer = window.setTimeout(
      () => (this.notice = null),
      level === "error" ? 7000 : 3500,
    );
  };
  logUi = (
    level: UiLogLevel,
    area: string,
    message: string,
    detail?: unknown,
  ) => {
    this.uiLogs = [
      createUiEntry(level, area, message, detail),
      ...this.uiLogs,
    ].slice(0, 200);
  };
  run = async (fn: () => Promise<unknown>) => {
    this.notice = null;
    try {
      return await fn();
    } catch (error) {
      this.tell(
        actionError.formatUnexpectedActionMessage(error, this.platform?.os),
        "error",
        error instanceof ClientRequestError ? error.diagnosticDetail : error,
      );
    }
  };
  abstract applyContext: (nextContext: Context) => Promise<void>;
  abstract focusComposer: () => void;
  abstract get peerActionsReady(): boolean;
  abstract refreshFiles: (expectedContextSequence?: number) => Promise<void>;
  abstract resyncAfterContextMutation: () => Promise<void>;
  abstract resyncClientState: () => Promise<void>;
  abstract scheduleFileRefresh: (delay?: number) => void;
  abstract unpairPeer: () => Promise<void>;

  INITIAL_SETTINGS_TIMEOUT_MS = 15000;
  NATIVE_SESSION_RECOVERY_TIMEOUT_MS = 5000;
}
