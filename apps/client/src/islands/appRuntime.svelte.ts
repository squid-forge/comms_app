import { ClientRequestError } from "../lib/api";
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
  customBase = $state("");
  customAccent = $state("");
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
  confirmDialog = $state<{ ask: (message: string) => Promise<boolean> } | null>(
    null,
  );
  askConfirmation = (message: string) =>
    this.confirmDialog?.ask(message) ?? Promise.resolve(false);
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
      this.mediaState.callState !== "idle" || Boolean(this.mediaState.incoming)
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
