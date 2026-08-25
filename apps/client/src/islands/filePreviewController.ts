import { api } from "../lib/api.js";
import { isPreviewableMimeType } from "../lib/outgoingPreview.js";
import { MAX_LOCAL_PREVIEW_ITEMS } from "../lib/previewCache.js";
import type { Transfer } from "../lib/types.js";

interface PreviewControllerOptions {
  getTransfer: (transferId: string) => Transfer | undefined;
  onChange: () => void;
  onError: (message: string, detail?: unknown) => void;
}

const RETRY_DELAY_MS = 30_000;

/** Loads bounded receiver previews through the authenticated API request path. */
export class FilePreviewController {
  private readonly loading = new Map<string, Promise<void>>();
  private readonly retryAfter = new Map<string, number>();
  private readonly attempted = new Set<string>();

  constructor(private readonly options: PreviewControllerOptions) {}

  loadAll(transfers: Transfer[]): void {
    for (const transfer of transfers.slice(-MAX_LOCAL_PREVIEW_ITEMS)) {
      void this.load(transfer, false);
    }
  }

  async ensure(transfer: Transfer): Promise<Transfer | undefined> {
    await this.load(transfer, true);
    return this.options.getTransfer(transfer.transferId);
  }

  private async load(transfer: Transfer, force: boolean): Promise<void> {
    if (
      transfer.outgoing ||
      transfer.removed ||
      !transfer.complete ||
      transfer.previewUrl ||
      !isPreviewableMimeType(transfer.mimeType || "") ||
      (!force && this.attempted.has(transfer.transferId)) ||
      (!force && (this.retryAfter.get(transfer.transferId) || 0) > Date.now())
    )
      return;

    const transferId = transfer.transferId;
    let pending = this.loading.get(transferId);
    if (!pending) {
      pending = this.fetch(transferId).finally(() => {
        this.loading.delete(transferId);
      });
      this.loading.set(transferId, pending);
    }
    await pending;
  }

  private async fetch(transferId: string): Promise<void> {
    try {
      const blob = await api.filePreview(transferId);
      const previewUrl = URL.createObjectURL(blob);
      const current = this.options.getTransfer(transferId);
      if (!current || current.removed || !current.complete) {
        URL.revokeObjectURL(previewUrl);
        return;
      }
      current.previewUrl = previewUrl;
      current.previewBytes = blob.size;
      this.attempted.add(transferId);
      this.retryAfter.delete(transferId);
      this.options.onChange();
    } catch (error) {
      this.retryAfter.set(transferId, Date.now() + RETRY_DELAY_MS);
      this.options.onError("Received-file preview could not be loaded", error);
    }
  }
}
