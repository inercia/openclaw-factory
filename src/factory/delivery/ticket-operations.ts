/**
 * Per-ticket operation registry: single-flight reads and serialized writes.
 *
 * The runner's store queue serializes `bd` processes per store, which is
 * coarse: it cannot tell that two board clicks target the same ticket. This
 * registry adds the missing ticket-level coordination inside one process:
 *
 * - an identical read (same workspace, ticket, operation and revision) joins
 *   the promise already in flight instead of starting a second one;
 * - writes for one ticket run FIFO, so a second change never overtakes the
 *   first;
 * - a write that had to wait re-reads the ticket and refuses with a conflict
 *   when the status or update time the caller rendered from is gone;
 * - a repeated intent with the same idempotency key returns the first result
 *   instead of applying twice.
 *
 * This is an in-process optimization, never a lock. Agents and other processes
 * write through `bd` directly, and the store guard stays authoritative: a
 * write this registry let through still loses at the store when its guarded
 * precondition no longer matches. Reads never wait for a write to a different
 * ticket. A write operation must not call `runRead` for its own ticket: it
 * already holds the lane and must re-read through the fresh store path.
 */

/** One ticket in one workspace. */
export interface TicketKey {
  readonly workspaceId: string;
  readonly issueId: string;
}

/** A read whose identical in-flight copy can be shared. */
export interface TicketReadKey extends TicketKey {
  /** Stable operation name, for example `body`, `comments` or `delivery`. */
  readonly operation: string;
  /** The revision the result depends on; a different revision is a new read. */
  readonly revision?: string;
}

/** The fields a queued write revalidates against the store. */
export interface TicketObservation {
  readonly status?: string;
  /** Epoch milliseconds, as reported by the store's `updated_at`. */
  readonly updatedAt?: number;
}

export interface TicketOperationHooks {
  /** Fresh store observation; absent skips revalidation and leaves the guard to the store. */
  observe?(workspaceId: string, issueId: string): Promise<TicketObservation | undefined>;
  /** Drop cached ticket parts after a write that changed the store. */
  invalidated?(workspaceId: string, issueId: string): void;
  /** Tell the board a write landed, so the next refresh fetches again. */
  notified?(workspaceId: string, issueId: string): void;
}

export interface TicketWriteOptions<T> {
  /** The status the caller rendered from; a stale value is refused as a conflict. */
  readonly expectedStatus?: string;
  /** The `updated_at` (epoch milliseconds) the caller rendered from. */
  readonly expectedUpdatedAt?: number;
  /** The same key never applies twice; the first successful result is returned. */
  readonly idempotencyKey?: string;
  /** Whether the result means the store changed; defaults to always true. */
  readonly succeeded?: (result: T) => boolean;
}

export interface TicketOperationStats {
  readonly reads: number;
  readonly coalescedReads: number;
  /** Reads that waited for an in-flight write to the same ticket. */
  readonly readWaits: number;
  readonly writes: number;
  /** Writes that found another write for the same ticket already queued. */
  readonly writeWaits: number;
  readonly conflicts: number;
  readonly idempotentReplays: number;
}

export interface TicketOperations {
  /** Shares an identical in-flight read; waits out an in-flight write first. */
  runRead<T>(key: TicketReadKey, operation: () => Promise<T>): Promise<T>;
  /** Runs one ticket write after the previous one; revalidates a queued write. */
  runWrite<T>(
    key: TicketKey,
    operation: () => Promise<T>,
    options?: TicketWriteOptions<T>,
  ): Promise<T>;
  /** Totals since construction, for the diagnostics surface. */
  stats(): TicketOperationStats;
}

/** A queued write lost its guarded precondition before it could run. */
export class TicketConflictError extends Error {
  readonly code = "CONFLICT";

  constructor(
    readonly issueId: string,
    message: string,
  ) {
    super(message);
    this.name = "TicketConflictError";
  }
}

interface Lane {
  /** Settles when the last queued write has settled; never rejects. */
  tail: Promise<void>;
  queued: number;
}

/** Results kept for idempotent retries; the oldest entry is evicted. */
const MAX_IDEMPOTENT_RESULTS = 256;

export function createTicketOperations(hooks: TicketOperationHooks = {}): TicketOperations {
  const reads = new Map<string, Promise<unknown>>();
  const lanes = new Map<string, Lane>();
  const intents = new Map<string, Promise<unknown>>();
  const counters = {
    reads: 0,
    coalescedReads: 0,
    readWaits: 0,
    writes: 0,
    writeWaits: 0,
    conflicts: 0,
    idempotentReplays: 0,
  };

  const laneKey = (key: TicketKey): string => `${key.workspaceId}\u0000${key.issueId}`;

  const readKey = (key: TicketReadKey): string =>
    [key.workspaceId, key.issueId, key.operation, key.revision ?? ""].join("\u0000");

  const laneFor = (ticketKey: string): Lane => {
    const existing = lanes.get(ticketKey);
    if (existing) return existing;
    const created: Lane = { tail: Promise.resolve(), queued: 0 };
    lanes.set(ticketKey, created);
    return created;
  };

  const rememberIntent = (key: string, result: Promise<unknown>): void => {
    intents.set(key, result);
    while (intents.size > MAX_IDEMPOTENT_RESULTS) {
      const oldest = intents.keys().next().value;
      if (oldest === undefined) break;
      intents.delete(oldest);
    }
  };

  /** A failed or ineffective attempt must stay retryable. */
  const forgetIntent = (key: string, result: Promise<unknown>): void => {
    if (intents.get(key) === result) intents.delete(key);
  };

  /**
   * Compares the caller's guard with a fresh observation. An unreadable
   * ticket is not a conflict: the guarded store write stays the authority and
   * decides. A changed status or update time is a conflict because the caller
   * prepared the change against state that no longer exists.
   */
  const revalidate = async (
    key: TicketKey,
    options: TicketWriteOptions<unknown>,
  ): Promise<void> => {
    if (!hooks.observe) return;
    if (options.expectedStatus === undefined && options.expectedUpdatedAt === undefined) return;
    const observation = await hooks.observe(key.workspaceId, key.issueId);
    if (!observation) return;
    let changed: string | undefined;
    if (options.expectedStatus !== undefined && observation.status !== undefined &&
        observation.status !== options.expectedStatus) {
      changed = `its status is now ${observation.status}`;
    } else if (options.expectedUpdatedAt !== undefined && observation.updatedAt !== undefined &&
        observation.updatedAt !== options.expectedUpdatedAt) {
      changed = "it was edited";
    }
    if (!changed) return;
    counters.conflicts += 1;
    throw new TicketConflictError(
      key.issueId,
      `Ticket ${key.issueId} changed while this change waited: ${changed}. Re-read it before retrying.`,
    );
  };

  const runRead = <T>(key: TicketReadKey, operation: () => Promise<T>): Promise<T> => {
    counters.reads += 1;
    const keyOfRead = readKey(key);
    const pending = reads.get(keyOfRead) as Promise<T> | undefined;
    if (pending) {
      counters.coalescedReads += 1;
      return pending;
    }
    const request = (async () => {
      const lane = lanes.get(laneKey(key));
      if (lane && lane.queued > 0) {
        // A write for this ticket is queued or running: reading now would
        // answer state the write is about to change.
        counters.readWaits += 1;
        await lane.tail;
      }
      return operation();
    })().finally(() => {
      if (reads.get(keyOfRead) === request) reads.delete(keyOfRead);
    });
    reads.set(keyOfRead, request);
    return request;
  };

  const runWrite = <T>(
    key: TicketKey,
    operation: () => Promise<T>,
    options: TicketWriteOptions<T> = {},
  ): Promise<T> => {
    counters.writes += 1;
    const ticketKey = laneKey(key);
    const intentKey = options.idempotencyKey
      ? `${ticketKey}\u0000${options.idempotencyKey}`
      : undefined;
    if (intentKey) {
      const known = intents.get(intentKey) as Promise<T> | undefined;
      if (known) {
        counters.idempotentReplays += 1;
        return known;
      }
    }

    const lane = laneFor(ticketKey);
    const previous = lane.tail;
    if (lane.queued > 0) counters.writeWaits += 1;
    lane.queued += 1;
    let release = (): void => undefined;
    lane.tail = new Promise<void>((resolve) => {
      release = resolve;
    });

    const request = (async () => {
      // FIFO: wait for every write enqueued before this one. A failed or
      // conflicting predecessor still releases its slot.
      await previous;
      try {
        await revalidate(key, options as TicketWriteOptions<unknown>);
        const result = await operation();
        if (options.succeeded?.(result) ?? true) {
          hooks.invalidated?.(key.workspaceId, key.issueId);
          hooks.notified?.(key.workspaceId, key.issueId);
        }
        return result;
      } finally {
        lane.queued -= 1;
        if (lane.queued === 0 && lanes.get(ticketKey) === lane) lanes.delete(ticketKey);
        release();
      }
    })();

    if (intentKey) {
      // Registered eagerly so a duplicate arriving while the first attempt is
      // still running joins it instead of applying twice. Only a result that
      // changed the store survives that attempt; a failure is forgotten so a
      // retry can run again.
      rememberIntent(intentKey, request);
      request.then(
        (result) => {
          if (!(options.succeeded?.(result) ?? true)) forgetIntent(intentKey, request);
        },
        () => forgetIntent(intentKey, request),
      );
    }
    return request;
  };

  return {
    runRead,
    runWrite,
    stats: () => ({ ...counters }),
  };
}
