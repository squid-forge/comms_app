import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  delivered: 0,
  fileUpload: vi.fn(),
  fileDeliver: vi.fn(),
  fileTransfer: vi.fn(),
  fileOutboundConsent: vi.fn(),
}));

vi.mock("../lib/api.js", () => ({
  ClientRequestError: class ClientRequestError extends Error {
    diagnosticDetail = "test detail";
  },
  api: {
    fileTransfer: mocks.fileTransfer,
    fileOutboundConsent: mocks.fileOutboundConsent,
    fileUpload: mocks.fileUpload,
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
    mocks.fileOutboundConsent
      .mockReset()
      .mockResolvedValue({ status: "accepted" });
    mocks.fileTransfer.mockReset().mockResolvedValue({
      transferId: "file-workflow",
      protocol: { chunkBytes: 2, batchChunks: 2 },
      stagedChunks: 0,
      resumed: false,
    });
    mocks.fileUpload
      .mockReset()
      .mockImplementation((_id: string, index: number, bytes: Blob) => {
        mocks.events.push("stage");
        return Promise.resolve({
          transfer: {
            transferId: "file-workflow",
            totalChunks: 3,
            stagedChunks: index + Math.ceil(bytes.size / 2),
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

  it("waits for approval, then stages and verifies before delivering", async () => {
    let decide!: (result: { status: string }) => void;
    mocks.fileOutboundConsent.mockImplementationOnce(
      () => new Promise((resolve) => (decide = resolve)),
    );
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    const progress = vi.fn();
    const sending = sender.send(
      new File(["abcdef"], "example.txt", { type: "text/plain" }),
      "client-file-workflow",
      "release notes",
      progress,
    );
    await vi.waitFor(() =>
      expect(mocks.fileOutboundConsent).toHaveBeenCalledOnce(),
    );
    expect(mocks.fileUpload).not.toHaveBeenCalled();
    expect(mocks.fileDeliver).not.toHaveBeenCalled();
    decide({ status: "accepted" });
    const result = await sending;

    expect(mocks.fileTransfer).toHaveBeenCalledWith(
      expect.objectContaining({
        clientTransferId: "client-file-workflow",
        caption: "release notes",
        contentSha256: "a".repeat(64),
        size: 6,
      }),
    );
    expect(mocks.fileUpload).toHaveBeenCalledTimes(2);
    const firstBody = mocks.fileUpload.mock.calls[0]?.[2] as Blob;
    expect(await firstBody.text()).toBe("abcd");
    expect(firstBody.size).toBe(4);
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

  it("never uploads a declined file", async () => {
    mocks.fileOutboundConsent.mockResolvedValueOnce({ status: "declined" });
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    await expect(
      sender.send(new File(["abcdef"], "test.bin"), "client-declined"),
    ).rejects.toThrow("The recipient declined the file.");
    expect(mocks.fileUpload).not.toHaveBeenCalled();
    expect(mocks.fileDeliver).not.toHaveBeenCalled();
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
    expect(mocks.fileUpload).not.toHaveBeenCalled();
    expect(mocks.fileDeliver).toHaveBeenCalledTimes(1);
  });

  it("discards a binary staging response after cancellation", async () => {
    let finish!: (value: unknown) => void;
    mocks.fileUpload.mockImplementationOnce(
      () => new Promise((resolve) => (finish = resolve)),
    );
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    const send = sender.send(new File(["abcdef"], "test.bin"), "client-cancel");
    await vi.waitFor(() => expect(mocks.fileUpload).toHaveBeenCalledOnce());
    sender.cancel("file-workflow");
    finish({
      transfer: {
        transferId: "file-workflow",
        totalChunks: 3,
        stagedChunks: 2,
      },
    });
    await expect(send).rejects.toMatchObject({
      name: "FileSendCancelledError",
    });
    expect(mocks.fileDeliver).not.toHaveBeenCalled();
  });

  it("rejects zero-byte sources before allocating a transfer", async () => {
    const sender = new FileBatchSender({ getProtocol: () => undefined });
    await expect(
      sender.send(new File([], "empty.bin"), "client-empty"),
    ).rejects.toThrow();
    expect(mocks.fileTransfer).not.toHaveBeenCalled();
    expect(mocks.fileUpload).not.toHaveBeenCalled();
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
    ).rejects.toThrow("The contact did not confirm the completed file.");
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

    expect(mocks.fileUpload).toHaveBeenCalledTimes(1);
    expect(mocks.fileUpload.mock.calls[0]?.slice(0, 2)).toEqual([
      "file-workflow",
      2,
    ]);
    expect(await (mocks.fileUpload.mock.calls[0]?.[2] as Blob).text()).toBe(
      "ef",
    );
    expect(mocks.events).toEqual(["stage", "deliver", "deliver"]);
  });
});
