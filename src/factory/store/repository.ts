import { cleanupDeliveryRecovery, createDeliveryRecovery } from "../delivery/delivery-recovery.ts";
/**
 * The single seam between the plugin and a configured Factory store.
 *
 * Reads and writes both pass through here so cache and optimistic write layers
 * can be added without teaching the gateway, the snapshot service or the browser
 * about them. The runner stays the only place that spawns `bd` and keeps its
 * per-store FIFO and budgets; the repository composes it and never bypasses it.
 *
 * The cache is split by part so the drawer can load a ticket's description without
 * paying for comments or a breakdown it has not opened (ob-nbd.3). Every part is
 * versioned by the ticket's `updated_at`, invalidated by a write through this
 * repository or by a snapshot that reports a newer version, and bounded per
 * workspace. Entries from one workspace never serve another.
 */

import type {
  FactoryReadRequest,
  FactoryReadResult,
  FactoryWriteResult,
} from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";
import type { FactoryStoreClient } from "./store-client.ts";
import type { StoreChange, StoreChangeSignal } from "./store-signal.ts";
import type { FactoryStoreReader } from "./workspaces.ts";
import type {
  DeliveryEvidenceHost,
  DeliveryEvidenceInspection,
} from "../delivery/delivery-evidence-writer.ts";
import {
  inspectWorktree,
  preflightManagedWorktree,
  resolveWorktreeSourceRoot,
  validateRepositoryPath,
  type ManagedWorktreePreflight,
  type ManagedWorktreePreflightInput,
  type WorktreeInput,
  type WorktreeInspection,
} from "../scheduler/worktree.ts";

/** Allowlisted write surface; the store client satisfies it. */
export interface FactoryRepositoryWriter {
  write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult>;
}

/** The show read: description, acceptance and relations. */
export interface FactoryBodyResult {
  readonly show: FactoryReadResult<unknown>;
}

/** One published snapshot, reduced to what invalidation needs. */
export interface FactorySnapshotObservation {
  readonly workspaceId: string;
  readonly projectId?: string;
  /** Ticket id to `updated_at`, collected from every board and unfiled rows. */
  readonly versions: ReadonlyMap<string, string>;
}

export interface FactoryBodyCacheStat {
  readonly workspaceId: string;
  readonly entries: number;
  readonly hits: number;
  readonly misses: number;
  readonly stale: number;
  readonly coalesced: number;
  readonly evictions: number;
  readonly invalidations: number;
}

export interface FactoryRepository extends FactoryStoreReader, FactoryRepositoryWriter {
  /** Live store read for write preconditions, without viewer cache fallback. */
  readFresh: FactoryStoreReader["read"];
  createDeliveryRecovery: typeof createDeliveryRecovery;
  cleanupDeliveryRecovery: typeof cleanupDeliveryRecovery;
  /** The ticket body: show only, no comments and no breakdown. */
  body(workspaceId: string, issueId: string): Promise<FactoryBodyResult>;
  /** Comments, loaded when the activity or progress surface asks for them. */
  comments(workspaceId: string, issueId: string): Promise<FactoryReadResult<unknown>>;
  /** Epic breakdown, loaded only when the ticket is an epic. */
  children(workspaceId: string, issueId: string): Promise<FactoryReadResult<unknown>>;
  /** Derived delivery read cached with the same ticket/store invalidation seam. */
  delivery<T>(
    workspaceId: string,
    issueId: string,
    part: string,
    load: () => Promise<T>,
    externalKey: (value: T) => string,
    options?: DeliveryCacheOptions<T>,
  ): Promise<T>;
  /**
   * Read the last known derived value without starting a load. Expiry does not
   * hide it: callers serve it while a background revalidation runs.
   */
  peekDelivery<T>(workspaceId: string, issueId: string, part: string): T | undefined;
  /** Age and failure metadata for a cached derived value. */
  peekDeliveryState(
    workspaceId: string,
    issueId: string,
    part: string,
  ): DeliveryCacheState | undefined;
  /** Named Git/filesystem operations; callers never receive an exec handle. */
  inspectWorktree(input: WorktreeInput): Promise<WorktreeInspection>;
  resolveWorktreeSourceRoot(root: string): Promise<string>;
  validateRepositoryPath(path: string): Promise<string>;
  preflightManagedWorktree(input: ManagedWorktreePreflightInput): Promise<ManagedWorktreePreflight>;
  inspectDelivery(input: Parameters<DeliveryEvidenceHost["inspect"]>[0]): Promise<DeliveryEvidenceInspection>;
  resolveDeliveryCommit(input: {
    readonly repositoryRoot: string;
    readonly revision: string;
  }): Promise<string>;
  /** Cache invalidation hook; the uncached repository ignores it. */
  observeSnapshot(observation: FactorySnapshotObservation): void;
  /** Follows a change source for the given workspaces; returns its detach. */
  observeChanges(signal: StoreChangeSignal, workspaceIds: readonly string[]): () => void;
  /** Bounded cache counters for diagnostics; empty when nothing is cached. */
  cacheStats(): readonly FactoryBodyCacheStat[];
}

export interface FactoryRepositoryParts {
  /**
   * The store transport. Reads and writes both pass through it, so a CLI today
   * and an HTTP client later keep this repository unchanged.
   */
  readonly client: FactoryStoreClient;
  readonly deliveryEvidenceHost?: DeliveryEvidenceHost;
}

/**
 * Composes the read and write surfaces into one dependency. Uncached: the
 * snapshot service already caches lists, and this layer keeps the exact current
 * read order so callers can opt into caching explicitly.
 */
export function createFactoryRepository(parts: FactoryRepositoryParts): FactoryRepository {
  const read = <T = unknown>(
    workspaceId: string,
    request: FactoryReadRequest,
  ): Promise<FactoryReadResult<T>> => parts.client.read<T>(workspaceId, request);
  const inFlightDeliveries = new Map<string, Promise<unknown>>();

  return {
    read,
    readFresh: read,
    createDeliveryRecovery,
    cleanupDeliveryRecovery,
    body: async (workspaceId, issueId) => ({
      show: await read(workspaceId, { command: "show", id: issueId }),
    }),
    comments: (workspaceId, issueId) =>
      read(workspaceId, { command: "comments", id: issueId }),
    children: (workspaceId, issueId) =>
      read(workspaceId, { command: "children", id: issueId }),
    delivery: async (workspaceId, issueId, part, load) => {
      const key = `${workspaceId}\u0000${issueId}\u0000${part}`;
      const pending = inFlightDeliveries.get(key) as Promise<Awaited<ReturnType<typeof load>>> | undefined;
      if (pending) return pending;
      const request = load().finally(() => {
        if (inFlightDeliveries.get(key) === request) inFlightDeliveries.delete(key);
      });
      inFlightDeliveries.set(key, request);
      return request;
    },
    peekDelivery: () => undefined,
    peekDeliveryState: () => undefined,
    inspectWorktree,
    resolveWorktreeSourceRoot,
    validateRepositoryPath,
    preflightManagedWorktree,
    inspectDelivery: async (input) => {
      if (!parts.deliveryEvidenceHost) throw new Error("Delivery evidence inspection is unavailable");
      return parts.deliveryEvidenceHost.inspect(input);
    },
    resolveDeliveryCommit: async (input) => {
      const resolve = parts.deliveryEvidenceHost?.resolveCommit;
      if (!resolve) throw new Error("Delivery revision resolution is unavailable");
      return resolve.call(parts.deliveryEvidenceHost, input);
    },
    write: (workspaceId, request) => parts.client.write(workspaceId, request),
    observeSnapshot: () => undefined,
    observeChanges: () => () => undefined,
    cacheStats: () => [],
  };
}

export interface FactoryBodyCacheOptions {
  /** Entries kept per workspace; the least recently used is evicted. */
  readonly maxEntriesPerWorkspace?: number;
  /** Age after which a part is served while a background refresh runs. */
  readonly ttlMs?: number;
  /** Slow refresh for derived delivery facts that include Git state. */
  readonly deliveryTtlMs?: number;
  readonly now?: () => number;
}

interface CachedPart<T> {
  readonly result: T;
  readonly storedAt: number;
}

/**
 * How a derived value is allowed to outlive its TTL.
 *
 * `usable` separates a real read from a failed one, so a failed revalidation
 * can keep the previous value instead of replacing it. `failure` supplies the
 * message recorded beside that value.
 */
export interface DeliveryCacheOptions<T> {
  readonly usable?: (value: T) => boolean;
  readonly failure?: (value: T) => string | undefined;
}

export interface DeliveryCacheState {
  /** The cached value is past its TTL and a refresh is warranted. */
  readonly stale: boolean;
  /** Why the latest revalidation failed while an older value stayed cached. */
  readonly lastError?: string;
}

interface CachedDeliveryPart<T> extends CachedPart<T> {
  /** Identity of the cached value; an unchanged key keeps the entry in place. */
  readonly externalKey: string;
  /** A failed value with no usable predecessor is retried rather than served. */
  failed?: boolean;
  lastError?: string;
}

interface CachedBody {
  version?: string;
  show?: CachedPart<FactoryBodyResult>;
  comments?: CachedPart<FactoryReadResult<unknown>>;
  children?: CachedPart<FactoryReadResult<unknown>>;
  delivery?: Map<string, CachedDeliveryPart<unknown>>;
}

interface WorkspaceCache {
  /** Insertion order doubles as LRU order. */
  readonly bodies: Map<string, CachedBody>;
  /** Cached raw command results, keyed by the canonical request. */
  readonly reads: Map<string, CachedPart<FactoryReadResult<unknown>>>;
  epoch: number;
  hits: number;
  misses: number;
  stale: number;
  coalesced: number;
  evictions: number;
  invalidations: number;
}

const DEFAULT_MAX_ENTRIES = 128;
const DEFAULT_TTL_MS = 30_000;

/** Store-level body key and part: the delivery policy lives here, not per ticket. */
const STORE_BODY_ID = "__store__";
const STORE_DELIVERY_PART = "config.delivery-policy";

/**
 * Wraps a repository with a versioned, single-flight part cache. Lists keep
 * using the snapshot service; only show, comments and children are cached here.
 *
 * A store client is also accepted and composed through the uncached repository,
 * so callers with only a transport can opt into caching in one step.
 */
export function createCachedFactoryRepository(
  source: FactoryRepository | FactoryStoreClient,
  options: FactoryBodyCacheOptions = {},
): FactoryRepository {
  const base = isFactoryRepository(source) ? source : createFactoryRepository({ client: source });
  const maxEntries = Math.max(1, options.maxEntriesPerWorkspace ?? DEFAULT_MAX_ENTRIES);
  const ttlMs = Math.max(0, options.ttlMs ?? DEFAULT_TTL_MS);
  const deliveryTtlMs = Math.max(0, options.deliveryTtlMs ?? 60_000);
  const now = options.now ?? (() => Date.now());
  const workspaces = new Map<string, WorkspaceCache>();
  /** Last project identity seen per workspace, so a store swap invalidates. */
  const projects = new Map<string, string>();
  const loads = new Map<string, Promise<unknown>>();

  const cacheFor = (workspaceId: string): WorkspaceCache => {
    const existing = workspaces.get(workspaceId);
    if (existing) return existing;
    const created: WorkspaceCache = {
      bodies: new Map(),
      reads: new Map(),
      epoch: 0,
      hits: 0,
      misses: 0,
      stale: 0,
      coalesced: 0,
      evictions: 0,
      invalidations: 0,
    };
    workspaces.set(workspaceId, created);
    return created;
  };

  const invalidate = (
    workspaceId: string,
    issueId?: string,
    options: { readonly deliveryConfig?: boolean } = {},
  ) => {
    const cache = cacheFor(workspaceId);
    cache.epoch += 1;
    if (issueId && cache.bodies.delete(issueId)) cache.invalidations += 1;
    else if (!issueId) {
      for (const [id, entry] of cache.bodies) {
        // The store policy has its own trigger; a ticket or board write is not
        // evidence that the delivery configuration changed.
        if (id !== STORE_BODY_ID) entry.delivery?.clear();
      }
    }
    // Only a write that touches delivery configuration makes the store policy
    // stale; presenting it as verified-fresh afterwards would be a lie.
    if (options.deliveryConfig) {
      cache.bodies.get(STORE_BODY_ID)?.delivery?.delete(STORE_DELIVERY_PART);
    }
    if (cache.reads.size > 0) {
      cache.reads.clear();
      cache.invalidations += 1;
    }
  };

  const fresh = (part: CachedPart<unknown>): boolean => now() - part.storedAt <= ttlMs;

  const touch = (cache: WorkspaceCache, issueId: string, entry: CachedBody) => {
    cache.bodies.delete(issueId);
    cache.bodies.set(issueId, entry);
  };

  const entryFor = (cache: WorkspaceCache, issueId: string): CachedBody => {
    const existing = cache.bodies.get(issueId);
    if (existing) return existing;
    const created: CachedBody = {};
    cache.bodies.set(issueId, created);
    while (cache.bodies.size > maxEntries) {
      const oldest = cache.bodies.keys().next().value;
      if (oldest === undefined || oldest === issueId) break;
      cache.bodies.delete(oldest);
      cache.evictions += 1;
    }
    return created;
  };

  /** Single-flight per workspace, ticket and part. */
  const single = <T>(
    cache: WorkspaceCache,
    key: string,
    load: () => Promise<T>,
  ): Promise<T> => {
    const pending = loads.get(key) as Promise<T> | undefined;
    if (pending) {
      cache.coalesced += 1;
      return pending;
    }
    const request = load().finally(() => {
      if (loads.get(key) === request) loads.delete(key);
    });
    loads.set(key, request);
    return request;
  };

  const loadShow = (
    workspaceId: string,
    issueId: string,
    cache: WorkspaceCache,
  ): Promise<FactoryBodyResult> =>
    single(cache, `show\u0000${workspaceId}\u0000${issueId}`, async () => {
      const epoch = cache.epoch;
      const result = await base.body(workspaceId, issueId);
      if (cache.epoch !== epoch) return result;
      if (!result.show.ok) {
        cache.bodies.delete(issueId);
        return result;
      }
      const version = showVersion(result.show);
      const entry = entryFor(cache, issueId);
      if (version && entry.version && entry.version !== version) {
        // A new ticket version invalidates the content that described the old one.
        entry.comments = undefined;
        entry.children = undefined;
      }
      if (version) entry.version = version;
      entry.show = { result, storedAt: now() };
      return result;
    });

  const loadComments = (
    workspaceId: string,
    issueId: string,
    cache: WorkspaceCache,
  ): Promise<FactoryReadResult<unknown>> =>
    single(cache, `comments\u0000${workspaceId}\u0000${issueId}`, async () => {
      const epoch = cache.epoch;
      const result = await base.comments(workspaceId, issueId);
      if (cache.epoch === epoch && result.ok && cache.bodies.has(issueId)) {
        const entry = entryFor(cache, issueId);
        entry.comments = { result, storedAt: now() };
      }
      return result;
    });

  const loadChildren = (
    workspaceId: string,
    issueId: string,
    cache: WorkspaceCache,
  ): Promise<FactoryReadResult<unknown>> =>
    single(cache, `children\u0000${workspaceId}\u0000${issueId}`, async () => {
      const epoch = cache.epoch;
      const result = await base.children(workspaceId, issueId);
      if (cache.epoch === epoch && result.ok && cache.bodies.has(issueId)) {
        const entry = entryFor(cache, issueId);
        entry.children = { result, storedAt: now() };
      }
      return result;
    });

  const loadDelivery = <T>(
    workspaceId: string,
    issueId: string,
    part: string,
    cache: WorkspaceCache,
    load: () => Promise<T>,
    externalKey: (value: T) => string,
    options: DeliveryCacheOptions<T> = {},
  ): Promise<T> =>
    single(cache, `delivery\u0000${part}\u0000${workspaceId}\u0000${issueId}`, async () => {
      const epoch = cache.epoch;
      const value = await load();
      const key = externalKey(value);
      const usable = options.usable?.(value) ?? true;
      const previous = cache.bodies
        .get(issueId)?.delivery?.get(part) as CachedDeliveryPart<T> | undefined;
      if (previous && !usable) {
        // A failed revalidation keeps the last known value and records why.
        previous.lastError = options.failure?.(value) ?? "revalidation failed";
        return value;
      }
      // The store policy is a long-lived last-known-good value: a snapshot
      // publication is not a reason to discard a completed config read. Other
      // parts still respect the epoch so a pre-write read is not cached.
      const shouldStore = cache.epoch === epoch || issueId === STORE_BODY_ID;
      if (!shouldStore) return value;
      const entry = entryFor(cache, issueId);
      entry.delivery ??= new Map();
      if (previous && previous.externalKey === key) {
        // Same revision: refresh the TTL without replacing the shared value.
        entry.delivery.set(part, { result: previous.result, storedAt: now(), externalKey: key });
        return value;
      }
      entry.delivery.set(part, {
        result: value,
        storedAt: now(),
        externalKey: key,
        ...(usable ? {} : { failed: true, lastError: options.failure?.(value) }),
      });
      return value;
    });

  const applySnapshot = (observation: FactorySnapshotObservation) => {
    const cache = workspaces.get(observation.workspaceId);
    const previous = projects.get(observation.workspaceId);
    if (cache && previous && observation.projectId && previous !== observation.projectId) {
      // A different store behind the same workspace id must not inherit entries.
      cache.bodies.clear();
      cache.reads.clear();
      cache.epoch += 1;
      cache.invalidations += 1;
    }
    if (observation.projectId) projects.set(observation.workspaceId, observation.projectId);
    if (!cache) return;
    // A publication is not an invalidation. The store receives writes
    // continuously, so clearing everything here made the delivery policy miss
    // far more often than it was read (and the header showed BUSY). Only the
    // entries whose ticket version changed are dropped below; TTLs and explicit
    // writes keep the rest honest.
    cache.epoch += 1;
    for (const [issueId, version] of observation.versions) {
      const entry = cache.bodies.get(issueId);
      if (entry?.version && entry.version !== version) {
        cache.bodies.delete(issueId);
        // An in-flight read started before this snapshot must not store it.
        cache.epoch += 1;
        cache.invalidations += 1;
      }
    }
  };

  const repository: FactoryRepository = {
    readFresh: (workspaceId, request) => base.readFresh(workspaceId, request),
    createDeliveryRecovery: (input) => base.createDeliveryRecovery(input),
    cleanupDeliveryRecovery: (input) => base.cleanupDeliveryRecovery(input),
    read: async <T = unknown>(workspaceId: string, request: FactoryReadRequest) => {
      const cache = cacheFor(workspaceId);
      const key = JSON.stringify(request);
      const cached = cache.reads.get(key) as CachedPart<FactoryReadResult<T>> | undefined;
      if (cached) {
        if (fresh(cached)) {
          cache.reads.delete(key);
          cache.reads.set(key, cached);
          cache.hits += 1;
          return cached.result;
        }
        cache.stale += 1;
        void single(
          cache,
          `read\u0000${workspaceId}\u0000${key}`,
          async () => {
            const epoch = cache.epoch;
            const result = await base.read<T>(workspaceId, request);
            if (result.ok && cache.epoch === epoch) {
              cache.reads.set(key, { result, storedAt: now() });
            }
            return result;
          },
        ).catch(() => undefined);
        return cached.result;
      }
      const flightKey = `read\u0000${workspaceId}\u0000${key}`;
      if (!loads.has(flightKey)) cache.misses += 1;
      return single(cache, flightKey, async () => {
        const epoch = cache.epoch;
        const result = await base.read<T>(workspaceId, request);
        if (result.ok && cache.epoch === epoch) {
          cache.reads.set(key, { result, storedAt: now() });
          while (cache.reads.size > maxEntries) {
            const oldest = cache.reads.keys().next().value;
            if (oldest === undefined) break;
            cache.reads.delete(oldest);
            cache.evictions += 1;
          }
        }
        return result;
      });
    },
    body: async (workspaceId, issueId) => {
      const cache = cacheFor(workspaceId);
      const entry = cache.bodies.get(issueId);
      if (entry?.show) {
        touch(cache, issueId, entry);
        if (fresh(entry.show)) {
          cache.hits += 1;
          return entry.show.result;
        }
        cache.stale += 1;
        void loadShow(workspaceId, issueId, cache).catch(() => undefined);
        return entry.show.result;
      }
      cache.misses += 1;
      return loadShow(workspaceId, issueId, cache);
    },
    comments: async (workspaceId, issueId) => {
      const cache = cacheFor(workspaceId);
      const entry = cache.bodies.get(issueId);
      if (entry?.comments) {
        touch(cache, issueId, entry);
        if (fresh(entry.comments)) {
          cache.hits += 1;
          return entry.comments.result;
        }
        cache.stale += 1;
        void loadComments(workspaceId, issueId, cache).catch(() => undefined);
        return entry.comments.result;
      }
      cache.misses += 1;
      return loadComments(workspaceId, issueId, cache);
    },
    children: async (workspaceId, issueId) => {
      const cache = cacheFor(workspaceId);
      const entry = cache.bodies.get(issueId);
      if (entry?.children) {
        touch(cache, issueId, entry);
        if (fresh(entry.children)) {
          cache.hits += 1;
          return entry.children.result;
        }
        cache.stale += 1;
        void loadChildren(workspaceId, issueId, cache).catch(() => undefined);
        return entry.children.result;
      }
      cache.misses += 1;
      return loadChildren(workspaceId, issueId, cache);
    },
    delivery: async <T>(
      workspaceId: string,
      issueId: string,
      part: string,
      load: () => Promise<T>,
      externalKey: (value: T) => string,
      options: DeliveryCacheOptions<T> = {},
    ) => {
      const cache = cacheFor(workspaceId);
      const entry = cache.bodies.get(issueId);
      const cached = entry?.delivery?.get(part) as CachedDeliveryPart<T> | undefined;
      if (cached && !cached.failed && now() - cached.storedAt < deliveryTtlMs) {
        touch(cache, issueId, entry!);
        cache.hits += 1;
        return cached.result;
      }
      cache.misses += 1;
      return loadDelivery(workspaceId, issueId, part, cache, load, externalKey, options);
    },
    peekDelivery: <T>(workspaceId: string, issueId: string, part: string): T | undefined => {
      const entry = workspaces.get(workspaceId)?.bodies.get(issueId);
      // Expiry never hides the last known value; the caller revalidates behind it.
      const cached = entry?.delivery?.get(part) as CachedDeliveryPart<T> | undefined;
      return cached?.result;
    },
    peekDeliveryState: (workspaceId, issueId, part) => {
      const entry = workspaces.get(workspaceId)?.bodies.get(issueId);
      const cached = entry?.delivery?.get(part) as CachedDeliveryPart<unknown> | undefined;
      if (!cached) return undefined;
      return {
        stale: cached.failed === true || now() - cached.storedAt >= deliveryTtlMs,
        ...(cached.lastError ? { lastError: cached.lastError } : {}),
      };
    },
    inspectWorktree: (input) => base.inspectWorktree(input),
    resolveWorktreeSourceRoot: (root) => base.resolveWorktreeSourceRoot(root),
    validateRepositoryPath: (path) => base.validateRepositoryPath(path),
    preflightManagedWorktree: (input) => base.preflightManagedWorktree(input),
    inspectDelivery: (input) => base.inspectDelivery(input),
    resolveDeliveryCommit: (input) => base.resolveDeliveryCommit(input),
    write: async (workspaceId, request) => {
      const issueId = "id" in request ? request.id : undefined;
      const deliveryConfig = touchesDeliveryConfig(request);
      invalidate(workspaceId, issueId, { deliveryConfig });
      const result = await base.write(workspaceId, request);
      // A failed or timed-out write is an unknown outcome: never keep the old entry.
      invalidate(workspaceId, issueId, { deliveryConfig });
      return result;
    },
    observeSnapshot: applySnapshot,
    observeChanges: (signal: StoreChangeSignal, workspaceIds: readonly string[]) => {
      const detach = workspaceIds.map((workspaceId) =>
        signal.subscribe(workspaceId, (change: StoreChange) => applySnapshot(change)),
      );
      return () => {
        for (const stop of detach) stop();
      };
    },
    cacheStats: () =>
      [...workspaces.entries()].map(([workspaceId, cache]) => ({
        workspaceId,
        entries: cache.bodies.size + cache.reads.size,
        hits: cache.hits,
        misses: cache.misses,
        stale: cache.stale,
        coalesced: cache.coalesced,
        evictions: cache.evictions,
        invalidations: cache.invalidations,
      })),
  };
  return repository;
}

/** A composed repository exposes the body seam; a bare client does not. */
function isFactoryRepository(
  value: FactoryRepository | FactoryStoreClient,
): value is FactoryRepository {
  return typeof (value as FactoryRepository).body === "function";
}

/** `bd show` answers an array of rows; version the cache by their `updated_at`. */
function showVersion(show: FactoryReadResult<unknown>): string | undefined {
  if (!show.ok || !Array.isArray(show.value)) return undefined;
  const row = show.value[0];
  if (typeof row !== "object" || row === null) return undefined;
  const updatedAt = (row as Record<string, unknown>).updated_at;
  if (typeof updatedAt !== "string" || !updatedAt) return undefined;
  // Must match the change signal's version key: a bd comment bumps only
  // comment_count, so the cached comments invalidate with it.
  const count = (row as Record<string, unknown>).comment_count;
  return `${updatedAt}|${typeof count === "number" ? count : 0}`;
}

/**
 * Only these writes can change the store delivery policy. A ticket or board
 * write must not clear it, or the header pays a `bd config` read per action.
 */
function touchesDeliveryConfig(request: FactoryWriteRequest): boolean {
  if (request.kind === "delivery_setup") return true;
  if (request.kind !== "config") return false;
  return request.key.startsWith("custom.delivery.");
}
