import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fileApi from "../lib/api";
import * as tauri from "../platform/tauri";
import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import MessageBubble from "../components/MessageBubble.svelte";
import type {
  FileSendProgress,
  FileSendResult,
  Message,
  Transfer,
} from "../lib/types";
import { FileBatchSender } from "./files";
import { FileExportController } from "./fileExportController";
import { AppRuntime } from "./appRuntime.svelte.js";

const { api } = fileApi;

function outgoing(patch: Partial<Transfer> = {}): Transfer {
  return {
    transferId: "file-outgoing",
    fileName: "archive.bin",
    totalChunks: 2,
    receivedChunks: 1,
    complete: false,
    outgoing: true,
    ...patch,
  };
}

describe("native session recovery on manual retry", () => {
  beforeEach(() => {
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("tries native recovery once before resync when the session is unauthorized", async () => {
    vi.useFakeTimers();
    const app = new AppRuntime();
    app.localServiceState = "unauthorized";
    app.socketState = "connected";
    const bootstrap = vi
      .spyOn(tauri, "tauriIssueBootstrap")
      .mockImplementation(() => new Promise(() => {}));
    const resync = vi.spyOn(app.sync, "resyncClientState").mockResolvedValue();
    const retry = app.sync.retryConnection();
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(resync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(app.NATIVE_SESSION_RECOVERY_TIMEOUT_MS);
    await retry;
    expect(resync).toHaveBeenCalledOnce();
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(
      app.uiLogs.some(
        (entry) => entry.message === "Native session recovery timed out",
      ),
    ).toBe(true);
  });

  it("tries native recovery after resync discovers a disconnected service", async () => {
    const app = new AppRuntime();
    app.localServiceState = "connected";
    app.socketState = "connected";
    const resync = vi
      .spyOn(app.sync, "resyncClientState")
      .mockImplementation(() => {
        app.localServiceState = "disconnected";
        return Promise.resolve();
      });
    const bootstrap = vi
      .spyOn(tauri, "tauriIssueBootstrap")
      .mockResolvedValue(null);
    await app.sync.retryConnection();
    expect(resync).toHaveBeenCalledOnce();
    expect(bootstrap).toHaveBeenCalledOnce();
    expect(resync).toHaveBeenCalledBefore(bootstrap);
  });
});

it("ends an Android session when the background-service bridge rejects", async () => {
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  const onEnded = vi.fn();
  const app = new AppRuntime(onEnded);
  app.platform = {
    runtime: "tauri",
    family: "android",
    os: "android",
    storage: { directoryScoped: false, configured: false, label: "" },
    capture: {
      screen: false,
      camera: false,
      microphone: false,
      systemAudio: false,
    },
  };
  vi.spyOn(app, "askConfirmation").mockResolvedValue(true);
  const end = vi.spyOn(api, "endSession").mockResolvedValue(undefined);
  const background = vi
    .spyOn(tauri, "androidBackgroundMessaging")
    .mockRejectedValue(new Error("Android bridge unavailable"));
  try {
    await app.endSession();
    expect(end).toHaveBeenCalledOnce();
    expect(background).toHaveBeenCalledWith(false);
    expect(onEnded).toHaveBeenCalledOnce();
    expect(app.sessionEnded).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

describe("file reconciliation scheduling", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      value: vi.fn(() => ({ matches: false })),
    });
    vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("approves a destination only after selection and saves a completed receive once", async () => {
    const app = new AppRuntime();
    const id = "file_consent_destination";
    app.messages = [
      {
        messageId: "offer",
        direction: "received",
        receivedAt: "",
        fromDisplayName: "Peer",
        payload: {
          kind: "file_offer",
          transferId: id,
          fileName: "report.txt",
          mimeType: "text/plain",
        },
      },
    ];
    const decision = {
      offerId: "offer",
      commitment: { transferId: id, size: 3, contentSha256: "a".repeat(64) },
      choice: "selectedDestination" as const,
    };
    const approve = vi
      .spyOn(api, "fileReceiveDecision")
      .mockResolvedValue({ status: "accepted" });
    let select!: (
      selection: Awaited<
        ReturnType<
          typeof app.transferActions.fileExports.chooseReceiveDestination
        >
      >,
    ) => void;
    vi.spyOn(app.transferActions.fileExports, "chooseReceiveDestination")
      .mockResolvedValueOnce(null)
      .mockImplementationOnce(
        () => new Promise((resolve) => (select = resolve)),
      );

    await app.transferActions.decideIncomingOffer(decision);
    expect(approve).not.toHaveBeenCalled();
    const pending = app.transferActions.decideIncomingOffer(decision);
    expect(approve).not.toHaveBeenCalled();
    const save = vi.fn(async () => {});
    select({ destination: "browser", save, abort: async () => {} });
    await pending;
    expect(approve).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledWith(decision);
    expect(save).not.toHaveBeenCalled();

    const ready: Transfer = {
      transferId: id,
      fileName: "report.txt",
      totalChunks: 1,
      receivedChunks: 1,
      complete: true,
      downloadUrl: `/api/files/download/${id}`,
    };
    app.transferActions.saveToReceiveDestination(ready);
    app.transferActions.saveToReceiveDestination(ready);
    await Promise.resolve();
    expect(save).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    app.transferActions.cancelReceiveDestinations();
  });

  it("aborts the selected file when the local download ends early", async () => {
    const close = vi.fn(() => Promise.resolve());
    const abort = vi.fn(() => Promise.resolve());
    vi.stubGlobal("showSaveFilePicker", () =>
      Promise.resolve({
        createWritable: () =>
          Promise.resolve({ write: () => Promise.resolve(), close, abort }),
      }),
    );
    vi.spyOn(fileApi, "streamFileDownload").mockImplementation(
      async (_url, write) => {
        await write(new Uint8Array([1, 2]));
      },
    );
    try {
      const controller = new FileExportController({
        getPlatform: () => null,
        downloadBlob: api.fileDownloadBlob,
      });
      const target = await controller.chooseReceiveDestination(
        "file_consent_short",
        "report.txt",
        "text/plain",
        3,
      );
      expect(target).not.toBeNull();
      await expect(
        target?.save("/api/files/download/file_consent_short"),
      ).rejects.toThrow("The file size did not match the approved offer.");
      expect(close).not.toHaveBeenCalled();
      expect(abort).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a warning dismissed until cleanup escalates and retires old timeline entries", () => {
    const app = new AppRuntime();
    const makeMessage = (messageId: string): Message => ({
      messageId,
      direction: "sent" as const,
      receivedAt: "",
      fromDisplayName: "You",
      payload: { kind: "chat" },
    });
    app.messages = [makeMessage("older"), makeMessage("retained")];
    const event = {
      type: "message_deleted" as const,
      pairingId: "",
      message: makeMessage("already-removed"),
      history: {
        nearLimit: true,
        trimmed: false,
        oldestMessageId: "older",
        canSaveCheckpoint: true,
      },
    };
    app.sync.handleClientEvent(event);
    app.historyWarningMuted = true;
    app.sync.handleClientEvent(event);
    expect(app.historyWarningMuted).toBe(true);
    app.sync.handleClientEvent({
      ...event,
      history: { ...event.history, trimmed: true, oldestMessageId: "retained" },
    });
    expect(app.historyWarningMuted).toBe(false);
    expect(app.messages.map((entry) => entry.messageId)).toEqual(["retained"]);
    app.historyWarningMuted = true;
    app.sync.handleClientEvent({
      ...event,
      history: { ...event.history, trimmed: true, nearLimit: false },
    });
    expect(app.historyWarningMuted).toBe(false);
  });

  it("logs removed attachment metadata categories without exposing their values", async () => {
    const app = new AppRuntime();
    const bytes = Uint8Array.from([
      0xff, 0xd8, 0xff, 0xe1, 0, 6, 69, 88, 73, 70, 0xff, 0xfe, 0, 5, 71, 80,
      83, 0xff, 0xda, 0, 2, 17, 0xff, 0xd9,
    ]);
    const file = new File([bytes], "private-location.jpg", {
      type: "image/jpeg",
    });
    Object.defineProperty(file, "arrayBuffer", {
      value: () => Promise.resolve(bytes.slice().buffer),
    });
    vi.spyOn(file, "slice").mockImplementation(
      (start = 0, end = bytes.length) =>
        ({
          arrayBuffer: () => Promise.resolve(bytes.slice(start, end).buffer),
        }) as Blob,
    );
    await app.messageActions.inspectAttachment(file);
    await app.messageActions.inspectAttachment(file);
    const entries = app.uiLogs.filter(
      (entry) => entry.message === "Attachment privacy check complete",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]?.detail).toContain("Removed metadata: EXIF, comment.");
    expect(entries[0]?.detail).toContain("Removed: 2 items (15 B).");
    expect(entries[0]?.detail).not.toContain("GPS");
    expect(entries[0]?.detail).not.toContain(file.name);
    expect(app.transfers).toHaveLength(0);
    app.removeFileMetadata = false;
    await app.messageActions.inspectAttachment(file);
    expect(app.uiLogs[0]?.detail).toContain("left unchanged by preference");
  });

  it("updates the rendered sender object after allocation and acknowledgement", async () => {
    let report!: (progress: FileSendProgress) => void;
    let finish!: (result: FileSendResult) => void;
    vi.spyOn(FileBatchSender.prototype, "send").mockImplementationOnce(
      (_file, _clientId, _caption, onProgress) => {
        report = onProgress!;
        return new Promise((resolve) => {
          finish = resolve;
        });
      },
    );
    const app = new AppRuntime();
    const item = app.transferActions.fileTransfers.start(
      new File(["fastboot"], "fastboot"),
      "",
      "preserved",
      {},
    );
    app.transfers = app.transferActions.capTransferList([
      ...app.transfers,
      item,
    ]);
    const displayed = app.transfers[0]!;
    expect(displayed.status).toBe("Preparing…");
    expect(displayed.totalChunks).toBe(1);
    expect(displayed.receivedChunks).toBe(0);
    const pendingId = displayed.transferId;
    const view = render(MessageBubble, { transfer: displayed });
    expect(view.getByText("0 of 1 chunks")).toBeTruthy();
    report({
      transferId: "allocated-fastboot",
      total: 8,
      sent: 0,
      stagedChunks: 2,
      phase: "staging",
      inFlightEnd: 0,
      active: true,
      paused: false,
      pausedBy: "",
      pauseReasons: [],
      lastError: "",
    });
    expect(app.transfers).toHaveLength(1);
    expect(app.transfers[0]).toBe(displayed);
    expect(displayed.transferId).not.toBe(pendingId);
    expect(displayed).toMatchObject({
      transferId: "allocated-fastboot",
      totalChunks: 8,
      receivedChunks: 0,
      stagedChunks: 2,
      status: "Preparing file…",
    });
    report({
      transferId: "allocated-fastboot",
      total: 8,
      sent: 4,
      stagedChunks: 8,
      phase: "delivering",
      inFlightEnd: 6,
      active: true,
      paused: false,
      pausedBy: "",
      pauseReasons: [],
      lastError: "",
    });
    expect(displayed.receivedChunks).toBe(4);
    expect(displayed.status).toBe("Sending 5–6 of 8…");
    await tick();
    expect(view.getByText("50% confirmed by contact")).toBeTruthy();
    expect(view.getByText("4 of 8 chunks")).toBeTruthy();
    expect(view.queryByText("Preparing…")).toBeNull();
    finish({
      transferId: "allocated-fastboot",
      totalChunks: 8,
      offerMessage: null,
    });
    await Promise.resolve();
    expect(displayed.complete).toBe(true);
    expect(displayed.receivedChunks).toBe(8);
    expect(displayed.status).toMatch(/^Delivered/);
    await tick();
    expect(view.getByText("Delivered · metadata removal off")).toBeTruthy();
    expect(view.queryByText("Transfer in progress")).toBeNull();
  });

  it("polls when the only unfinished transfer is outgoing", async () => {
    const app = new AppRuntime();
    app.transfers = [outgoing()];
    const refresh = vi
      .spyOn(app.transferActions, "refreshFiles")
      .mockResolvedValue();
    app.transferActions.scheduleFileRefresh();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
    app.transfers[0]!.complete = true;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(app.fileTimer).toBe(0);
  });

  it("starts reconciliation when startup restores outgoing work", async () => {
    const app = new AppRuntime();
    vi.spyOn(api, "fileResume").mockResolvedValue({
      resumes: [],
      outgoingResumes: [outgoing({ stagedChunks: 1 })],
    });
    await app.transferActions.refreshFiles();
    expect(app.fileTimer).not.toBe(0);
  });

  it("keeps hidden tabs quiet and resumes polling when visible", async () => {
    const app = new AppRuntime();
    app.transfers = [outgoing()];
    const refresh = vi
      .spyOn(app.transferActions, "refreshFiles")
      .mockResolvedValue();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    app.transferActions.scheduleFileRefresh();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refresh).not.toHaveBeenCalled();
    visibility.mockReturnValue("visible");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("keeps an outgoing transfer intact while incoming progress shares the same ID", () => {
    const app = new AppRuntime();
    app.transfers = [outgoing({ status: "Sending 2 of 2…" })];
    const live = app.transfers[0]!;
    app.sync.handleClientEvent({
      type: "file_transfer",
      pairingId: "",
      direction: "incoming",
      transfer: outgoing({
        outgoing: false,
        receivedChunks: 2,
        complete: true,
      }),
    });
    const sameLive = app.transfers.find(
      (transfer) =>
        transfer.outgoing && transfer.transferId === live.transferId,
    );
    expect(sameLive).toBe(live);
    expect(sameLive).toMatchObject({
      outgoing: true,
      receivedChunks: 1,
      complete: false,
      status: "Sending 2 of 2…",
    });
    const incoming = app.transfers.find(
      (transfer) =>
        !transfer.outgoing && transfer.transferId === live.transferId,
    );
    expect(incoming).toMatchObject({
      outgoing: false,
      receivedChunks: 2,
      complete: true,
    });
  });

  it("does not schedule completed, removed, or stopped work", () => {
    const app = new AppRuntime();
    app.transfers = [outgoing({ complete: true }), outgoing({ removed: true })];
    app.transferActions.scheduleFileRefresh();
    expect(app.fileTimer).toBe(0);
    app.transfers = [outgoing()];
    app.stopped = true;
    app.transferActions.scheduleFileRefresh();
    expect(app.fileTimer).toBe(0);
  });

  it("discards a pending transfer snapshot after teardown without restarting polling", async () => {
    const app = new AppRuntime();
    let finish!: (value: Awaited<ReturnType<typeof api.fileResume>>) => void;
    vi.spyOn(api, "fileResume").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const refreshing = app.transferActions.refreshFiles();
    app.sync.destroy();
    finish({ resumes: [], outgoingResumes: [outgoing()] });
    await refreshing;
    expect(app.transfers).toEqual([]);
    expect(app.fileTimer).toBe(0);
    expect(app.fileRefreshPending).toBe(false);
  });
});
