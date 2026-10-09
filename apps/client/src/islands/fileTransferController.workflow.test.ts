import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api } from "../lib/api";
import { hydrateIncomingTransfers } from "../lib/transferSync";
import type { Transfer } from "../lib/types";
import { FileTransferController } from "./fileTransferController";
import { FileBatchSender } from "./files";

const resume = vi.fn<(...args: unknown[]) => void>();

function pendingControl() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((accept, fail) => {
    resolve = accept;
    reject = fail;
  });
  vi.mocked(api.fileTransferControl).mockImplementationOnce(() =>
    promise.then(() => ({ accepted: true })),
  );
  return { resolve, reject };
}

function transfer(id: string, paused = false): Transfer {
  return {
    transferId: id,
    fileName: "file.bin",
    outgoing: true,
    totalChunks: 2,
    receivedChunks: 1,
    complete: false,
    paused,
    pauseReasons: paused ? ["sender"] : [],
  };
}

function controller() {
  return new FileTransferController({
    getProtocol: () => undefined,
    onChange: vi.fn(),
    onMessage: vi.fn(),
    onError: vi.fn(),
  });
}

describe("independent file pause actions", () => {
  beforeEach(() => {
    vi.spyOn(FileBatchSender.prototype, "pause").mockImplementation(() => {});
    resume.mockClear();
    vi.spyOn(FileBatchSender.prototype, "resume").mockImplementation(resume);
    vi.spyOn(api, "fileTransferControl").mockResolvedValue({ accepted: true });
  });
  afterEach(() => vi.restoreAllMocks());

  it("resumes one transfer while another transfer is being paused", async () => {
    const pending = pendingControl();
    const files = controller();
    const resuming = files.togglePause(transfer("file-a", true), false);
    await files.togglePause(transfer("file-b"), true);
    pending.resolve();
    await resuming;
    expect(resume).toHaveBeenCalledWith("file-a", ["sender", "error"]);
  });

  it("a stale failed pause cannot resume a newer pause", async () => {
    const pending = pendingControl();
    const files = controller();
    const file = transfer("file-a");
    const stale = files.togglePause(file, true);
    await files.togglePause(file, true);
    pending.reject(new Error("earlier action failed"));
    await stale;
    expect(resume).not.toHaveBeenCalled();
    expect(file.pauseReasons).toEqual(["sender"]);
  });

  it("rolls back a failed local pause while retaining a concurrent peer pause", async () => {
    const pending = pendingControl();
    const files = controller();
    const file = transfer("file-a");
    const pausing = files.togglePause(file, true);
    files.handlePeerControl(file, true);
    pending.reject(new Error("local pause failed"));
    await pausing;
    expect(file.pauseReasons).toEqual(["receiver"]);
    expect(file.status).toBe("Paused by your contact");
  });

  it("keeps a pending incoming pause attached through a refresh", async () => {
    const pending = pendingControl();
    const files = controller();
    const file = { ...transfer("file-a"), outgoing: false, totalChunks: 3 };
    const pausing = files.togglePause(file, true);
    const [refreshed] = hydrateIncomingTransfers(
      [{ ...file, receivedChunks: 2 }],
      [file],
    );
    pending.reject(new Error("local pause failed"));
    await pausing;
    if (!refreshed) throw new Error("incoming transfer missing");
    expect(refreshed.receivedChunks).toBe(2);
    expect(refreshed.paused).toBe(false);
    expect(refreshed.pauseReasons).toEqual([]);
  });

  it("ignores late peer controls after completion or local removal", () => {
    const files = controller();
    for (const terminal of [
      { complete: true, status: "Delivered" },
      { removed: true, status: "Removed from this device" },
    ]) {
      const file = { ...transfer("file-a"), ...terminal };
      files.handlePeerControl(file, true);
      files.handlePeerControl(file, false);
      expect(file.status).toBe(terminal.status);
      expect(file.paused).toBe(false);
    }
    expect(resume).not.toHaveBeenCalled();
  });

  it.each(["complete", "removed"] as const)(
    "retains %s state when a delivery loop fails late",
    async (terminal) => {
      let reject!: (error: Error) => void;
      vi.spyOn(
        FileBatchSender.prototype,
        "resumeStored",
      ).mockImplementationOnce(
        () =>
          new Promise((_, fail) => {
            reject = fail;
          }),
      );
      const file = transfer("file-a");
      controller().resumeStored(file);
      file[terminal] = true;
      file.status =
        terminal === "complete" ? "Delivered" : "Removed from this device";
      const status = file.status;
      reject(new Error("late delivery timeout"));
      await Promise.resolve();
      await Promise.resolve();
      expect(file.status).toBe(status);
    },
  );

  it("a peer pause cannot suppress the successful local resume", async () => {
    const pending = pendingControl();
    const files = controller();
    const file = transfer("file-a", true);
    const resuming = files.togglePause(file, false);
    files.handlePeerControl(file, true);
    pending.resolve();
    await resuming;
    expect(resume).toHaveBeenCalledWith("file-a", ["sender", "error"]);
    expect(file.pauseReasons).toEqual(["receiver"]);
    expect(file.status).toBe("Paused by your contact");
  });
});
