export type SyncReason = "periodic" | "stale" | "visibility";

interface SyncPolicyOptions {
  sync: (reason: SyncReason) => boolean | Promise<boolean>;
  isVisible: () => boolean;
  hasPeer: () => boolean;
  now?: () => number;
  setIntervalFn?: (callback: () => void, milliseconds: number) => number;
  clearIntervalFn?: (timer: number) => void;
  periodicMs?: number;
  staleMs?: number;
}

export class SyncPolicy {
  private readonly sync: SyncPolicyOptions["sync"];
  private readonly isVisible: SyncPolicyOptions["isVisible"];
  private readonly hasPeer: SyncPolicyOptions["hasPeer"];
  private readonly now: () => number;
  private readonly setIntervalFn: NonNullable<
    SyncPolicyOptions["setIntervalFn"]
  >;
  private readonly clearIntervalFn: NonNullable<
    SyncPolicyOptions["clearIntervalFn"]
  >;
  private readonly periodicMs: number;
  private readonly staleMs: number;
  private timer = 0;
  private inFlight = false;
  private lastAttemptAt: number;
  private retryNotBefore = 0;
  private failures = 0;

  constructor(options: SyncPolicyOptions) {
    this.sync = options.sync;
    this.isVisible = options.isVisible;
    this.hasPeer = options.hasPeer;
    this.now = options.now ?? (() => Date.now());
    this.setIntervalFn =
      options.setIntervalFn ??
      ((callback, milliseconds) => window.setInterval(callback, milliseconds));
    this.clearIntervalFn =
      options.clearIntervalFn ?? ((timer) => window.clearInterval(timer));
    this.periodicMs = options.periodicMs ?? 30_000;
    this.staleMs = options.staleMs ?? 5 * 60_000;
    this.lastAttemptAt = this.now();
  }

  start() {
    if (this.timer) return;
    this.timer = this.setIntervalFn(
      () => void this.poll(),
      Math.min(this.periodicMs, 30_000),
    );
  }

  stop() {
    if (!this.timer) return;
    this.clearIntervalFn(this.timer);
    this.timer = 0;
  }

  async visibilityChanged(): Promise<boolean> {
    if (!this.isVisible()) return false;
    return this.run("visibility", this.now());
  }

  async poll(): Promise<boolean> {
    const now = this.now();
    if (now < this.retryNotBefore) return false;
    if (
      this.isVisible() &&
      this.hasPeer() &&
      now - this.lastAttemptAt >= this.periodicMs
    ) {
      return this.run("periodic", now);
    }
    if (now - this.lastAttemptAt >= this.staleMs) return this.run("stale", now);
    return false;
  }

  private async run(reason: SyncReason, now: number): Promise<boolean> {
    if (this.inFlight || now < this.retryNotBefore) return false;
    this.inFlight = true;
    this.lastAttemptAt = now;
    try {
      const succeeded = await this.sync(reason);
      if (succeeded) {
        this.failures = 0;
        this.retryNotBefore = 0;
      } else {
        this.recordFailure(now);
      }
      return succeeded;
    } catch {
      this.recordFailure(now);
      return false;
    } finally {
      this.inFlight = false;
    }
  }

  private recordFailure(now: number) {
    this.failures += 1;
    const delay = Math.min(
      this.staleMs,
      this.periodicMs * 2 ** Math.min(this.failures - 1, 4),
    );
    this.retryNotBefore = now + delay;
  }
}
