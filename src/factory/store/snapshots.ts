/**
 * Shared snapshot cache, subscription polling and stale/error lifecycle.
 *
 * One entry per configured workspace: verified store identity + last good
 * projection. Concurrent refreshes coalesce into a single read, manual refresh
 * and the poll share that promise, and a failed refresh never replaces a good
 * snapshot with an empty board: it marks the retained snapshot stale. A first
 * load failure is an explicit error view.
 *
 * Polling runs only while a viewer holds a lease. When the last lease expires
 * the timer stops; a manual refresh still works without a lease.
 */

import {
  decodeListPayload,
  type DecodeDiagnostic,
  type DecodedIssues,
} from "./decode.ts";
import type { FactoryIssueDto } from "../../shared/contracts.ts";
import type { ViewerReadinessExplanation } from "../../shared/viewer-types.ts";
import { countStoreProjectionRows, type StoreProjectionCounts } from "../../shared/store-projection.ts";
import {
  projectBoards,
  type BoardProjection,
  type ProjectedBoard,
  type ProjectionDiagnostic,
} from "./project.ts";
import {
  computeReadyWork,
  DEFAULT_READY_SOURCE,
  type ReadyDiagnostic,
  type ReadySource,
} from "./ready.ts";
import {
  identityKey,
  WorkspaceError,
  type FactoryStoreReader,
  type WorkspaceRegistry,
} from "./workspaces.ts";

export type SnapshotHealth = "ok" | "stale" | "error";

export interface SnapshotError {
  /** Stable machine code; never a filesystem path or raw CLI stderr. */
  readonly code: string;
  readonly message: string;
}

export interface SnapshotView {
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly schemaVersion?: number;
  readonly doltMode?: string;
  /** Authoritative open and in_progress counts from this exact list read. */
  readonly counts?: StoreProjectionCounts;
  /** Plugin cache counter; increments only on a published snapshot. */
  readonly generation: number;
  /** Time of the last successful read (or of this error when none exists). */
  readonly capturedAt: string;
  readonly refreshedAt: string;
  readonly health: SnapshotHealth;
  /** Whether the board is live or awaiting revalidation. */
  readonly source: "live" | "cache";
  /** Age of the captured board when this view was materialized. */
  readonly ageMs: number;
  readonly boards: readonly ProjectedBoard[];
  readonly unfiled: readonly FactoryIssueDto[];
  readonly diagnostics: readonly string[];
  /**
   * Blocker-aware ids computed from the same list rows (or read from
   * `bd ready` under the temporary rollout flag). Undefined means readiness is
   * unavailable: selection must not fall back to status or dependency counts.
   */
  readonly readyIds?: readonly string[];
  readonly readyExplanations?: readonly ViewerReadinessExplanation[];
  readonly readyError?: SnapshotError;
  readonly lastError?: SnapshotError;
}

export interface SnapshotServiceBudgets {
  /** Subscribed poll interval. */
  pollIntervalMs: number;
  /** Cap for failure backoff. */
  backoffMaxMs: number;
  /** A snapshot older than this is reported stale even before a failure. */
  staleAfterMs: number;
  /** How long a viewer lease keeps polling alive. */
  leaseTtlMs: number;
  /** Maximum diagnostics kept per snapshot. */
  diagnosticsLimit: number;
}

export const SNAPSHOT_BUDGETS: SnapshotServiceBudgets = {
  pollIntervalMs: 30_000,
  backoffMaxMs: 120_000,
  staleAfterMs: 120_000,
  leaseTtlMs: 60_000,
  diagnosticsLimit: 20,
};

/**
 * Revalidation retries after a store write crossed an in-flight read. Bounded:
 * one retry absorbs the burst that invalidated the view, while a continuous
 * write stream must still publish so observers (the client push hint among
 * them) keep moving.
 */
const REFRESH_EPOCH_RETRIES = 1;

export interface SnapshotServiceOptions {
  readonly registry: WorkspaceRegistry;
  readonly reader: FactoryStoreReader & {
    /** Authoritative read that bypasses repository viewer caches when present. */
    readonly readFresh?: FactoryStoreReader["read"];
  };
  readonly budgets?: Partial<SnapshotServiceBudgets>;
  /**
   * Where the ready set comes from. `computed` (default) derives it from the
   * list rows; `bd` keeps the previous per-refresh subprocess as a temporary
   * rollout fallback.
   */
  readonly readiness?: ReadySource;
  readonly now?: () => number;
}

export type SnapshotListener = (view: SnapshotView) => void;

export class SnapshotServiceClosedError extends Error {
  readonly code = "closed";

  constructor() {
    super("Snapshot service is stopped");
    this.name = "SnapshotServiceClosedError";
  }
}

interface Entry {
  snapshot?: SnapshotView;
  /** Last good view retained across a hard invalidation as a failure fallback. */
  fallback?: SnapshotView;
  capturedAtMs?: number;
  identityKey?: string;
  generation: number;
  failures: number;
  /** True after a watcher invalidation until a matching live read is published. */
  dirty: boolean;
  /** Bumped by either invalidator; a read that crossed a write is not published. */
  epoch: number;
  inFlight?: Promise<SnapshotView>;
  timer?: ReturnType<typeof setTimeout>;
  readonly leases: Map<string, number>;
}

const MESSAGES: Record<string, string> = {
  closed: "The snapshot service is stopped",
  command_failed: "The Factory store read failed; retrying…",
  conflict: "The Factory store read conflicted; retrying…",
  cancelled: "The Factory store read was cancelled; retrying…",
  invalid_store_payload: "The Factory store could not be verified",
  invalid_output: "The Factory CLI returned unreadable output; retrying…",
  missing_executable: "The Factory CLI is not available",
  not_found: "The Factory store has no readable issues",
  output_too_large: "The Factory CLI produced too much data",
  queue_full: "The Factory store read queue is full; retrying…",
  queue_timeout: "The Factory store read waited too long; retrying…",
  row_limit: "The board exceeds the supported size",
  store_locked: "The Factory store is busy; retrying…",
  store_not_embedded: "Only server-mode Factory stores are supported",
  store_redirected: "Redirected Factory stores are not supported",
  store_worktree: "Worktree Factory stores are not supported",
  readiness_incomplete: "The Factory store rows were incomplete; readiness is unavailable",
  timeout: "The Factory store read timed out; retrying…",
  unknown_workspace: "Workspace is not configured",
  unsupported_version: "The Factory CLI version is not supported",
  unsupported_identity: "The Factory store identity is not supported",
  version_mismatch: "The Factory CLI version is not supported",
};

function describe(code: string, shape?: "store-root" | "checkout"): SnapshotError {
  const message = MESSAGES[code] ?? "The board could not be refreshed";
  return {
    code,
    message: shape ? `${message} (resolved root shape: ${shape})` : message,
  };
}

export class FactorySnapshotService {
  private readonly registry: WorkspaceRegistry;
  private readonly reader: SnapshotServiceOptions["reader"];
  private readonly budgets: SnapshotServiceBudgets;
  private readonly readiness: ReadySource;
  private readonly now: () => number;
  private readonly entries = new Map<string, Entry>();
  private readonly listeners = new Set<SnapshotListener>();
  private stopped = false;
  private stopping?: Promise<void>;

  constructor(options: SnapshotServiceOptions) {
    this.registry = options.registry;
    this.reader = options.reader;
    this.budgets = { ...SNAPSHOT_BUDGETS, ...options.budgets };
    this.readiness = options.readiness ?? DEFAULT_READY_SOURCE;
    this.now = options.now ?? (() => Date.now());
  }

  /** Canonical interval for clients that read the cache while this service keeps it fresh. */
  get pollIntervalMs(): number {
    return this.budgets.pollIntervalMs;
  }

  /**
   * Returns the current view and registers a viewer lease so polling keeps the
   * snapshot fresh. Unknown workspaces are rejected, not turned into an empty
   * board.
   */
  async read(workspaceId: string, subscriberId = "default"): Promise<SnapshotView> {
    this.assertOpen();
    this.registry.resolve(workspaceId);
    const entry = this.entry(workspaceId);
    entry.leases.set(subscriberId, this.now() + this.budgets.leaseTtlMs);

    const cached = entry.snapshot ? this.materialize(entry) : undefined;
    if (cached) {
      if (entry.dirty) {
        void this.refreshEntry(workspaceId, entry).catch(() => undefined);
      }
      this.schedule(workspaceId, entry);
      return cached;
    }
    return this.refresh(workspaceId);
  }

  /** Manual refresh: coalesces with an in-flight read and never needs a lease. */
  async refresh(workspaceId: string): Promise<SnapshotView> {
    this.assertOpen();
    this.registry.resolve(workspaceId);
    return this.refreshEntry(workspaceId, this.entry(workspaceId));
  }

  /**
   * Drops the cached view after a write. The next read fetches the store again,
   * and a list read that started before the write is discarded rather than
   * published as the post-write view.
   */
  invalidate(workspaceId: string): void {
    const entry = this.entry(workspaceId);
    entry.epoch += 1;
    entry.dirty = false;
    entry.failures = 0;
    if (entry.snapshot && entry.snapshot.health !== "error") {
      entry.fallback = {
        ...entry.snapshot,
        health: "stale",
        source: "cache",
        ageMs: this.ageOf(entry.snapshot),
        readyIds: undefined,
        readyExplanations: undefined,
        readyError: undefined,
      };
    }
    entry.snapshot = undefined;
    entry.capturedAtMs = undefined;
  }

  /**
   * Marks an externally observed store change without dropping the last live
   * view. Readers receive that view as stale and unconfirmed while one
   * coalesced refresh revalidates it in the background.
   */
  invalidateSoft(workspaceId: string): void {
    const entry = this.entry(workspaceId);
    entry.epoch += 1;
    entry.dirty = true;
    entry.failures = 0;
    if (!entry.snapshot) return;
    entry.snapshot = {
      ...entry.snapshot,
      health: "stale",
      source: "cache",
      ageMs: this.ageOf(entry.snapshot),
      readyIds: undefined,
      readyExplanations: undefined,
      readyError: undefined,
    };
  }

  /**
   * Observes every successfully published snapshot. Listeners are isolated:
   * a throwing observer cannot turn a good refresh into an error.
   */
  observe(listener: SnapshotListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * True while a viewer lease is live for the workspace. The store watcher
   * refreshes only in that case: with nobody watching, the next read fetches
   * the store anyway and an eager refresh would spend bd calls for nothing.
   */
  hasActiveLease(workspaceId: string): boolean {
    const entry = this.entries.get(workspaceId);
    if (!entry) return false;
    this.pruneLeases(entry);
    return this.hasLease(entry);
  }

  /** Drops a viewer lease; polling stops once no lease is live. */
  release(workspaceId: string, subscriberId = "default"): void {
    const entry = this.entries.get(workspaceId);
    if (!entry) return;
    entry.leases.delete(subscriberId);
    this.pruneLeases(entry);
    if (!this.hasLease(entry) && entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = undefined;
    }
  }

  /** Stops timers and joins in-flight reads. Idempotent. */
  stop(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    for (const entry of this.entries.values()) {
      if (entry.timer) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      }
    }
    const pending = [...this.entries.values()]
      .map((entry) => entry.inFlight)
      .filter((value): value is Promise<SnapshotView> => Boolean(value));
    this.stopping = Promise.allSettled(pending).then(() => undefined);
    return this.stopping;
  }

  private assertOpen(): void {
    if (this.stopped) throw new SnapshotServiceClosedError();
  }

  private entry(workspaceId: string): Entry {
    const existing = this.entries.get(workspaceId);
    if (existing) return existing;
    const created: Entry = {
      generation: 0,
      failures: 0,
      dirty: false,
      epoch: 0,
      leases: new Map(),
    };
    this.entries.set(workspaceId, created);
    return created;
  }

  private refreshEntry(workspaceId: string, entry: Entry): Promise<SnapshotView> {
    if (entry.inFlight) return entry.inFlight;
    entry.inFlight = this.load(workspaceId, entry).finally(() => {
      entry.inFlight = undefined;
      this.schedule(workspaceId, entry);
    });
    return entry.inFlight;
  }

  private async load(
    workspaceId: string,
    entry: Entry,
    attempt = 0,
  ): Promise<SnapshotView> {
    const refreshedAt = new Date(this.now()).toISOString();
    const epoch = entry.epoch;
    try {
      const verified = await this.registry.verify(workspaceId, this.reader);
      const key = identityKey(verified.identity);
      if (entry.identityKey && entry.identityKey !== key) {
        // A different store behind the same workspace ID must not inherit data.
        entry.snapshot = undefined;
        entry.fallback = undefined;
        entry.capturedAtMs = undefined;
        entry.generation = 0;
        entry.failures = 0;
      }
      entry.identityKey = key;

      // The snapshot service owns list freshness, coalescing and publication.
      // A repository cache below this seam is allowed to serve detail reads,
      // but a snapshot refresh must never receive its stale list while the
      // repository revalidates in the background.
      const readList = this.reader.readFresh ?? this.reader.read;
      const result = await readList.call(this.reader, workspaceId, { command: "list" });
      if (!result.ok) throw new SnapshotLoadError(result.error.code);
      const decoded = decodeListPayload(result.value);

      if (entry.epoch !== epoch && attempt < REFRESH_EPOCH_RETRIES) {
        // A write landed while this list was in flight: its payload predates it.
        // Retry once inside the same in-flight promise so the burst that
        // invalidated the view is absorbed. The retry must stay bounded: one
        // retry per read is not enough to catch a sustained write stream, and
        // an unbounded loop would never publish, starving every observer of
        // the snapshot (the client push hint and the open board included).
        return this.load(workspaceId, entry, attempt + 1);
      }
      // Readiness is derived from the rows this refresh already decoded, so a
      // refresh pays no second `bd` process. The temporary `bd` source exists
      // only for rollout fallback. Either way, an unreadable or incomplete set
      // is explicit so the scheduler can fail closed; it never widens.
      const readiness = await this.readinessFor(workspaceId, decoded);
      const readyIds = readiness.readyIds;
      const readyExplanations = readiness.readyExplanations;
      const readyError = readiness.readyError;
      const projection = projectBoards(decoded.issues);
      const counts = countStoreProjectionRows(decoded.issues);

      const view: SnapshotView = {
        workspaceId,
        projectId: verified.identity.projectId,
        schemaVersion: verified.identity.schemaVersion,
        doltMode: verified.identity.doltMode,
        counts,
        generation: entry.generation + 1,
        capturedAt: refreshedAt,
        refreshedAt,
        health: "ok",
        source: "live",
        ageMs: Math.max(0, this.now() - Date.parse(refreshedAt)),
        boards: projection.boards,
        unfiled: projection.unfiled,
        diagnostics: collectDiagnostics(
          decoded.diagnostics,
          projection.diagnostics,
          readiness.diagnostics,
          this.budgets,
        ),
        ...(readyIds ? { readyIds } : {}),
        ...(readyExplanations ? { readyExplanations } : {}),
        ...(readyError ? { readyError } : {}),
      };
      entry.generation = view.generation;
      entry.snapshot = view;
      entry.fallback = undefined;
      entry.capturedAtMs = this.now();
      entry.failures = 0;
      entry.dirty = false;
      for (const listener of this.listeners) {
        try {
          listener(view);
        } catch {
          // Observers are advisory; a failure here must not discard the snapshot.
        }
      }
      return view;
    } catch (error) {
      entry.failures += 1;
      const failure = describe(
        failureCode(error),
        error instanceof WorkspaceError ? error.shape : undefined,
      );
      if (entry.snapshot) {
        const stale: SnapshotView = {
          ...entry.snapshot,
          refreshedAt,
          health: "stale",
          source: entry.snapshot.source,
          ageMs: this.ageOf(entry.snapshot),
          lastError: failure,
        };
        entry.snapshot = stale;
        return stale;
      }
      // A hard invalidation drops the published view so the next read is live,
      // but the last good projection is kept: a failed first read must not
      // replace a known board with an empty error page.
      const fallback = entry.fallback;
      if (fallback) {
        const retained: SnapshotView = {
          ...fallback,
          refreshedAt,
          health: "stale",
          source: fallback.source,
          ageMs: this.ageOf(fallback),
          lastError: failure,
        };
        entry.snapshot = retained;
        return retained;
      }
      return {
        workspaceId,
        generation: entry.generation,
        capturedAt: refreshedAt,
        refreshedAt,
        health: "error",
        source: "live",
        ageMs: 0,
        boards: [],
        unfiled: [],
        diagnostics: [],
        lastError: failure,
      };
    }
  }

  /**
   * The ready set for one refresh. Computed mode derives it from the decoded
   * rows with no extra process; a dropped row or dependency edge makes the set
   * unavailable instead of partially guessed. The `bd` fallback keeps the old
   * read and its explicit failure for the rollout window.
   */
  private async readinessFor(
    workspaceId: string,
    decoded: DecodedIssues<FactoryIssueDto>,
  ): Promise<{
    readyIds?: readonly string[];
    readyExplanations?: readonly ViewerReadinessExplanation[];
    readyError?: SnapshotError;
    diagnostics: readonly ReadyDiagnostic[];
  }> {
    if (this.readiness === "bd") {
      // The legacy readiness subprocess belongs to the same published
      // projection and must not outlive a bypassed list through the repository
      // cache either.
      const readReady = this.reader.readFresh ?? this.reader.read;
      const readyResult = await readReady.call(this.reader, workspaceId, { command: "ready" });
      if (!readyResult.ok) {
        return { readyError: describe(readyResult.error.code), diagnostics: [] };
      }
      return {
        readyIds: decodeListPayload(readyResult.value).issues.map((issue) => issue.id),
        diagnostics: [],
      };
    }
    const incomplete = decoded.diagnostics.find(
      (diagnostic) =>
        diagnostic.code === "invalid_row" || diagnostic.code === "invalid_dependency",
    );
    if (incomplete) {
      return { readyError: describe("readiness_incomplete"), diagnostics: [] };
    }
    const computation = computeReadyWork(decoded.issues, { now: this.now() });
    const issuesById = new Map(decoded.issues.map((issue) => [issue.id, issue]));
    const readyExplanations = [...computation.explanations.values()].flatMap((explanation) => {
      if (explanation.ready || !explanation.code) return [];
      if (issuesById.get(explanation.issueId)?.status !== "open") return [];
      return [{
        issueId: explanation.issueId,
        code: explanation.code,
        detail: explanation.detail,
        ...(explanation.blockers?.length ? {
          blockers: explanation.blockers.map((id) => ({
            id,
            title: issuesById.get(id)?.title ?? id,
          })),
        } : {}),
      } satisfies ViewerReadinessExplanation];
    });
    return {
      readyIds: computation.readyIds,
      readyExplanations,
      diagnostics: computation.diagnostics,
    };
  }

  private materialize(entry: Entry): SnapshotView {
    const snapshot = entry.snapshot!;
    const ageMs = this.ageOf(snapshot);
    if (snapshot.health !== "ok" || entry.capturedAtMs === undefined) return { ...snapshot, ageMs };
    if (ageMs <= this.budgets.staleAfterMs) return { ...snapshot, ageMs };
    return { ...snapshot, health: "stale", ageMs };
  }

  private ageOf(snapshot: SnapshotView): number {
    const capturedAt = Date.parse(snapshot.capturedAt);
    return Number.isFinite(capturedAt) ? Math.max(0, this.now() - capturedAt) : 0;
  }

  private schedule(workspaceId: string, entry: Entry): void {
    if (this.stopped || entry.timer) return;
    this.pruneLeases(entry);
    if (!this.hasLease(entry)) return;

    const delay =
      entry.failures === 0
        ? this.budgets.pollIntervalMs
        : Math.min(
            this.budgets.pollIntervalMs * 2 ** entry.failures,
            this.budgets.backoffMaxMs,
          );

    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      if (this.stopped) return;
      this.pruneLeases(entry);
      if (!this.hasLease(entry)) return;
      void this.refreshEntry(workspaceId, entry).catch(() => undefined);
    }, delay);
    entry.timer.unref?.();
  }

  private hasLease(entry: Entry): boolean {
    return [...entry.leases.values()].some((expiresAt) => expiresAt > this.now());
  }

  private pruneLeases(entry: Entry): void {
    const now = this.now();
    for (const [subscriberId, expiresAt] of entry.leases) {
      if (expiresAt <= now) entry.leases.delete(subscriberId);
    }
  }
}

class SnapshotLoadError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = "SnapshotLoadError";
  }
}

function failureCode(error: unknown): string {
  if (error instanceof SnapshotLoadError) {
    return error.code in MESSAGES ? error.code : "invalid_store_payload";
  }
  if (error instanceof WorkspaceError) {
    // Reader failures retain the actionable code. Validation failures remain
    // distinguishable from transient inability to read the store below.
    if (error.code in MESSAGES) return error.code;
    return "invalid_store_payload";
  }
  if (error instanceof SnapshotServiceClosedError) return "closed";
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = String((error as { code: unknown }).code);
    if (code in MESSAGES) return code;
  }
  return "invalid_store_payload";
}

function collectDiagnostics(
  decodeDiagnostics: readonly DecodeDiagnostic[],
  projectionDiagnostics: readonly ProjectionDiagnostic[],
  readyDiagnostics: readonly ReadyDiagnostic[],
  budgets: SnapshotServiceBudgets,
): string[] {
  const lines = [
    ...decodeDiagnostics.map(
      (entry) => `${entry.code}${entry.issueId ? ` (${entry.issueId})` : ""}: ${entry.detail}`,
    ),
    ...projectionDiagnostics.map(
      (entry) => `${entry.code}${entry.issueId ? ` (${entry.issueId})` : ""}: ${entry.detail}`,
    ),
    ...readyDiagnostics.map(
      (entry) => `ready:${entry.code}${entry.issueId ? ` (${entry.issueId})` : ""}: ${entry.detail}`,
    ),
  ];
  return lines.slice(0, budgets.diagnosticsLimit);
}
