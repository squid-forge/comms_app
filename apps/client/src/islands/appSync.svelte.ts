import { SvelteDate, SvelteMap } from "svelte/reactivity";
import { api, ClientRequestError, observeApiRequests } from "../lib/api";
import {
  callStatus,
  localServiceStatus,
  storageStatus,
} from "../lib/appPresentation";
import { readAppearance } from "../lib/appearance";
import { settleWithin } from "../lib/bootstrapDeadline";
import { upsertContact } from "../lib/contacts";
import { readFilePrivacyPreferences } from "../lib/filePrivacy";
import * as messageDelivery from "../lib/messageDelivery";
import {
  recoverNativeSession,
  shouldAttemptNativeSessionRecovery,
} from "../lib/nativeSessionRecovery";
import { rotateSessionPeriodically } from "../lib/sessionRotation";
import { SyncPolicy } from "../lib/syncPolicy";
import { SIDEBAR_STATE_KEY, readSidebarState } from "../lib/uiLayout";
import * as transferSync from "../lib/transferSync";
import type { MessagePayload, Transfer, WebSocketEvent } from "../lib/types";
import { ClientConnectionController } from "./clientConnection";
import { detectPlatform } from "../platform";
import { tauriIssueBootstrap } from "../platform/tauri";
import { installGlobalUiErrorCapture } from "../lib/uiDiagnostics";
import { AppInteractions } from "./appInteractions.svelte.js";

export class AppSync extends AppInteractions {
  private readonly statusQueryAttemptedAt = new SvelteMap<string, number>();
  private static readonly STATUS_QUERY_RETRY_MS = 60_000;

  override refreshFiles = async (
    expectedContextSequence = this.contextMutationSequence,
  ) => {
    if (this.fileRefreshPending) {
      this.fileRefreshQueued = true;
      return;
    }
    this.fileRefreshPending = true;
    const sequence = ++this.fileRefreshSequence;
    try {
      const data = await api.fileResume();
      if (
        sequence !== this.fileRefreshSequence ||
        expectedContextSequence !== this.contextMutationSequence
      )
        return;
      const refreshed = this.hydrateIncomingTransfers(data.resumes || []);
      const reconciled = transferSync.reconcileResumedTransfers(
        this.transfers,
        refreshed,
        data.outgoingResumes || [],
      );
      this.transfers = this.capTransferList(reconciled.items);
      reconciled.outgoingToResume.forEach((transfer) =>
        this.fileTransfers.resumeStored(transfer),
      );
      this.queryStaleOutgoingTransfers(reconciled.outgoingToResume);
      this.scheduleFileRefresh();
    } finally {
      this.fileRefreshPending = false;
      if (this.fileRefreshQueued) {
        this.fileRefreshQueued = false;
        void this.refreshFiles().catch((error) =>
          this.logUi(
            "warning",
            "files",
            "Queued transfer refresh failed",
            error,
          ),
        );
      }
    }
  };

  /**
   * Ask the receiver directly for transfers the local resume loop cannot
   * redeliver (paused or without a complete local staging). This heals a
   * completion whose delivery response and pushed report were both lost;
   * backend startup recovery covers the same gap without a visible tab.
   */
  private queryStaleOutgoingTransfers(resuming: Transfer[]) {
    if (!this.peerActionsReady) return;
    const now = Date.now();
    for (const transfer of this.transfers) {
      if (
        !transfer.outgoing ||
        transfer.complete ||
        transfer.removed ||
        resuming.some(
          (candidate) => candidate.transferId === transfer.transferId,
        ) ||
        now - (this.statusQueryAttemptedAt.get(transfer.transferId) ?? 0) <
          AppSync.STATUS_QUERY_RETRY_MS
      )
        continue;
      this.statusQueryAttemptedAt.set(transfer.transferId, now);
      void api
        .fileTransferStatus(transfer.transferId)
        .then((result) => {
          if (result?.complete) void this.refreshFiles();
        })
        .catch((error) =>
          this.logUi(
            "debug",
            "files",
            "Receiver status query could not be delivered",
            error,
          ),
        );
    }
  }
  override resyncClientState = async (): Promise<void> => {
    if (this.resyncPromise) return this.resyncPromise;
    const work = (async () => {
      this.syncBusy = true;
      let partialSyncFailure = false;
      const startingContextSequence = this.contextMutationSequence;
      let settingsAvailable = false;
      try {
        const settingsResult = await settleWithin(
          api.settings(),
          this.INITIAL_SETTINGS_TIMEOUT_MS,
        );
        if (!("value" in settingsResult)) {
          throw new ClientRequestError(
            "The local service did not respond in time. Retry the connection.",
            `GET /api/client/settings exceeded the ${this.INITIAL_SETTINGS_TIMEOUT_MS}ms startup deadline`,
          );
        }
        const settings = settingsResult.value;
        if (startingContextSequence !== this.contextMutationSequence) return;
        await this.applyContext(settings);
        settingsAvailable = true;
        this.settingsRequestFailed = false;
        this.localServiceState = "connected";
        this.localServiceError = "";
      } catch (error) {
        this.settingsRequestFailed = true;
        this.localServiceState =
          error instanceof ClientRequestError &&
          (error.status === 401 || error.status === 403)
            ? "unauthorized"
            : this.context
              ? "degraded"
              : "disconnected";
        this.localServiceError =
          error instanceof Error
            ? error.message
            : "The local service is unavailable.";
        this.logUi(
          "warning",
          "network",
          "Local client resynchronization failed",
          error instanceof ClientRequestError ? error.diagnosticDetail : error,
        );
        return;
      }
      const synchronizedContextSequence = this.contextMutationSequence;
      const [messagesResult, mediaResult] = await Promise.allSettled([
        api.messages(),
        api.mediaState(),
      ]);
      if (synchronizedContextSequence !== this.contextMutationSequence) return;
      if (messagesResult.status === "fulfilled") {
        if (
          messagesResult.value.pairingId !==
          (this.context?.settings.peer.pairingId || "")
        )
          return;
        this.messages = messageDelivery.reconcileDeliveryMessages(
          messagesResult.value.messages || [],
          this.messages,
        );
        this.messagesReady = true;
        if (
          this.replyingTo &&
          !this.messages.some(
            (message) => message.messageId === this.replyingTo?.messageId,
          )
        )
          this.replyingTo = null;
      } else if (settingsAvailable) {
        // The initial history request has settled. Let the timeline restore its
        // best available view instead of leaving live messages in limbo until a
        // later retry succeeds.
        this.messagesReady = true;
        partialSyncFailure = true;
        this.logUi(
          "warning",
          "network",
          "Message resynchronization failed",
          messagesResult.reason,
        );
      }
      if (mediaResult.status === "fulfilled") {
        const pipeline = this.ensureMedia();
        if (pipeline) {
          try {
            await pipeline.reconcileServerState(mediaResult.value);
          } catch (error) {
            partialSyncFailure = true;
            this.logUi(
              "warning",
              "media",
              "Presentation-state reconciliation failed",
              error,
            );
          }
        } else {
          this.pendingMediaSnapshot = mediaResult.value;
        }
      } else if (settingsAvailable) {
        partialSyncFailure = true;
        this.logUi(
          "warning",
          "media",
          "Presentation-state resynchronization failed",
          mediaResult.reason,
        );
      }
      await this.refreshFiles(synchronizedContextSequence).catch((error) => {
        if (synchronizedContextSequence !== this.contextMutationSequence)
          return;
        if (settingsAvailable) {
          partialSyncFailure = true;
          this.logUi(
            "warning",
            "files",
            "Transfer resynchronization failed",
            error,
          );
        }
      });
      if (settingsAvailable && partialSyncFailure) {
        this.localServiceState = "degraded";
        this.localServiceError =
          "Some conversation state could not be refreshed. Retry before starting another action.";
      }
    })();
    this.resyncPromise = work;
    try {
      await work;
    } finally {
      if (this.resyncPromise === work) this.resyncPromise = null;
      this.syncBusy = false;
    }
  };
  override resyncAfterContextMutation = async () => {
    // A visibility/WebSocket resync that started for the previous contact is
    // allowed to finish and self-discard via its context sequence. Then start
    // an authoritative fetch for the newly selected relationship.
    if (this.resyncPromise) await this.resyncPromise;
    await this.resyncClientState();
    if (!this.messagesReady && this.context?.settings.peer.pairingId) {
      await this.resyncClientState();
    }
  };
  retryConnection = async () => {
    if (this.syncBusy) return;
    let nativeRecoveryAttempted = false;
    if (
      this.localServiceState === "unauthorized" ||
      (!this.context && this.localServiceState === "disconnected")
    ) {
      nativeRecoveryAttempted = true;
      const recovery = await settleWithin(
        recoverNativeSession(tauriIssueBootstrap, (url) =>
          window.location.replace(url),
        ).catch((error) => {
          this.logUi(
            "warning",
            "network",
            "Native session recovery could not be started",
            error,
          );
          return false;
        }),
        this.NATIVE_SESSION_RECOVERY_TIMEOUT_MS,
      );
      if ("value" in recovery && recovery.value) return;
      if (!("value" in recovery)) {
        this.logUi("warning", "network", "Native session recovery timed out");
      }
    }
    if (this.socketState !== "connected") this.connection.retry();
    await this.resyncClientState();
    if (
      !nativeRecoveryAttempted &&
      shouldAttemptNativeSessionRecovery(
        this.localServiceState,
        this.settingsRequestFailed,
      )
    ) {
      const recovery = await settleWithin(
        recoverNativeSession(tauriIssueBootstrap, (url) =>
          window.location.replace(url),
        ).catch((error) => {
          this.logUi(
            "warning",
            "network",
            "Native session recovery could not be started",
            error,
          );
          return false;
        }),
        this.NATIVE_SESSION_RECOVERY_TIMEOUT_MS,
      );
      if ("value" in recovery && recovery.value) return;
      if (!("value" in recovery)) {
        this.logUi("warning", "network", "Native session recovery timed out");
      }
    }
    if (this.localServiceState === "connected")
      this.tell("Local service reconnected", "ok");
  };
  resyncVisibleState = () => {
    if (document.visibilityState !== "visible") return;
    if (this.syncPolicy) void this.syncPolicy.visibilityChanged();
    else void this.resyncClientState();
  };
  hydrateIncomingTransfers = (items: Transfer[]) => {
    const hydrated = transferSync.hydrateIncomingTransfers(
      items,
      this.transfers,
    );
    this.filePreviews.loadAll(hydrated);
    return hydrated;
  };
  applyIncomingOffer = (payload: MessagePayload) => {
    const transferId = payload?.transferId;
    if (
      !transferId ||
      this.transfers.some((transfer) => transfer.transferId === transferId)
    )
      return;
    this.transfers = this.capTransferList([
      ...this.transfers,
      {
        transferId,
        fileName: payload.fileName || "Shared file",
        mimeType: payload.mimeType || "application/octet-stream",
        caption: payload.caption || "",
        totalChunks: Number(payload.totalChunks || 1),
        receivedChunks: 0,
        complete: false,
        outgoing: false,
        observedAt: Date.now(),
        status: "Waiting for data…",
      },
    ]);
    this.scheduleFileRefresh(500);
  };
  override scheduleFileRefresh = (delay?: number) => {
    clearTimeout(this.fileTimer);
    const hasWork = this.transfers.some(
      (transfer) => !transfer.complete && !transfer.removed,
    );
    if (this.stopped || !hasWork) {
      this.fileTimer = 0;
      return;
    }
    this.fileTimer = window.setTimeout(async () => {
      this.fileTimer = 0;
      if (document.visibilityState === "visible") {
        await this.refreshFiles().catch((error) =>
          this.logUi(
            "warning",
            "files",
            "Transfer reconciliation failed",
            error,
          ),
        );
      }
      if (!this.stopped) this.scheduleFileRefresh();
    }, delay ?? 5000);
  };
  handleClientEvent = (data: WebSocketEvent) => {
    if (data.type === "settings") {
      if (this.context)
        void this.applyContext({ ...this.context, settings: data.settings });
      else void this.resyncClientState();
    }
    if (data.type === "resync_required") {
      this.logUi(
        "warning",
        "network",
        "WebSocket events were skipped; resynchronizing state",
      );
      void this.resyncClientState();
    }
    const eventPairingId = "pairingId" in data ? data.pairingId : "";
    if (
      eventPairingId &&
      eventPairingId !== (this.context?.settings.peer.pairingId || "")
    ) {
      if (
        data.type === "peer_message" &&
        data.message?.direction === "received"
      ) {
        const inactive = this.contacts.find(
          (contact) => contact.pairingId === eventPairingId,
        );
        if (inactive && Date.now() - Date.parse(inactive.lastSeenAt) >= 60000) {
          this.contactRoster.update(
            upsertContact(this.contacts, {
              ...inactive,
              lastSeenAt: new SvelteDate().toISOString(),
            }),
          );
        }
        this.liveAnnouncement = `New message from ${inactive?.nickname || data.message.fromDisplayName || "a contact"}`;
      }
      // Inactive relationship events are durably retained by the backend and
      // loaded when that contact is selected; never mix them into this view.
      return;
    }
    if (data.type === "conversation_cleared") {
      const notifyPeerClear = !this.conversationClearBusy;
      void this.clearPairingScopedClientState().then(() => {
        if (notifyPeerClear)
          this.tell("Your contact cleared this chat; pairing retained", "info");
      });
    }
    if (data.type === "file_transfer" && data.transfer) {
      const eventTransfer = data.transfer;
      // The event is explicitly direction-scoped: it always describes the
      // receiver's inbound state. Replace only the incoming slot for this id
      // so a concurrent outgoing transfer can keep sharing it.
      const [authoritative] = this.hydrateIncomingTransfers([eventTransfer]);
      if (!authoritative) return;
      this.transfers = this.capTransferList([
        ...this.transfers.filter(
          (transfer) =>
            transfer.transferId !== authoritative.transferId ||
            transfer.outgoing,
        ),
        authoritative,
      ]);
      this.logUi(
        "debug",
        "files",
        `${authoritative.transferId}: receiver acknowledged ${authoritative.receivedChunks}/${authoritative.totalChunks} chunks${authoritative.complete ? " (complete)" : ""}`,
      );
      this.scheduleFileRefresh(authoritative.complete ? 15000 : 1000);
      if (authoritative.complete)
        this.logUi("info", "files", "Incoming transfer completed");
    }
    if (data.type === "peer_message" && data.message) {
      const kind =
        typeof data.message.payload?.kind === "string"
          ? data.message.payload.kind
          : "";
      if (kind.startsWith("iroh_media_")) {
        this.ensureMedia()?.handlePayload(data.message.payload);
      } else if (kind === "file_chunk" || kind === "file_chunk_batch") {
        // Refresh disk state so skipped/coalesced events cannot leave stale progress.
        void this.refreshFiles().catch((error) =>
          this.logUi(
            "warning",
            "files",
            "Transfer progress refresh failed",
            error,
          ),
        );
      } else if (kind === "file_transfer_control") {
        const transfer = this.transfers.find(
          (item) => item.transferId === data.message.payload.transferId,
        );
        if (transfer && typeof data.message.payload.paused === "boolean")
          this.fileTransfers.handlePeerControl(
            transfer,
            data.message.payload.paused,
          );
      } else if (kind === "file_transfer_status") {
        // The receiver pushed a completion report the sender's own delivery
        // loop may have missed. The paired offer-message broadcast carries
        // the rendered status; reconcile durable spool state from disk.
        void this.refreshFiles().catch((error) =>
          this.logUi(
            "warning",
            "files",
            "Receiver status report could not be reconciled",
            error,
          ),
        );
      } else {
        if (kind === "file_offer" && data.message.direction === "received") {
          this.applyIncomingOffer(data.message.payload);
          void this.refreshFiles().catch((error) =>
            this.logUi(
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
          this.acknowledgeOutgoingMessage(data.message);
        else this.upsertMessage(data.message);
        if (
          data.message.direction === "received" ||
          data.message.direction === "sent"
        )
          this.rememberContact();
      }
    }
    if (data.type === "message_deleted" && data.message?.messageId)
      this.applyMessageDeletion(data.message);
  };
  connection = new ClientConnectionController({
    issueTicket: api.wsTicket,
    socketUrl: () => {
      const protocol = location.protocol === "https:" ? "wss:" : "ws:";
      return `${protocol}//${location.host}/ws/client`;
    },
    getPairingId: () => this.context?.settings.peer.pairingId || "",
    onStateChange: (state) => {
      this.socketState = state;
      this.infrastructureMetrics.setSocketState(state);
    },
    onMessageBytes: (bytes) =>
      this.infrastructureMetrics.recordSocketBytes(bytes),
    onOpenMetric: (durationMs) =>
      this.infrastructureMetrics.recordSocketOpen(durationMs),
    onEvent: this.handleClientEvent,
    onConnected: () => void this.resyncClientState(),
    onInvalidEvent: () => this.tell("Ignored an invalid server event", "error"),
    onLog: (level, message, detail) =>
      this.logUi(level, "network", message, detail),
  });
  get fileTransferPresentation() {
    return transferSync.fileTransferPresentation(this.messages, this.transfers);
  }
  get callLive() {
    return (
      this.mediaState.callState !== "idle" || Boolean(this.mediaState.incoming)
    );
  }
  override get peerActionsReady() {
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
  mount = () => {
    this.metricsCleanup = observeApiRequests((metric) =>
      this.infrastructureMetrics.recordApi(metric),
    );
    this.infrastructureMetrics.start();
    this.diagnosticsCleanup = installGlobalUiErrorCapture(
      (entry) => (this.uiLogs = [entry, ...this.uiLogs].slice(0, 200)),
    );
    try {
      const appearance = readAppearance(localStorage);
      this.themeMode = appearance.theme;
      this.accent = appearance.accent;
      this.contrastMode = appearance.contrast;
      this.uiScale = appearance.scale;
      this.removeFileMetadata =
        readFilePrivacyPreferences(localStorage).removeMetadataBeforeSending;
      ({ contactsOpen: this.contactsOpen, settingsOpen: this.settingsOpen } =
        readSidebarState(localStorage.getItem(SIDEBAR_STATE_KEY)));
    } catch (error) {
      this.logUi(
        "warning",
        "preferences",
        "Local UI preferences could not be read",
        error,
      );
    }
    const colorScheme = window.matchMedia("(prefers-color-scheme: dark)");
    const syncColorScheme = () =>
      (this.systemPrefersDark = colorScheme.matches);
    syncColorScheme();
    colorScheme.addEventListener("change", syncColorScheme);
    this.appearanceMediaCleanup = () =>
      colorScheme.removeEventListener("change", syncColorScheme);
    this.logUi("info", "lifecycle", "UI mounted");
    this.syncPolicy = new SyncPolicy({
      sync: async () => {
        await this.resyncClientState();
        return this.localServiceState === "connected";
      },
      isVisible: () => document.visibilityState === "visible",
      hasPeer: () => Boolean(this.context?.settings.peer.pairingId),
    });
    this.syncPolicy.start();
    this.sessionRotationCleanup = rotateSessionPeriodically();
    this.connection.start();
    void this.resyncClientState();
    void Promise.allSettled([detectPlatform(), api.handshake()]).then(
      ([platformResult, handshakeResult]) => {
        if (platformResult.status === "fulfilled")
          this.platform = platformResult.value;
        else
          this.logUi(
            "warning",
            "platform",
            "Platform detection failed",
            platformResult.reason,
          );
        if (handshakeResult.status === "fulfilled") {
          this.handshake = handshakeResult.value.handshakeLink || "";
          if (this.pairingSetup.active && this.pairingSetup.step === 1)
            this.pairingSetup.rememberHandshake(this.handshake);
        } else
          this.logUi(
            "warning",
            "network",
            "Handshake link could not be loaded",
            handshakeResult.reason,
          );
        this.logUi("info", "lifecycle", "Initial client state loaded");
      },
    );
    this.scheduleFileRefresh(1000);
    window.addEventListener("pageshow", this.resyncVisibleState);
    document.addEventListener("visibilitychange", this.resyncVisibleState);
  };
  destroy = () => {
    this.stopped = true;
    this.syncPolicy?.stop();
    this.syncPolicy = null;
    this.sessionRotationCleanup();
    this.connection.stop();
    this.metricsCleanup();
    this.infrastructureMetrics.stop();
    clearTimeout(this.fileTimer);
    clearTimeout(this.noticeTimer);
    window.removeEventListener("pageshow", this.resyncVisibleState);
    document.removeEventListener("visibilitychange", this.resyncVisibleState);
    this.media?.destroy?.();
    this.diagnosticsCleanup();
    this.appearanceMediaCleanup();
    for (const transfer of this.transfers) {
      if (transfer.previewUrl?.startsWith("blob:"))
        URL.revokeObjectURL(transfer.previewUrl);
    }
  };
}
