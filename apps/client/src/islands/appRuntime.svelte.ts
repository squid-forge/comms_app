import { api, clearClientInstance, ClientRequestError } from "../lib/api";
import { clearSessionProof } from "../lib/sessionProof";
import { androidBackgroundMessaging } from "../platform/tauri";
import { clearMediaCallSession } from "./mediaCallSession";
import { SvelteMap } from "svelte/reactivity";
import * as actionError from "../lib/actionError";
import {
  type LocalServiceState,
  type SocketState,
  peerConnectionStatus,
  callStatus,
  localServiceStatus,
  storageStatus,
} from "../lib/appPresentation";
import {
  DEFAULT_APPEARANCE,
  type Accent,
  type ContrastMode,
  type ThemeMode,
  type UiScale,
  resolveTheme,
} from "../lib/appearance";
import { type Contact, formatVerificationCode } from "../lib/contacts";
import { DEFAULT_FILE_PRIVACY_PREFERENCES } from "../lib/filePrivacy";
import { type PreferenceLog } from "../lib/localPreferenceWriter";
import { SyncPolicy } from "../lib/syncPolicy";
import {
  type Context,
  type MediaStateSnapshot,
  type MediaView,
  type Message,
  type Notice,
  type PlatformInfo,
  type Transfer,
} from "../lib/types";
import { MediaPipeline } from "./media";
import {
  createUiEntry,
  type UiLogEntry,
  type UiLogLevel,
} from "../lib/uiDiagnostics";
import { InfrastructureMetricsController } from "./infrastructureMetricsController.svelte.js";
import { PairingSetupController } from "./pairingSetupController.svelte.js";
import { didPairingScopeChange } from "../lib/pairingScope";
import * as transferSync from "../lib/transferSync";
import { MessagesController } from "./messagesController.svelte.js";
import { PlatformActionsController } from "./platformActionsController.js";
import { MediaActionsController } from "./mediaActionsController.js";
import { PresentationController } from "./presentationController";
import { ContactsController } from "./contactsController.svelte.js";
import { TransfersController } from "./transfersController.svelte.js";
import { StateSyncController } from "./stateSyncController.svelte.js";

export class AppRuntime {
  constructor(private readonly onSessionEnded = () => {}) {
    // Throttle and congestion warnings surface in the Diagnostics log.
    this.infrastructureMetrics.onWarning = (message, detail) =>
      this.logUi("warning", "media", message, detail);
  }

  context: Context | null = $state<Context | null>(null);
  messages: Message[] = $state<Message[]>([]);
  messagesReady = $state(false);
  transfers: Transfer[] = $state<Transfer[]>([]);
  majorNotice: Notice = $state<Notice>(null);
  minorNotice: Notice = $state<Notice>(null);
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
  private minorNoticeTimer = 0;
  stopped = $state(false);
  sessionEnded = $state(false);
  endingSession = $state(false);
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
  themeMode: ThemeMode = $state(DEFAULT_APPEARANCE.theme);
  accent: Accent = $state(DEFAULT_APPEARANCE.accent);
  customBase = $state("");
  customAccent = $state("");
  contrastMode: ContrastMode = $state(DEFAULT_APPEARANCE.contrast);
  uiScale: UiScale = $state(DEFAULT_APPEARANCE.scale);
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
  historyWindow = $state<
    import("../lib/historyWindow").HistoryWindow | undefined
  >();
  private readonly historyDismissals = new SvelteMap<string, boolean>();
  get historyWarningMuted() {
    return (
      Boolean(this.historyWindow) &&
      this.historyDismissals.get(this.pairingId) === this.historyWindow?.trimmed
    );
  }
  set historyWarningMuted(muted: boolean) {
    if (!muted || !this.historyWindow) {
      this.historyDismissals.delete(this.pairingId);
      return;
    }
    this.historyDismissals.delete(this.pairingId);
    this.historyDismissals.set(this.pairingId, this.historyWindow.trimmed);
    if (this.historyDismissals.size > 64) {
      const oldest = this.historyDismissals.keys().next().value;
      if (oldest !== undefined) this.historyDismissals.delete(oldest);
    }
  }
  callBusy = $state(false);
  storageBusy = $state("");
  confirmDialog = $state<{ ask: (message: string) => Promise<boolean> } | null>(
    null,
  );
  askConfirmation = (message: string) =>
    this.confirmDialog?.ask(message) ?? Promise.resolve(false);
  endSession = async () => {
    if (this.endingSession || this.sessionEnded) return;
    this.endingSession = true;
    try {
      if (
        !(await this.askConfirmation(
          "End this session? Unsaved chats, files, and pairings will be cleared. Saved checkpoints and exported files stay on this device.",
        ))
      )
        return;
      await this.run(async () => {
        await api.endSession();
        if (this.platform?.family === "android") {
          // The bridge can be unavailable while Android changes activities.
          // Session cleanup on the page must proceed after the backend ends.
          void Promise.resolve()
            .then(() => androidBackgroundMessaging(false))
            .catch(() => {});
        }
        this.completeSessionEnd();
      });
    } finally {
      this.endingSession = false;
    }
  };
  completeSessionEnd = () => {
    if (this.sessionEnded) return;
    this.sessionEnded = true;
    this.sync.destroy();
    clearMediaCallSession();
    clearSessionProof();
    clearClientInstance();
    this.context = null;
    this.contacts = [];
    this.messages = [];
    this.transfers = [];
    this.historyDismissals.clear();
    this.historyWindow = undefined;
    this.media = null;
    this.pendingMediaSnapshot = null;
    this.replyingTo = null;
    this.savingFile = null;
    this.handshake = "";
    this.identityName = "";
    this.uiLogs = [];
    this.onSessionEnded();
  };
  recordPreferenceLog = (entry: PreferenceLog) =>
    this.logUi(entry.level, entry.area, entry.message, entry.detail);
  tell = (
    message: string,
    level: "info" | "ok" | "error" = "info",
    detail?: unknown,
    priority: "major" | "minor" = level === "error" ? "major" : "minor",
  ) => {
    if (this.stopped) return;
    this.logUi(
      level === "error" ? "error" : "info",
      "notification",
      message,
      detail,
    );
    if (priority === "major") {
      this.majorNotice = { message, level };
      return;
    }
    clearTimeout(this.minorNoticeTimer);
    this.minorNotice = { message, level };
    this.minorNoticeTimer = window.setTimeout(
      () => (this.minorNotice = null),
      2500,
    );
  };
  dismissMajorNotice = () => {
    this.majorNotice = null;
  };
  clearNotices = () => {
    clearTimeout(this.minorNoticeTimer);
    this.minorNotice = null;
    this.dismissMajorNotice();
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
  INITIAL_SETTINGS_TIMEOUT_MS = 15000;
  NATIVE_SESSION_RECOVERY_TIMEOUT_MS = 5000;
  get peerLabel() {
    return this.context?.settings?.peer?.label || "Not paired";
  }
  get relationshipId() {
    return this.context?.settings?.peer?.relationshipId || "";
  }
  get activeContactName() {
    return (
      this.contacts.find(
        (contact) => contact.relationshipId === this.relationshipId,
      )?.nickname || this.peerLabel
    );
  }
  get pairingId() {
    return this.context?.settings?.peer?.pairingId || "";
  }
  get peerVerified() {
    return Boolean(this.pairingId && this.context?.settings?.peer?.verified);
  }
  get peerStatus() {
    return peerConnectionStatus(
      this.pairingId,
      this.peerVerified,
      this.context?.settings?.peer?.peerCapabilities,
    );
  }
  get peerVerificationCode() {
    return this.pairingId ? formatVerificationCode(this.pairingId) : "";
  }
  get resolvedTheme() {
    return resolveTheme(this.themeMode, this.systemPrefersDark);
  }
  clearPairingScopedClientState = async () => {
    this.messages = [];
    this.historyWindow = undefined;
    this.transferActions.closeMediaViewer();
    this.transferActions.cancelReceiveDestinations();
    for (const transfer of this.transfers) {
      if (transfer.outgoing)
        this.transferActions.fileTransfers.cancel(transfer.transferId);
      if (transfer.previewUrl?.startsWith("blob:"))
        URL.revokeObjectURL(transfer.previewUrl);
    }
    this.transfers = [];
    this.mediaViewer = null;
    this.savingFile = null;
    this.pendingMediaSnapshot = null;
    this.mediaState = { callState: "idle" };
    this.replyingTo = null;
    this.liveAnnouncement = "";
    this.lastMediaError = "";
    this.fileRefreshSequence += 1;
    this.fileRefreshQueued = false;
    clearTimeout(this.fileTimer);
    this.fileTimer = 0;
    try {
      await this.mediaActions
        .ensureMedia()
        ?.reconcileServerState({ callState: "idle" });
    } catch (error) {
      this.logUi(
        "warning",
        "media",
        "Presentation state could not be fully cleared after switching contacts",
        error,
      );
    }
  };
  applyContext = async (nextContext: Context) => {
    if (this.stopped) return;
    const previousPairingId = this.context
      ? this.context.settings.peer.pairingId
      : null;
    // Seed the global identity editor once; afterwards the field is user-owned.
    if (!this.context)
      this.identityName = nextContext.settings.identityConfigured
        ? nextContext.settings.displayName
        : "";
    const pairingChanged = didPairingScopeChange(
      previousPairingId,
      nextContext.settings.peer.pairingId,
    );
    if (pairingChanged) this.messagesReady = false;
    this.context = nextContext;
    this.contactActions.contactRoster.sync(nextContext.settings.contacts);
    this.pairingSetup.synchronizePeer(
      nextContext.settings.peer.pairingId,
      nextContext.settings.peer.verified,
      nextContext.settings.peer.label,
    );
    this.contextMutationSequence += 1;
    if (pairingChanged) await this.clearPairingScopedClientState();
    this.contactActions.synchronizeActiveContact();
  };
  get fileTransferPresentation() {
    return transferSync.fileTransferPresentation(this.messages, this.transfers);
  }
  get callLive() {
    return (
      this.mediaState.callState !== "idle" ||
      (this.mediaState.incoming?.length ?? 0) > 0
    );
  }
  get peerActionsReady() {
    return (
      this.localServiceState === "connected" &&
      Boolean(this.pairingId) &&
      this.peerVerified
    );
  }
  get localStatusLabel() {
    return localServiceStatus(this.localServiceState, this.socketState);
  }
  get localStatusOk() {
    return (
      this.localServiceState === "connected" && this.socketState === "connected"
    );
  }
  get storageLabel() {
    return storageStatus(this.context?.settings?.storage?.mode);
  }
  get callStateLabel() {
    return callStatus(this.mediaState.callState);
  }
  readonly messageActions = new MessagesController(this);
  readonly platformActions = new PlatformActionsController(this);
  readonly mediaActions = new MediaActionsController(this);
  readonly presentation = new PresentationController(this);
  readonly contactActions = new ContactsController(this);
  readonly transferActions = new TransfersController(this);
  readonly sync = new StateSyncController(this);
}
