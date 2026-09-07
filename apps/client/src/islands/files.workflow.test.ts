import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  delivered: 0,
  fileBatch: vi.fn(),
  fileDeliver: vi.fn(),
  fileTransfer: vi.fn(),
}));

vi.mock("../lib/api.js", () => ({
  ClientRequestError: class ClientRequestError extends Error {
    diagnosticDetail = "test detail";
  },
  api: {
    fileTransfer: mocks.fileTransfer,
    fileBatch: mocks.fileBatch,
    fileDeliver: mocks.fileDeliver,
  },
}));

vi.mock("../lib/fileIntegrity.js", () => ({
  sha256Hex: vi.fn(() => Promise.resolve("a".repeat(64))),
}));

import { FileBatchSender } from "./files.js";

describe("FileBatchSender durable workflow", () => {
  beforeEach(() => {
    mocks.events.length = 0;
    mocks.delivered = 0;
    mocks.fileTransfer.mockReset().mockResolvedValue({
      transferId: "file-workflow",
      protocol: { chunkBytes: 2, batchChunks: 2 },
      stagedChunks: 0,
      resumed: false,
    });
    mocks.fileBatch.mockReset().mockImplementation((chunks: unknown[]) => {
      mocks.events.push("stage");
      const indexed = chunks as Array<{ index: number }>;
      return Promise.resolve({
        transfer: {
          transferId: "file-workflow",
          totalChunks: 3,
          stagedChunks: Math.max(...indexed.map((chunk) => chunk.index)) + 1,
          receivedChunks: 0,
          complete: false,
        },
      });
    });
    mocks.fileDeliver.mockReset().mockImplementation(() => {
      mocks.events.push("deliver");
      mocks.delivered = Math.min(3, mocks.delivered + 2);
      return Promise.resolve({
        transfer: {
          transferId: "file-workflow",
          totalChunks: 3,
          receivedChunks: mocks.delivered,
          complete: mocks.delivered === 3,
        },
      });
    });
  });

  it("fully stages and verifies locally before asking the peer to receive", async () => {
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    const progress = vi.fn();
    const result = await sender.send(
      new File(["abcdef"], "example.txt", { type: "text/plain" }),
      "client-file-workflow",
      "release notes",
      progress,
    );

    expect(mocks.fileTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        clientTransferId: "client-file-workflow",
        caption: "release notes",
        contentSha256: "a".repeat(64),
        size: 6,
      }),
    );
    expect(mocks.fileBatch).toHaveBeenCalledTimes(2);
    expect(mocks.fileDeliver).toHaveBeenCalledTimes(2);
    expect(mocks.events).toEqual(["stage", "stage", "deliver", "deliver"]);
    expect(result).toMatchObject({
      transferId: "file-workflow",
      totalChunks: 3,
    });
    expect(progress).toHaveBeenLastCalledWith(
      expect.objectContaining({ active: false, sent: 3, total: 3 }),
    );
  });

  it("resumes a verified backend spool without needing the original File", async () => {
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    mocks.delivered = 1;
    const result = await sender.resumeStored("file-workflow", 3, 1);

    expect(result).toMatchObject({
      transferId: "file-workflow",
      totalChunks: 3,
    });
    expect(mocks.fileTransfer).not.toHaveBeenCalled();
    expect(mocks.fileBatch).not.toHaveBeenCalled();
    expect(mocks.fileDeliver).toHaveBeenCalledTimes(1);
  });

  it("discards a restored delivery response after cancellation", async () => {
    let complete!: (value: unknown) => void;
    mocks.fileDeliver.mockImplementationOnce(
      () => new Promise((resolve) => (complete = resolve)),
    );
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    const progress = vi.fn();
    const delivery = sender.resumeStored("file-workflow", 3, 1, progress);
    await vi.waitFor(() => expect(mocks.fileDeliver).toHaveBeenCalledOnce());
    sender.cancel("file-workflow");
    progress.mockClear();
    complete({
      transfer: {
        transferId: "file-workflow",
        totalChunks: 3,
        receivedChunks: 3,
        complete: true,
      },
    });

    await expect(delivery).rejects.toMatchObject({
      name: "FileSendCancelledError",
    });
    expect(progress).not.toHaveBeenCalled();
  });

  it("requires backend completion confirmation when restoring delivery", async () => {
    mocks.fileDeliver.mockResolvedValue({
      transfer: {
        transferId: "file-workflow",
        totalChunks: 3,
        receivedChunks: 3,
        complete: false,
      },
    });
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    const progress = vi.fn();
    await expect(
      sender.resumeStored("file-workflow", 3, 1, progress),
    ).rejects.toThrow("peer did not confirm the completed file");
    expect(progress).not.toHaveBeenCalledWith(
      expect.objectContaining({ active: false, sent: 3, paused: false }),
    );
  });

  it("reattaches the same source after partial staging without resending its durable prefix", async () => {
    mocks.fileTransfer.mockResolvedValue({
      transferId: "file-workflow",
      protocol: { chunkBytes: 2, batchChunks: 2 },
      stagedChunks: 2,
      resumed: true,
    });
    const sender = new FileBatchSender({ getProtocol: () => undefined });

    await sender.send(
      new File(["abcdef"], "example.txt", { type: "text/plain" }),
      "release notes",
      "client-file-workflow",
    );

    expect(mocks.fileBatch).toHaveBeenCalledTimes(1);
    expect(mocks.fileBatch.mock.calls[0]?.[0]).toEqual([
      expect.objectContaining({ index: 2, dataBase64: "ZWY" }),
    ]);
    expect(mocks.events).toEqual(["stage", "deliver", "deliver"]);
  });
});
