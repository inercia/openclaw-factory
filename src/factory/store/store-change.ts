/**
 * Shared change coalescing for the events journal (ob-3i5.203.5).
 *
 * The journal counts records; this module turns a burst into one dirty
 * snapshot and one refresh inside fixed budgets, so a burst of any size costs
 * the same memory and the same store reads. Only the durable journal produces
 * store changes now: the embedded filesystem watcher and its manifest poll were
 * deleted with the embedded store mode.
 */

import type { FactorySnapshotService } from "./snapshots.ts";

export interface StoreRefreshInfo {
  /** Number of coalesced change notifications behind this refresh. */
  readonly coalesced: number;
}

export interface StoreChangeBudgets {
  /** Quiet time that ends a burst. */
  readonly debounceMs: number;
  /** Longest a burst may delay a refresh, so a stream still updates. */
  readonly maxWaitMs: number;
  /** Minimum spacing between two refreshes of one store. */
  readonly throttleMs: number;
}

export const STORE_CHANGE_BUDGETS: StoreChangeBudgets = {
  debounceMs: 250,
  maxWaitMs: 1_000,
  throttleMs: 500,
};

/** Injectable clock so coalescing is tested without real waits. */
export interface WatchTimers {
  now(): number;
  setTimer(delayMs: number, callback: () => void): unknown;
  clearTimer(handle: unknown): void;
}

export const DEFAULT_WATCH_TIMERS: WatchTimers = {
  now: () => Date.now(),
  setTimer(delayMs, callback) {
    const timer = setTimeout(callback, Math.max(0, delayMs));
    timer.unref?.();
    return timer;
  },
  clearTimer(handle) {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  },
};

/**
 * Trailing debounce with a maximum wait and a throttle. It never stores the
 * events themselves: one counter is the whole pending state.
 */
export interface ChangeCoalescerOptions {
  /** Called once per permitted flush with the number of coalesced changes. */
  readonly onFlush: (coalesced: number) => void;
  /** Runs after the debounce and throttle windows, before the flush. */
  readonly shouldFlush?: () => boolean;
  readonly budgets?: Partial<StoreChangeBudgets>;
  readonly timers?: WatchTimers;
}

/** Coalesces a burst of change notifications into bounded refreshes. */
export class ChangeCoalescer {
  private readonly options: ChangeCoalescerOptions;
  private readonly budgets: StoreChangeBudgets;
  private readonly timers: WatchTimers;
  private readonly onFlush: (coalesced: number) => void;

  private pendingCount = 0;
  private firstPendingAt = 0;
  private lastFlushAt = Number.NEGATIVE_INFINITY;
  private burstTimer?: unknown;
  private throttleTimer?: unknown;
  private stopped = false;

  constructor(options: ChangeCoalescerOptions) {
    this.options = options;
    this.budgets = { ...STORE_CHANGE_BUDGETS, ...options.budgets };
    this.timers = options.timers ?? DEFAULT_WATCH_TIMERS;
    this.onFlush = options.onFlush;
  }

  get pending(): number {
    return this.pendingCount;
  }

  /** Records one change (or `count` at once) and arms the trailing timers. */
  notify(count = 1): void {
    if (this.stopped) return;
    const now = this.timers.now();
    if (this.pendingCount === 0) {
      this.firstPendingAt = now;
    }
    this.pendingCount += Math.max(1, count);

    // A throttled refresh is already guaranteed; count the event instead of
    // arming another timer, so a burst can never queue one refresh per event.
    if (this.throttleTimer !== undefined) return;
    this.scheduleBurst(now);
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    this.pendingCount = 0;
  }

  private scheduleBurst(now: number): void {
    if (this.burstTimer !== undefined) this.timers.clearTimer(this.burstTimer);
    const dueAt = Math.min(now + this.budgets.debounceMs, this.firstPendingAt + this.budgets.maxWaitMs);
    this.burstTimer = this.timers.setTimer(dueAt - now, () => {
      this.burstTimer = undefined;
      this.flush();
    });
  }

  private flush(): void {
    if (this.stopped || this.pendingCount === 0) return;
    const now = this.timers.now();
    const wait = this.lastFlushAt + this.budgets.throttleMs - now;
    if (wait > 0) {
      if (this.throttleTimer === undefined) {
        this.throttleTimer = this.timers.setTimer(wait, () => {
          this.throttleTimer = undefined;
          this.flush();
        });
      }
      return;
    }

    // A dropped burst still counts as a flush for throttling: otherwise a
    // stream of self-caused events would re-arm the timer on every pass.
    const coalesced = this.pendingCount;
    this.pendingCount = 0;
    this.lastFlushAt = now;
    if (this.options.shouldFlush && !this.options.shouldFlush()) return;
    this.onFlush(coalesced);
  }

  private clearTimers(): void {
    for (const handle of [this.burstTimer, this.throttleTimer]) {
      if (handle !== undefined) this.timers.clearTimer(handle);
    }
    this.burstTimer = undefined;
    this.throttleTimer = undefined;
  }
}

/**
 * The effect of a coalesced burst: retain the last view as stale and, while
 * someone is watching, fetch the store again. The refresh publishes through
 * the snapshot signal, so the caches and the next reader see the change;
 * without a lease, the next reader starts a non-blocking refresh from the dirty
 * view and an eager refresh here would spend bd calls for nothing.
 */
export function createSnapshotRefresh(
  snapshots: Pick<FactorySnapshotService, "invalidateSoft" | "refresh" | "hasActiveLease">,
): (workspaceId: string) => void {
  return (workspaceId) => {
    snapshots.invalidateSoft(workspaceId);
    if (!snapshots.hasActiveLease(workspaceId)) return;
    void snapshots.refresh(workspaceId).catch(() => undefined);
  };
}
