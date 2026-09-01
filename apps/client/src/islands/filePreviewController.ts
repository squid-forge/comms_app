import { api } from "../lib/api.js";
import { isPreviewableMimeType } from "../lib/outgoingPreview.js";
import { MAX_LOCAL_PREVIEW_ITEMS } from "../lib/previewCache.js";
import type { Transfer } from "../lib/types.js";

interface PreviewControllerOptions {
  getScope: () => string;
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
  private activeScope = "";

  constructor(private readonly options: PreviewControllerOptions) {}

  loadAll(transfers: Transfer[]): void {
    const scope = this.captureScope();
    for (const transfer of transfers.slice(-MAX_LOCAL_PREVIEW_ITEMS)) {
      void this.load(transfer, scope, false);
    }
  }

  async ensure(transfer: Transfer): Promise<Transfer | undefined> {
    const scope = this.captureScope();
    await this.load(transfer, scope, true);
    return scope === this.options.getScope()
      ? this.options.getTransfer(transfer.transferId)
      : undefined;
  }

  private async load(
    transfer: Transfer,
    scope: string,
    force: boolean,
  ): Promise<void> {
    const requestKey = previewRequestKey(scope, transfer);
    if (
      !scope ||
      scope !== this.options.getScope() ||
      transfer.outgoing ||
      transfer.removed ||
      !transfer.complete ||
      transfer.previewUrl ||
      !transfer.contentSha256 ||
      !isPreviewableMimeType(transfer.mimeType || "") ||
      (!force && this.attempted.has(requestKey)) ||
      (!force && (this.retryAfter.get(requestKey) || 0) > Date.now())
    )
      return;

    let pending = this.loading.get(requestKey);
    if (!pending) {
      pending = this.fetch(scope, transfer, requestKey).finally(() => {
        this.loading.delete(requestKey);
      });
      this.loading.set(requestKey, pending);
    }
    await pending;
  }

  private async fetch(
    scope: string,
    transfer: Transfer,
    requestKey: string,
  ): Promise<void> {
    try {
      const blob = await api.filePreview(transfer.transferId);
      const previewUrl = URL.createObjectURL(blob);
      const current = this.options.getTransfer(transfer.transferId);
      if (
        scope !== this.options.getScope() ||
        !samePreviewTarget(current, transfer)
      ) {
        URL.revokeObjectURL(previewUrl);
        return;
      }
      if (current.previewUrl) {
        URL.revokeObjectURL(previewUrl);
        this.attempted.add(requestKey);
        this.retryAfter.delete(requestKey);
        return;
      }
      current.previewUrl = previewUrl;
      current.previewBytes = blob.size;
      this.attempted.add(requestKey);
      this.retryAfter.delete(requestKey);
      this.options.onChange();
    } catch (error) {
      if (
        scope !== this.options.getScope() ||
        !samePreviewTarget(
          this.options.getTransfer(transfer.transferId),
          transfer,
        )
      )
        return;
      this.retryAfter.set(requestKey, Date.now() + RETRY_DELAY_MS);
      this.options.onError("Received-file preview could not be loaded", error);
    }
  }

  private captureScope(): string {
    const scope = this.options.getScope();
    if (scope !== this.activeScope) {
      this.activeScope = scope;
      this.attempted.clear();
      this.retryAfter.clear();
    }
    return scope;
  }
}

function previewRequestKey(scope: string, transfer: Transfer): string {
  return `${scope}\u0000${transfer.transferId}\u0000${transfer.contentSha256 || ""}`;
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
