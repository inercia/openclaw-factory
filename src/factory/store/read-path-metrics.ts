/**
 * Aggregate read-path metrics for the viewer RPC surface.
 *
 * The counters exist to measure read amplification, queue saturation and BUSY
 * bursts before and after the read-path fixes. Recording stays aggregate: one
 * sample per finished call, and at most one summary log line per window. No
 * per-request log line is emitted.
 *
 * Retention is bounded twice:
 * - Counters cover the current window and roll over after `windowMs` (default
 *   one hour). The previous window emits one aggregate log line first.
 * - Duration samples keep at most `sampleLimit` values per method (default
 *   512, a ring buffer), so percentile memory stays bounded.
 */

export const READ_PATH_DEFAULT_WINDOW_MS = 60 * 60 * 1000;
export const READ_PATH_DEFAULT_SAMPLE_LIMIT = 512;

export interface ReadPathOutcome {
  readonly ok: boolean;
  /** Public failure code when `ok` is false: BUSY, CONFLICT, UNAVAILABLE... */
  readonly code?: string;
}

export interface ReadPathQueueDepth {
  readonly active: number;
  readonly queued: number;
}

export interface ReadPathMethodMetrics {
  readonly method: string;
  readonly calls: number;
  readonly successes: number;
  /** Calls rejected as BUSY; a subset of `failures`. */
  readonly busy: number;
  /** Every rejected call, including BUSY. */
  readonly failures: number;
  readonly queueDepthHighWater: number;
  readonly p50Ms: number;
  readonly p95Ms: number;
  readonly maxMs: number;
  /** Duration samples retained for the percentiles (at most `sampleLimit`). */
  readonly samples: number;
}

export interface ReadPathSnapshot {
  /** Start of the current counting window, ISO-8601. */
  readonly since: string;
  readonly windowMs: number;
  readonly sampleLimit: number;
  readonly totalCalls: number;
  readonly totalSuccesses: number;
  readonly totalBusy: number;
  readonly totalFailures: number;
  readonly queueDepthHighWater: number;
  readonly queueDepth: ReadPathQueueDepth;
  /** Placeholder for the per-ticket registry: identical reads it coalesces. */
  readonly coalescedOperations: number;
  readonly methods: readonly ReadPathMethodMetrics[];
}

export interface ReadPathMetricsOptions {
  readonly now?: () => number;
  readonly readQueueDepth?: () => ReadPathQueueDepth;
  /** Aggregate sink; used once per window rollover, never per call. */
  readonly log?: (message: string) => void;
  readonly windowMs?: number;
  readonly sampleLimit?: number;
}

interface MethodCounters {
  calls: number;
  successes: number;
  busy: number;
  failures: number;
  maxDurationMs: number;
  queueDepthHighWater: number;
  readonly samples: number[];
  nextSample: number;
}

/** Nearest-rank percentile over an ascending array; 0 for an empty input. */
function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(fraction * sorted.length)));
  return sorted[rank - 1] ?? 0;
}

function nonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}

export class ReadPathMetrics {
  private readonly now: () => number;
  private readonly readQueueDepth: () => ReadPathQueueDepth;
  private readonly log: ((message: string) => void) | undefined;
  readonly windowMs: number;
  readonly sampleLimit: number;

  private windowStartedAt: number;
  private counters = new Map<string, MethodCounters>();
  private totalCalls = 0;
  private totalSuccesses = 0;
  private totalBusy = 0;
  private totalFailures = 0;
  private queueDepthHighWater = 0;
  private coalescedOperations = 0;

  constructor(options: ReadPathMetricsOptions = {}) {
    this.now = options.now ?? Date.now;
    this.readQueueDepth = options.readQueueDepth ?? (() => ({ active: 0, queued: 0 }));
    this.log = options.log;
    this.windowMs = Math.max(1, options.windowMs ?? READ_PATH_DEFAULT_WINDOW_MS);
    this.sampleLimit = Math.max(1, Math.floor(options.sampleLimit ?? READ_PATH_DEFAULT_SAMPLE_LIMIT));
    this.windowStartedAt = this.now();
  }

  /** Current store queue depth, as reported by the runner. */
  queueDepth(): ReadPathQueueDepth {
    const depth = this.readQueueDepth();
    return { active: nonNegative(depth.active), queued: nonNegative(depth.queued) };
  }

  /**
   * Starts one sample for a method and returns its completion callback. The
   * callback is idempotent, so a `finally` block cannot count twice.
   */
  begin(method: string): (outcome: ReadPathOutcome) => void {
    const startedAt = this.now();
    this.rollWindow(startedAt);
    const counters = this.countersFor(method);
    counters.calls += 1;
    this.totalCalls += 1;
    const queued = this.queueDepth().queued;
    counters.queueDepthHighWater = Math.max(counters.queueDepthHighWater, queued);
    this.queueDepthHighWater = Math.max(this.queueDepthHighWater, queued);
    let recorded = false;
    return (outcome) => {
      if (recorded) return;
      recorded = true;
      const durationMs = nonNegative(this.now() - startedAt);
      this.retainSample(counters, durationMs);
      counters.maxDurationMs = Math.max(counters.maxDurationMs, durationMs);
      if (outcome.ok) {
        counters.successes += 1;
        this.totalSuccesses += 1;
        return;
      }
      counters.failures += 1;
      this.totalFailures += 1;
      if (outcome.code === "BUSY") {
        counters.busy += 1;
        this.totalBusy += 1;
      }
    };
  }

  /** Incremented by the per-ticket registry when it reuses an in-flight read. */
  recordCoalesced(count = 1): void {
    if (!Number.isInteger(count) || count < 0) {
      throw new TypeError("coalesced count must be a non-negative integer");
    }
    this.coalescedOperations += count;
  }

  /** Counters since the current window started. */
  snapshot(): ReadPathSnapshot {
    const methods = [...this.counters.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([method, counters]): ReadPathMethodMetrics => {
        const sorted = [...counters.samples].sort((left, right) => left - right);
        return {
          method,
          calls: counters.calls,
          successes: counters.successes,
          busy: counters.busy,
          failures: counters.failures,
          queueDepthHighWater: counters.queueDepthHighWater,
          p50Ms: percentile(sorted, 0.5),
          p95Ms: percentile(sorted, 0.95),
          maxMs: counters.maxDurationMs,
          samples: sorted.length,
        };
      });
    return {
      since: new Date(this.windowStartedAt).toISOString(),
      windowMs: this.windowMs,
      sampleLimit: this.sampleLimit,
      totalCalls: this.totalCalls,
      totalSuccesses: this.totalSuccesses,
      totalBusy: this.totalBusy,
      totalFailures: this.totalFailures,
      queueDepthHighWater: this.queueDepthHighWater,
      queueDepth: this.queueDepth(),
      coalescedOperations: this.coalescedOperations,
      methods,
    };
  }

  /** Drops every counter and starts a new window. Used by tests and operators. */
  reset(): void {
    this.clear(this.now());
  }

  private countersFor(method: string): MethodCounters {
    const existing = this.counters.get(method);
    if (existing) return existing;
    const created: MethodCounters = {
      calls: 0,
      successes: 0,
      busy: 0,
      failures: 0,
      maxDurationMs: 0,
      queueDepthHighWater: 0,
      samples: [],
      nextSample: 0,
    };
    this.counters.set(method, created);
    return created;
  }

  private retainSample(counters: MethodCounters, durationMs: number): void {
    if (counters.samples.length < this.sampleLimit) {
      counters.samples.push(durationMs);
      return;
    }
    counters.samples[counters.nextSample] = durationMs;
    counters.nextSample = (counters.nextSample + 1) % this.sampleLimit;
  }

  private rollWindow(now: number): void {
    if (now - this.windowStartedAt < this.windowMs) return;
    if (this.totalCalls > 0 && this.log) this.log(this.windowSummary());
    this.clear(now);
  }

  private clear(now: number): void {
    this.counters = new Map();
    this.totalCalls = 0;
    this.totalSuccesses = 0;
    this.totalBusy = 0;
    this.totalFailures = 0;
    this.queueDepthHighWater = 0;
    this.coalescedOperations = 0;
    this.windowStartedAt = now;
  }

  /** One aggregate line: totals plus the method with the worst p95. */
  private windowSummary(): string {
    let slowest = "";
    let slowestP95 = -1;
    for (const [method, counters] of this.counters) {
      const sorted = [...counters.samples].sort((left, right) => left - right);
      const p95 = percentile(sorted, 0.95);
      if (p95 > slowestP95) {
        slowest = method;
        slowestP95 = p95;
      }
    }
    const windowSeconds = Math.round((this.now() - this.windowStartedAt) / 1000);
    return [
      "factory: read path window",
      `calls=${this.totalCalls}`,
      `busy=${this.totalBusy}`,
      `failures=${this.totalFailures}`,
      `coalesced=${this.coalescedOperations}`,
      `queue_hw=${this.queueDepthHighWater}`,
      `window_s=${windowSeconds}`,
      ...(slowest ? [`slowest=${slowest}`, `p95_ms=${slowestP95}`] : []),
    ].join(" ");
  }
}
