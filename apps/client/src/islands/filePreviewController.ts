import { api } from "../lib/api.js";
import { isPreviewableMimeType } from "../lib/outgoingPreview.js";
import type { Transfer } from "../lib/types.js";

interface PreviewControllerOptions {
  getScope: () => string;
  getTransfer: (transferId: string) => Transfer | undefined;
  onError: (message: string, detail?: unknown) => void;
}

/** Loads bounded receiver previews through the authenticated API request path. */
export class FilePreviewController {
  private pending:
    | {
        key: string;
        controller: AbortController;
        work: Promise<Transfer | undefined>;
      }
    | undefined;

  constructor(private readonly options: PreviewControllerOptions) {}

  cancel(): void {
    this.pending?.controller.abort();
    this.pending = undefined;
  }

  async ensure(transfer: Transfer): Promise<Transfer | undefined> {
    const scope = this.options.getScope();
    if (
      !scope ||
      transfer.outgoing ||
      transfer.removed ||
      !transfer.complete ||
      !transfer.contentSha256 ||
      !isPreviewableMimeType(transfer.mimeType || "")
    )
      return;
    if (transfer.previewUrl) return transfer;
    const key = JSON.stringify([
      scope,
      transfer.transferId,
      transfer.contentSha256,
    ]);
    if (this.pending?.key === key) return this.pending.work;
    this.cancel();
    const controller = new AbortController();
    const work = this.fetch(scope, transfer, controller.signal).finally(() => {
      if (this.pending?.controller === controller) this.pending = undefined;
    });
    this.pending = { key, controller, work };
    return work;
  }

  private async fetch(
    scope: string,
    transfer: Transfer,
    signal: AbortSignal,
  ): Promise<Transfer | undefined> {
    try {
      const blob = await api.filePreview(transfer.transferId, signal);
      const current = this.options.getTransfer(transfer.transferId);
      if (
        signal.aborted ||
        scope !== this.options.getScope() ||
        !samePreviewTarget(current, transfer)
      )
        return;
      if (current.previewUrl) return current;
      current.previewUrl = URL.createObjectURL(blob);
      current.previewBytes = blob.size;
      return current;
    } catch (error) {
      if (
        signal.aborted ||
        scope !== this.options.getScope() ||
        !samePreviewTarget(
          this.options.getTransfer(transfer.transferId),
          transfer,
        )
      )
        return;
      this.options.onError("Received-file preview could not be loaded", error);
    }
  }
}

function samePreviewTarget(
  current: Transfer | undefined,
  requested: Transfer,
): current is Transfer {
  return Boolean(
    current &&
    !current.outgoing &&
    !current.removed &&
    current.complete &&
    current.contentSha256 === requested.contentSha256,
  );
}
