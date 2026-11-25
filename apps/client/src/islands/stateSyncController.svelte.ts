import { ClientRequestError, api, observeApiRequests } from "../lib/api";
import { SyncPolicy } from "../lib/syncPolicy";
import type { WebSocketEvent } from "../lib/types";
import { applyHistoryBoundary, type HistoryWindow } from "../lib/historyWindow";
import * as messageDelivery from "../lib/messageDelivery";
import { SvelteDate } from "svelte/reactivity";
import { readAppearance } from "../lib/appearance";
import { settleWithin } from "../lib/bootstrapDeadline";
import { upsertContact } from "../lib/contacts";
import { readFilePrivacyPreferences } from "../lib/filePrivacy";
import { incomingConsentOffer } from "../lib/fileConsent";
import {
  recoverNativeSession,
  shouldAttemptNativeSessionRecovery,
} from "../lib/nativeSessionRecovery";
import { rotateSessionPeriodically } from "../lib/sessionRotation";
import { SIDEBAR_STATE_KEY, readSidebarState } from "../lib/uiLayout";
import { ClientConnectionController } from "./clientConnection";
import { detectPlatform } from "../platform";
import { tauriIssueBootstrap } from "../platform/tauri";
import { installGlobalUiErrorCapture } from "../lib/uiDiagnostics";
import type { AppRuntime } from "./appRuntime.svelte.js";

export class StateSyncController {
  constructor(private readonly host: AppRuntime) {
    this.connection = new ClientConnectionController({
      issueTicket: api.wsTicket,
      socketUrl: () => {
        const protocol = location.protocol === "https:" ? "wss:" : "ws:";
        return `${protocol}//${location.host}/ws/client`;
      },
      getPairingId: () => this.host.context?.settings.peer.pairingId || "",
      onStateChange: (state) => {
        this.host.socketState = state;
        this.host.infrastructureMetrics.setSocketState(state);
      },
      onMessageBytes: (bytes) =>
        this.host.infrastructureMetrics.recordSocketBytes(bytes),
      onOpenMetric: (durationMs) =>
        this.host.infrastructureMetrics.recordSocketOpen(durationMs),
      onEvent: this.handleClientEvent,
      onConnected: () => void this.resyncClientState(),
      onSessionEnded: () => this.host.completeSessionEnd(),
      onInvalidEvent: () =>
        this.host.tell("An invalid app update was ignored.", "error"),
      onLog: (level, message, detail) =>
        this.host.logUi(level, "network", message, detail),
    });
  }
  resyncClientState = async (): Promise<void> => {
    if (this.host.stopped) return;
    if (this.host.resyncPromise) return this.host.resyncPromise;
    const work = (async () => {
      this.host.syncBusy = true;
      let partialSyncFailure = false;
      const startingContextSequence = this.host.contextMutationSequence;
      let settingsAvailable = false;
      try {
        const settingsResult = await settleWithin(
          api.settings(),
          this.host.INITIAL_SETTINGS_TIMEOUT_MS,
        );
        if (!("value" in settingsResult)) {
          throw new ClientRequestError(
            "The app did not respond in time. Retry the connection.",
            `GET /api/client/settings exceeded the ${this.host.INITIAL_SETTINGS_TIMEOUT_MS}ms startup deadline`,
          );
        }
        const settings = settingsResult.value;
        if (
          this.host.stopped ||
          startingContextSequence !== this.host.contextMutationSequence
        )
          return;
        await this.host.applyContext(settings);
        settingsAvailable = true;
        this.host.settingsRequestFailed = false;
        this.host.localServiceState = "connected";
        this.host.localServiceError = "";
      } catch (error) {
        if (this.host.stopped) return;
        this.host.settingsRequestFailed = true;
        this.host.localServiceState =
          error instanceof ClientRequestError &&
          (error.status === 401 || error.status === 403)
            ? "unauthorized"
            : this.host.context
              ? "degraded"
              : "disconnected";
        this.host.localServiceError =
          error instanceof Error
            ? error.message
            : "The local service is unavailable.";
        this.host.logUi(
          "warning",
          "network",
          "Local client resynchronization failed",
          error instanceof ClientRequestError ? error.diagnosticDetail : error,
        );
        return;
      }
      const synchronizedContextSequence = this.host.contextMutationSequence;
      const [messagesResult, mediaResult] = await Promise.allSettled([
        api.messages(),
        api.mediaState(),
      ]);
      if (
        this.host.stopped ||
        synchronizedContextSequence !== this.host.contextMutationSequence
      )
        return;
      if (messagesResult.status === "fulfilled") {
        if (
          messagesResult.value.pairingId !==
          (this.host.context?.settings.peer.pairingId || "")
        )
          return;
        this.host.messages = messageDelivery.reconcileDeliveryMessages(
          messagesResult.value.messages || [],
          this.host.messages,
        );
        this.host.messagesReady = true;
        this.applyHistoryWindow(messagesResult.value.history);
        if (
          this.host.replyingTo &&
          !this.host.messages.some(
            (message) => message.messageId === this.host.replyingTo?.messageId,
          )
        )
          this.host.replyingTo = null;
      } else if (settingsAvailable) {
        // The initial history request has settled. Let the timeline restore its
        // best available view instead of leaving live messages in limbo until a
        // later retry succeeds.
        this.host.messagesReady = true;
        partialSyncFailure = true;
        this.host.logUi(
          "warning",
          "network",
          "Message resynchronization failed",
          messagesResult.reason,
        );
      }
      if (mediaResult.status === "fulfilled") {
        const pipeline = this.host.mediaActions.ensureMedia();
        if (pipeline) {
          try {
            await pipeline.reconcileServerState(mediaResult.value);
          } catch (error) {
            partialSyncFailure = true;
            this.host.logUi(
              "warning",
              "media",
              "Presentation-state reconciliation failed",
              error,
            );
          }
        } else {
          this.host.pendingMediaSnapshot = mediaResult.value;
        }
      } else if (settingsAvailable) {
        partialSyncFailure = true;
        this.host.logUi(
          "warning",
          "media",
          "Presentation-state resynchronization failed",
          mediaResult.reason,
        );
      }
      await this.host.transferActions
        .refreshFiles(synchronizedContextSequence)
        .catch((error) => {
          if (synchronizedContextSequence !== this.host.contextMutationSequence)
            return;
          if (settingsAvailable) {
            partialSyncFailure = true;
            this.host.logUi(
              "warning",
              "files",
              "Transfer resynchronization failed",
              error,
            );
          }
        });
      if (settingsAvailable && partialSyncFailure) {
        this.host.localServiceState = "degraded";
        this.host.localServiceError =
          "Some conversation state could not be refreshed. Retry before starting another action.";
      }
    })();
    this.host.resyncPromise = work;
    try {
      await work;
    } finally {
      if (this.host.resyncPromise === work) this.host.resyncPromise = null;
      this.host.syncBusy = false;
    }
  };
  resyncAfterContextMutation = async () => {
    // A visibility/WebSocket resync that started for the previous contact is
    // allowed to finish and self-discard via its context sequence. Then start
    // an authoritative fetch for the newly selected relationship.
    if (this.host.resyncPromise) await this.host.resyncPromise;
    await this.resyncClientState();
    if (
      !this.host.messagesReady &&
      this.host.context?.settings.peer.pairingId
    ) {
      await this.resyncClientState();
    }
  };
  retryConnection = async () => {
    if (this.host.syncBusy) return;
    let nativeRecoveryAttempted = false;
    if (
      this.host.localServiceState === "unauthorized" ||
      (!this.host.context && this.host.localServiceState === "disconnected")
    ) {
      nativeRecoveryAttempted = true;
      const recovery = await settleWithin(
        recoverNativeSession(tauriIssueBootstrap, (url) =>
          window.location.replace(url),
        ).catch((error) => {
          this.host.logUi(
            "warning",
            "network",
            "Native session recovery could not be started",
            error,
          );
          return false;
        }),
        this.host.NATIVE_SESSION_RECOVERY_TIMEOUT_MS,
      );
      if ("value" in recovery && recovery.value) return;
      if (!("value" in recovery)) {
        this.host.logUi(
          "warning",
          "network",
          "Native session recovery timed out",
        );
      }
    }
    if (this.host.socketState !== "connected") this.connection.retry();
    await this.resyncClientState();
    if (
      !nativeRecoveryAttempted &&
      shouldAttemptNativeSessionRecovery(
        this.host.localServiceState,
        this.host.settingsRequestFailed,
      )
    ) {
      const recovery = await settleWithin(
        recoverNativeSession(tauriIssueBootstrap, (url) =>
          window.location.replace(url),
        ).catch((error) => {
          this.host.logUi(
            "warning",
            "network",
            "Native session recovery could not be started",
            error,
          );
          return false;
        }),
        this.host.NATIVE_SESSION_RECOVERY_TIMEOUT_MS,
      );
      if ("value" in recovery && recovery.value) return;
      if (!("value" in recovery)) {
        this.host.logUi(
          "warning",
          "network",
          "Native session recovery timed out",
        );
      }
    }
    if (this.host.localServiceState === "connected")
      this.host.tell("App connection restored.", "ok");
  };
  resyncVisibleState = () => {
    if (document.visibilityState !== "visible") return;
    if (this.host.syncPolicy) void this.host.syncPolicy.visibilityChanged();
    else void this.resyncClientState();
  };
  handleClientEvent = (data: WebSocketEvent) => {
    if (this.host.stopped) return;
    if (data.type === "settings") {
      if (this.host.context)
        void this.host.applyContext({
          ...this.host.context,
          settings: data.settings,
        });
      else void this.resyncClientState();
    }
    if (data.type === "resync_required") {
      this.host.logUi(
        "warning",
        "network",
        "WebSocket events were skipped; resynchronizing state",
      );
      void this.resyncClientState();
    }
    const eventPairingId = "pairingId" in data ? data.pairingId : "";
    if (
      eventPairingId &&
      eventPairingId !== (this.host.context?.settings.peer.pairingId || "")
    ) {
      if (
        data.type === "peer_message" &&
        data.message?.direction === "received"
      ) {
        const inactive = this.host.contacts.find(
          (contact) => contact.pairingId === eventPairingId,
        );
        if (inactive && Date.now() - Date.parse(inactive.lastSeenAt) >= 60000) {
          this.host.contactActions.contactRoster.update(
            upsertContact(this.host.contacts, {
              ...inactive,
              lastSeenAt: new SvelteDate().toISOString(),
            }),
          );
        }
        this.host.liveAnnouncement = `New message from ${inactive?.nickname || data.message.fromDisplayName || "a contact"}`;
      }
      // Inactive relationship events are durably retained by the backend and
      // loaded when that contact is selected; never mix them into this view.
      return;
    }
    if (data.type === "conversation_cleared") {
      const notifyPeerClear = !this.host.conversationClearBusy;
      void this.host.clearPairingScopedClientState().then(() => {
        if (notifyPeerClear)
          this.host.tell(
            "Your contact cleared this chat; pairing retained",
            "info",
          );
      });
    }
    if (data.type === "file_transfer" && data.transfer) {
      const eventTransfer = data.transfer;
      // The event is explicitly direction-scoped: it always describes the
      // receiver's inbound state. Replace only the incoming slot for this id
      // so a concurrent outgoing transfer can keep sharing it.
      const [authoritative] =
        this.host.transferActions.hydrateIncomingTransfers([eventTransfer]);
      if (!authoritative) return;
      this.host.transfers = this.host.transferActions.capTransferList([
        ...this.host.transfers.filter(
          (transfer) =>
            transfer.transferId !== authoritative.transferId ||
            transfer.outgoing,
        ),
        authoritative,
      ]);
      this.host.logUi(
        "debug",
        "files",
        `${authoritative.transferId}: receiver acknowledged ${authoritative.receivedChunks}/${authoritative.totalChunks} chunks${authoritative.complete ? " (complete)" : ""}`,
      );
      this.host.transferActions.scheduleFileRefresh(
        authoritative.complete ? 15000 : 1000,
      );
      if (authoritative.complete)
        this.host.logUi("info", "files", "Incoming transfer completed");
      this.host.transferActions.saveToReceiveDestination(authoritative);
    }
    if (data.type === "peer_message" && data.message) {
      const kind =
        typeof data.message.payload?.kind === "string"
          ? data.message.payload.kind
          : "";
      if (kind.startsWith("iroh_media_")) {
        this.host.mediaActions
          .ensureMedia()
          ?.handlePayload(data.message.payload);
      } else if (kind === "file_chunk" || kind === "file_chunk_batch") {
        // Refresh disk state so skipped/coalesced events cannot leave stale progress.
        void this.host.transferActions
          .refreshFiles()
          .catch((error) =>
            this.host.logUi(
              "warning",
              "files",
              "Transfer progress refresh failed",
              error,
            ),
          );
      } else if (kind === "file_transfer_control") {
        const transfer = this.host.transfers.find(
          (item) => item.transferId === data.message.payload.transferId,
        );
        if (transfer && typeof data.message.payload.paused === "boolean")
          this.host.transferActions.fileTransfers.handlePeerControl(
            transfer,
            data.message.payload.paused,
          );
      } else if (kind === "file_transfer_status") {
        // The receiver pushed a completion report the sender's own delivery
        // loop may have missed. The paired offer-message broadcast carries
        // the rendered status; reconcile durable spool state from disk.
        void this.host.transferActions
          .refreshFiles()
          .catch((error) =>
            this.host.logUi(
              "warning",
              "files",
              "Receiver status report could not be reconciled",
              error,
            ),
          );
      } else {
        if (
          kind === "file_offer" &&
          data.message.direction === "received" &&
          !incomingConsentOffer(data.message)
        ) {
          this.host.transferActions.applyIncomingOffer(data.message.payload);
          void this.host.transferActions
            .refreshFiles()
            .catch((error) =>
              this.host.logUi(
                "warning",
                "files",
                "Could not initialize an incoming transfer",
                error,
              ),
            );
        }
        if (
          kind === "chat" &&
          data.message.direction === "sent" &&
          data.message.payload.clientMessageId
        )
          this.host.messageActions.acknowledgeOutgoingMessage(data.message);
        else this.host.messageActions.upsertMessage(data.message);
        if (
          data.message.direction === "received" ||
          data.message.direction === "sent"
        )
          this.host.contactActions.rememberContact();
      }
    }
    if (data.type === "message_deleted" && data.message?.messageId)
      this.host.messageActions.applyMessageDeletion(data.message);
    if ("history" in data && data.history)
      this.applyHistoryWindow(data.history);
  };

  private applyHistoryWindow(next: HistoryWindow | undefined) {
    if (!next) return;
    const previous = this.host.historyWindow;
    if (!next.nearLimit) this.host.historyWarningMuted = false;
    if (next.nearLimit && !previous?.nearLimit)
      this.host.transferActions.releaseIdlePreviews();
    this.host.historyWindow = next;
    this.host.messages = applyHistoryBoundary(this.host.messages, next);
    if (
      this.host.replyingTo &&
      !this.host.messages.some(
        (entry) => entry.messageId === this.host.replyingTo?.messageId,
      )
    )
      this.host.replyingTo = null;
  }
  connection: ClientConnectionController;
  mount = () => {
    this.host.metricsCleanup = observeApiRequests((metric) =>
      this.host.infrastructureMetrics.recordApi(metric),
    );
    this.host.infrastructureMetrics.start();
    this.host.diagnosticsCleanup = installGlobalUiErrorCapture(
      (entry) =>
        (this.host.uiLogs = [entry, ...this.host.uiLogs].slice(0, 200)),
    );
    try {
      const appearance = readAppearance(localStorage);
      this.host.themeMode = appearance.theme;
      this.host.customBase = appearance.customBase ?? "";
      this.host.customAccent = appearance.customAccent ?? "";
      this.host.accent = appearance.accent;
      this.host.contrastMode = appearance.contrast;
      this.host.uiScale = appearance.scale;
      this.host.removeFileMetadata =
        readFilePrivacyPreferences(localStorage).removeMetadataBeforeSending;
      ({
        contactsOpen: this.host.contactsOpen,
        settingsOpen: this.host.settingsOpen,
      } = readSidebarState(localStorage.getItem(SIDEBAR_STATE_KEY)));
    } catch (error) {
      this.host.logUi(
        "warning",
        "preferences",
        "Local UI preferences could not be read",
        error,
      );
    }
    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const syncColorScheme = () =>
      (this.host.systemPrefersDark = colorScheme.matches);
    syncColorScheme();
    colorScheme.addEventListener("change", syncColorScheme);
    this.host.appearanceMediaCleanup = () =>
      colorScheme.removeEventListener("change", syncColorScheme);
    this.host.logUi("info", "lifecycle", "UI mounted");
    this.host.syncPolicy = new SyncPolicy({
      sync: async () => {
        await this.resyncClientState();
        return this.host.localServiceState === "connected";
      },
      isVisible: () => document.visibilityState === "visible",
      hasPeer: () => Boolean(this.host.context?.settings.peer.pairingId),
    });
    this.host.syncPolicy.start();
    this.host.sessionRotationCleanup = rotateSessionPeriodically();
    this.connection.start();
    void this.resyncClientState();
    void Promise.allSettled([detectPlatform(), api.handshake()]).then(
      ([platformResult, handshakeResult]) => {
        if (this.host.stopped) return;
        if (platformResult.status === "fulfilled")
          this.host.platform = platformResult.value;
        else
          this.host.logUi(
            "warning",
            "platform",
            "Platform detection failed",
            platformResult.reason,
          );
        if (handshakeResult.status === "fulfilled") {
          this.host.handshake = handshakeResult.value.handshakeLink || "";
          if (
            this.host.pairingSetup.active &&
            this.host.pairingSetup.step === 1
          )
            this.host.pairingSetup.rememberHandshake(this.host.handshake);
        } else
          this.host.logUi(
            "warning",
            "network",
            "Handshake link could not be loaded",
            handshakeResult.reason,
          );
        this.host.logUi("info", "lifecycle", "Initial client state loaded");
      },
    );
    this.host.transferActions.scheduleFileRefresh(1000);
    window.addEventListener("pageshow", this.resyncVisibleState);
    document.addEventListener("visibilitychange", this.resyncVisibleState);
    document.addEventListener(
      "visibilitychange",
      this.stopHiddenAndroidCapture,
    );
    window.addEventListener(
      "secure-comms-background",
      this.stopBackgroundCapture,
    );
    window.addEventListener(
      "pagehide",
      this.host.transferActions.cancelReceiveDestinations,
    );
  };
  private stopBackgroundCapture = () => {
    void this.host.media?.hangup().catch(() => {});
  };
  private stopHiddenAndroidCapture = () => {
    if (document.hidden && this.host.platform?.os === "android")
      this.stopBackgroundCapture();
  };
  destroy = () => {
    this.host.stopped = true;
    this.host.contextMutationSequence += 1;
    this.host.fileRefreshSequence += 1;
    this.host.fileRefreshQueued = false;
    this.host.syncPolicy?.stop();
    this.host.syncPolicy = null;
    this.host.sessionRotationCleanup();
    this.connection.stop();
    this.host.metricsCleanup();
    this.host.infrastructureMetrics.stop();
    clearTimeout(this.host.fileTimer);
    clearTimeout(this.host.noticeTimer);
    window.removeEventListener("pageshow", this.resyncVisibleState);
    document.removeEventListener("visibilitychange", this.resyncVisibleState);
    document.removeEventListener(
      "visibilitychange",
      this.stopHiddenAndroidCapture,
    );
    window.removeEventListener(
      "secure-comms-background",
      this.stopBackgroundCapture,
    );
    window.removeEventListener(
      "pagehide",
      this.host.transferActions.cancelReceiveDestinations,
    );
    this.host.media?.destroy?.();
    this.host.diagnosticsCleanup();
    this.host.appearanceMediaCleanup();
    this.host.transferActions.closeMediaViewer();
    this.host.transferActions.cancelReceiveDestinations();
    for (const transfer of this.host.transfers) {
      if (transfer.outgoing)
        this.host.transferActions.fileTransfers.cancel(transfer.transferId);
      if (transfer.previewUrl?.startsWith("blob:"))
        URL.revokeObjectURL(transfer.previewUrl);
    }
  };
}
