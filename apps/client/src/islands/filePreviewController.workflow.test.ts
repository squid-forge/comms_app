import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  filePreview: vi.fn<(id: string, signal: AbortSignal) => Promise<Blob>>(),
}));

vi.mock("../lib/api.js", () => ({
  api: { filePreview: mocks.filePreview },
}));

import type { Transfer } from "../lib/types.js";
import { FilePreviewController } from "./filePreviewController.js";
const createObjectUrl = vi.fn();

function transfer(contentSha256: string): Transfer {
  return {
    transferId: "shared-transfer-id",
    fileName: "preview.png",
    mimeType: "image/png",
    contentSha256,
    totalChunks: 1,
    receivedChunks: 1,
    complete: true,
    outgoing: false,
  };
}

describe("FilePreviewController", () => {
  beforeEach(() => {
    mocks.filePreview.mockReset();
    let objectUrl = 0;
    createObjectUrl
      .mockReset()
      .mockImplementation(() => `blob:preview-${++objectUrl}`);
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: createObjectUrl,
    });
  });

  it("cancels a replaced preview before it can allocate an object URL", async () => {
    const pending: Array<(blob: Blob) => void> = [];
    mocks.filePreview.mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          pending.push(resolve);
        }),
    );
    let scope = "pairing-a";
    let transfers = [transfer("a".repeat(64))];
    const controller = new FilePreviewController({
      getScope: () => scope,
      getTransfer: (id) => transfers.find((item) => item.transferId === id),
      onError: vi.fn(),
    });

    const first = controller.ensure(transfers[0]!);
    await Promise.resolve();
    scope = "pairing-b";
    transfers = [transfer("b".repeat(64))];
    const second = controller.ensure(transfers[0]!);
    await Promise.resolve();

    expect(mocks.filePreview).toHaveBeenCalledTimes(2);
    expect(mocks.filePreview.mock.calls[0]?.[1].aborted).toBe(true);
    pending[0]?.(new Blob(["old"]));
    expect(await first).toBeUndefined();
    expect(transfers[0]?.previewUrl).toBeUndefined();
    expect(createObjectUrl).not.toHaveBeenCalled();

    pending[1]?.(new Blob(["current"]));
    expect(await second).toBe(transfers[0]);
    expect(transfers[0]?.previewUrl).toBe("blob:preview-1");
  });

  it("does not surface preview failures from a replaced pairing", async () => {
    let rejectPreview: ((reason?: unknown) => void) | undefined;
    mocks.filePreview.mockImplementation(
      () =>
        new Promise<Blob>((_resolve, reject) => {
          rejectPreview = reject;
        }),
    );
    let scope = "pairing-a";
    let transfers = [transfer("a".repeat(64))];
    const onError = vi.fn();
    const controller = new FilePreviewController({
      getScope: () => scope,
      getTransfer: (id) => transfers.find((item) => item.transferId === id),
      onError,
    });

    const loading = controller.ensure(transfers[0]!);
    await Promise.resolve();
    scope = "pairing-b";
    transfers = [transfer("b".repeat(64))];
    rejectPreview?.(new Error("old pairing failed"));

    expect(await loading).toBeUndefined();
    expect(onError).not.toHaveBeenCalled();
  });

  it("does not request a preview without a content commitment", async () => {
    const item = transfer("a".repeat(64));
    delete item.contentSha256;
    const controller = new FilePreviewController({
      getScope: () => "pairing-a",
      getTransfer: () => item,
      onError: vi.fn(),
    });

    await controller.ensure(item);

    expect(mocks.filePreview).not.toHaveBeenCalled();
    expect(item.previewUrl).toBeUndefined();
  });
});
