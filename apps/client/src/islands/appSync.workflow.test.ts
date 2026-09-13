import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { render } from "@testing-library/svelte";
import { tick } from "svelte";
import MessageBubble from "../components/MessageBubble.svelte";
import type { FileSendProgress, FileSendResult, Transfer } from "../lib/types";
import { FileBatchSender } from "./files";
import { AppRuntime } from "./appRuntime.svelte.js";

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
    const item = app.fileTransfers.start(
      new File(["fastboot"], "fastboot"),
      "",
      "preserved",
      {},
    );
    app.transfers = app.capTransferList([...app.transfers, item]);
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
    expect(view.getByText("50% acknowledged by peer")).toBeTruthy();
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
    const refresh = vi.spyOn(app, "refreshFiles").mockResolvedValue();
    app.scheduleFileRefresh();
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
    await app.refreshFiles();
    expect(app.fileTimer).not.toBe(0);
  });

  it("keeps hidden tabs quiet and resumes polling when visible", async () => {
    const app = new AppRuntime();
    app.transfers = [outgoing()];
    const refresh = vi.spyOn(app, "refreshFiles").mockResolvedValue();
    const visibility = vi.spyOn(document, "visibilityState", "get");
    visibility.mockReturnValue("hidden");
    app.scheduleFileRefresh();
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
    app.handleClientEvent({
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
    app.scheduleFileRefresh();
    expect(app.fileTimer).toBe(0);
    app.transfers = [outgoing()];
    app.stopped = true;
    app.scheduleFileRefresh();
    expect(app.fileTimer).toBe(0);
  });
});
