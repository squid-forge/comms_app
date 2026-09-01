import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  filePreview: vi.fn(),
}));

vi.mock("../lib/api.js", () => ({
  api: { filePreview: mocks.filePreview },
}));

import type { Transfer } from "../lib/types.js";
import { FilePreviewController } from "./filePreviewController.js";
const revokeObjectUrl = vi.fn();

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
    revokeObjectUrl.mockReset();
    let objectUrl = 0;
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      value: vi.fn(() => `blob:preview-${++objectUrl}`),
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      value: revokeObjectUrl,
    });
  });

  it("isolates pending previews by pairing scope and content commitment", async () => {
    const pending: Array<(blob: Blob) => void> = [];
    mocks.filePreview.mockImplementation(
      () =>
        new Promise<Blob>((resolve) => {
          pending.push(resolve);
        }),
    );
    let scope = "pairing-a";
    let transfers = [transfer("a".repeat(64))];
    const onChange = vi.fn();
    const controller = new FilePreviewController({
      getScope: () => scope,
      getTransfer: (id) => transfers.find((item) => item.transferId === id),
      onChange,
      onError: vi.fn(),
    });

    const first = controller.ensure(transfers[0]!);
    await Promise.resolve();
    scope = "pairing-b";
    transfers = [transfer("b".repeat(64))];
    const second = controller.ensure(transfers[0]!);
    await Promise.resolve();

    expect(mocks.filePreview).toHaveBeenCalledTimes(2);
    pending[0]?.(new Blob(["old"]));
    expect(await first).toBeUndefined();
    expect(transfers[0]?.previewUrl).toBeUndefined();
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:preview-1");

    pending[1]?.(new Blob(["current"]));
    expect(await second).toBe(transfers[0]);
    expect(transfers[0]?.previewUrl).toBe("blob:preview-2");
    expect(onChange).toHaveBeenCalledOnce();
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
      onChange: vi.fn(),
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
      onChange: vi.fn(),
      onError: vi.fn(),
    });

    await controller.ensure(item);

    expect(mocks.filePreview).not.toHaveBeenCalled();
    expect(item.previewUrl).toBeUndefined();
  });
});
