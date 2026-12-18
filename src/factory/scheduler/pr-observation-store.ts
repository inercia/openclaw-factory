import type { PullRequestObservation } from "../delivery/pull-request-observation.ts";
import {
  observeRepositoryAutoMergePrerequisites,
  REPOSITORY_AUTO_MERGE_CACHE_MS,
  type RepositoryAutoMergePrerequisites,
} from "../delivery/repository-auto-merge.ts";
import type { DeliveryCommandRunner } from "../delivery/delivery-integration-host.ts";
import type {
  NativeAutoArchiveState,
  NativeAutoFixState,
  NativeAutoMergeState,
} from "../delivery/delivery-reconciler.ts";

export const PR_OBSERVATION_STORE_NAMESPACE = "factory-pr-observations";

const SUCCESS_POLL_INTERVAL_MINUTES = 5;
const MAX_FAILURE_BACKOFF_MINUTES = 60;

export interface PrObservationKeyedStore {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
}

export interface PrObservationEntry {
  readonly pullRequestUrl: string;
  readonly observation: PullRequestObservation | null;
  readonly revision: string | null;
  readonly handledReviewIds: readonly string[];
  readonly handledThreadIds: readonly string[];
  readonly lastObservedAt?: string;
  readonly lastFailureKind?: "unavailable" | "rate_limited" | "not_found";
  readonly nextPollAt: string;
  readonly failures: number;
  readonly nativeAutoFix?: NativeAutoFixState;
  readonly nativeAutoMerge?: NativeAutoMergeState;
  readonly nativeAutoArchive?: NativeAutoArchiveState;
  readonly repositoryAutoMerge?: RepositoryAutoMergePrerequisites;
}

export interface PrObservationIdentity {
  readonly workspaceId: string;
  readonly ticketId: string;
}

export interface ReadPrObservationInput extends PrObservationIdentity {
  readonly pullRequestUrl?: string;
  readonly now?: Date | string | number;
}

export interface RecordPrObservationSuccessInput extends PrObservationIdentity {
  readonly pullRequestUrl: string;
  readonly observation: PullRequestObservation;
  readonly revision: string;
  readonly now?: Date | string | number;
  readonly pollIntervalMinutes?: number;
}

export interface RecordPrObservationFailureInput extends PrObservationIdentity {
  readonly pullRequestUrl: string;
  readonly kind?: "unavailable" | "rate_limited" | "not_found";
  readonly retryAfterSeconds?: number;
  readonly now?: Date | string | number;
}

export interface MarkPrObservationHandledInput extends PrObservationIdentity {
  readonly reviewIds?: readonly string[];
  readonly threadIds?: readonly string[];
}

export interface MarkPrObservationDueInput extends PrObservationIdentity {
  readonly pullRequestUrl: string;
  readonly now?: Date | string | number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function readIds(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0))];
}

function readEntry(value: unknown): PrObservationEntry | undefined {
  if (!isRecord(value) || typeof value.pullRequestUrl !== "string" || !value.pullRequestUrl) return undefined;
  if (!isTime(value.nextPollAt) || !Number.isInteger(value.failures) || Number(value.failures) < 0) return undefined;
  const observation = isRecord(value.observation) ? value.observation as unknown as PullRequestObservation : null;
  const revision = typeof value.revision === "string" && value.revision ? value.revision : null;
  const repositoryAutoMerge = readRepositoryAutoMerge(value.repositoryAutoMerge);
  return {
    pullRequestUrl: value.pullRequestUrl,
    observation,
    revision,
    handledReviewIds: readIds(value.handledReviewIds),
    handledThreadIds: readIds(value.handledThreadIds),
    ...(isTime(value.lastObservedAt) ? { lastObservedAt: value.lastObservedAt } : {}),
    ...(value.lastFailureKind === "unavailable" || value.lastFailureKind === "rate_limited" ||
      value.lastFailureKind === "not_found" ? { lastFailureKind: value.lastFailureKind } : {}),
    nextPollAt: value.nextPollAt,
    failures: Number(value.failures),
    ...(value.nativeAutoFix === "absent" || value.nativeAutoFix === "enabled" ||
      value.nativeAutoFix === "disabled" || value.nativeAutoFix === "unknown"
      ? { nativeAutoFix: value.nativeAutoFix }
      : {}),
    ...(value.nativeAutoMerge === "absent" || value.nativeAutoMerge === "enabled" ||
      value.nativeAutoMerge === "disabled" || value.nativeAutoMerge === "unknown"
      ? { nativeAutoMerge: value.nativeAutoMerge }
      : {}),
    ...(value.nativeAutoArchive === "absent" || value.nativeAutoArchive === "enabled" ||
      value.nativeAutoArchive === "disabled" || value.nativeAutoArchive === "unknown"
      ? { nativeAutoArchive: value.nativeAutoArchive }
      : {}),
    ...(repositoryAutoMerge ? { repositoryAutoMerge } : {}),
  };
}

function readRepositoryAutoMerge(value: unknown): RepositoryAutoMergePrerequisites | undefined {
  if (!isRecord(value) || typeof value.repository !== "string" || !value.repository ||
      typeof value.targetBranch !== "string" || !value.targetBranch ||
      typeof value.allowAutoMerge !== "boolean" || typeof value.targetBranchProtected !== "boolean" ||
      !isTime(value.checkedAt)) return undefined;
  return {
    repository: value.repository,
    targetBranch: value.targetBranch,
    allowAutoMerge: value.allowAutoMerge,
    targetBranchProtected: value.targetBranchProtected,
    checkedAt: value.checkedAt,
  };
}

function timeMs(now: Date | string | number | undefined): number {
  const date = now === undefined ? new Date() : now instanceof Date ? now : new Date(now);
  const value = date.getTime();
  if (!Number.isFinite(value)) throw new TypeError("A valid time is required");
  return value;
}

function addMinutes(nowMs: number, minutes: number): string {
  return new Date(nowMs + minutes * 60_000).toISOString();
}

function entryKey(workspaceId: string, ticketId: string): string {
  if (!workspaceId || !ticketId) throw new TypeError("Workspace and ticket ids are required");
  return `${workspaceId}:${ticketId}`;
}

function clearFailureKind(entry: PrObservationEntry): PrObservationEntry {
  const copy = { ...entry };
  delete (copy as { lastFailureKind?: PrObservationEntry["lastFailureKind"] }).lastFailureKind;
  return copy;
}

function resetEntry(pullRequestUrl: string, nowMs: number): PrObservationEntry {
  if (!pullRequestUrl) throw new TypeError("A pull request URL is required");
  return {
    pullRequestUrl,
    observation: null,
    revision: null,
    handledReviewIds: [],
    handledThreadIds: [],
    nextPollAt: new Date(nowMs).toISOString(),
    failures: 0,
  };
}

function mergeIds(existing: readonly string[], additions: readonly string[] | undefined): readonly string[] {
  return [...new Set([...existing, ...(additions ?? []).filter((id) => id.length > 0)])];
}

function failureDelayMinutes(failures: number, retryAfterSeconds: number | undefined): number {
  const exponentialMinutes = Math.min(MAX_FAILURE_BACKOFF_MINUTES, 2 ** Math.max(0, failures - 1));
  const retryAfterMinutes = retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds)
    ? Math.max(0, retryAfterSeconds) / 60
    : 0;
  return Math.max(exponentialMinutes, retryAfterMinutes);
}

/** Durable, per-ticket PR observations and correction-round state. */
export class PrObservationStore {
  private readonly writes = new Map<string, Promise<void>>();

  constructor(private readonly store: PrObservationKeyedStore) {}

  async read(input: ReadPrObservationInput): Promise<PrObservationEntry | undefined> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const persisted = readEntry(await this.store.lookup(key));
    const requestedUrl = input.pullRequestUrl;
    if (persisted && requestedUrl && persisted.pullRequestUrl !== requestedUrl) {
      let current: PrObservationEntry | undefined;
      await this.serialized(key, async () => {
        const latest = readEntry(await this.store.lookup(key));
        if (latest?.pullRequestUrl === requestedUrl) {
          current = latest;
          return;
        }
        current = resetEntry(requestedUrl, timeMs(input.now));
        await this.store.register(key, current);
      });
      return current;
    }
    return persisted;
  }

  async recordSuccess(input: RecordPrObservationSuccessInput): Promise<PrObservationEntry> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let recorded: PrObservationEntry;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const current = existing?.pullRequestUrl === input.pullRequestUrl
        ? existing
        : resetEntry(input.pullRequestUrl, nowMs);
      recorded = {
        ...clearFailureKind(current),
        observation: input.observation,
        revision: input.revision,
        lastObservedAt: new Date(nowMs).toISOString(),
        nextPollAt: addMinutes(nowMs, input.pollIntervalMinutes ?? SUCCESS_POLL_INTERVAL_MINUTES),
        failures: 0,
      };
      await this.store.register(key, recorded);
    });
    return recorded!;
  }

  async recordFailure(input: RecordPrObservationFailureInput): Promise<PrObservationEntry> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let recorded: PrObservationEntry;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const current = existing?.pullRequestUrl === input.pullRequestUrl
        ? existing
        : resetEntry(input.pullRequestUrl, nowMs);
      const failures = current.failures + 1;
      recorded = {
        ...current,
        lastObservedAt: new Date(nowMs).toISOString(),
        lastFailureKind: input.kind ?? "unavailable",
        nextPollAt: addMinutes(nowMs, failureDelayMinutes(failures, input.retryAfterSeconds)),
        failures,
      };
      await this.store.register(key, recorded);
    });
    return recorded!;
  }

  async recordNativeAutoFix(input: ReadPrObservationInput & {
    readonly nativeAutoFix: NativeAutoFixState;
    readonly baselineCurrentFeedback?: boolean;
  }): Promise<PrObservationEntry> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let recorded: PrObservationEntry;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const pullRequestUrl = input.pullRequestUrl ?? existing?.pullRequestUrl;
      if (!pullRequestUrl) throw new TypeError("A pull request URL is required");
      const current: PrObservationEntry = existing?.pullRequestUrl === pullRequestUrl
        ? existing
        : resetEntry(pullRequestUrl, nowMs);
      recorded = {
        ...current,
        nativeAutoFix: input.nativeAutoFix,
        ...(input.baselineCurrentFeedback && current.observation
          ? {
              handledReviewIds: mergeIds(
                current.handledReviewIds,
                current.observation.reviews.map((review) => review.id),
              ),
              handledThreadIds: mergeIds(
                current.handledThreadIds,
                current.observation.threads.map((thread) => thread.id),
              ),
            }
          : {}),
      };
      await this.store.register(key, recorded);
    });
    return recorded!;
  }

  async recordNativeAutoMerge(input: ReadPrObservationInput & {
    readonly nativeAutoMerge: NativeAutoMergeState;
  }): Promise<PrObservationEntry> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let recorded: PrObservationEntry;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const pullRequestUrl = input.pullRequestUrl ?? existing?.pullRequestUrl;
      if (!pullRequestUrl) throw new TypeError("A pull request URL is required");
      const current: PrObservationEntry = existing?.pullRequestUrl === pullRequestUrl
        ? existing
        : resetEntry(pullRequestUrl, nowMs);
      recorded = { ...current, nativeAutoMerge: input.nativeAutoMerge };
      await this.store.register(key, recorded);
    });
    return recorded!;
  }

  async recordNativeAutoArchive(input: ReadPrObservationInput & {
    readonly nativeAutoArchive: NativeAutoArchiveState;
  }): Promise<PrObservationEntry> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let recorded: PrObservationEntry;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const pullRequestUrl = input.pullRequestUrl ?? existing?.pullRequestUrl;
      if (!pullRequestUrl) throw new TypeError("A pull request URL is required");
      const current: PrObservationEntry = existing?.pullRequestUrl === pullRequestUrl
        ? existing
        : resetEntry(pullRequestUrl, nowMs);
      recorded = { ...current, nativeAutoArchive: input.nativeAutoArchive };
      await this.store.register(key, recorded);
    });
    return recorded!;
  }

  /** Reuse the retained per-ticket entry for one-hour repository prerequisites. */
  async readRepositoryAutoMerge(input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly pullRequestUrl: string;
    readonly repositoryRoot: string;
    readonly targetBranch: string;
    readonly run: DeliveryCommandRunner;
    readonly now?: Date | string | number;
  }): Promise<RepositoryAutoMergePrerequisites> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let result: RepositoryAutoMergePrerequisites | undefined;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const current = existing?.pullRequestUrl === input.pullRequestUrl
        ? existing
        : resetEntry(input.pullRequestUrl, nowMs);
      const cached = current.repositoryAutoMerge;
      const age = cached ? nowMs - Date.parse(cached.checkedAt) : Number.POSITIVE_INFINITY;
      if (cached && cached.targetBranch === input.targetBranch && age >= 0 &&
          age < REPOSITORY_AUTO_MERGE_CACHE_MS) {
        result = cached;
        return;
      }
      result = await observeRepositoryAutoMergePrerequisites({
        run: input.run,
        repositoryRoot: input.repositoryRoot,
        pullRequestUrl: input.pullRequestUrl,
        targetBranch: input.targetBranch,
        now: input.now,
      });
      await this.store.register(key, { ...current, repositoryAutoMerge: result });
    });
    return result!;
  }

  async markHandled(input: MarkPrObservationHandledInput): Promise<PrObservationEntry | undefined> {
    const key = entryKey(input.workspaceId, input.ticketId);
    let recorded: PrObservationEntry | undefined;
    await this.serialized(key, async () => {
      const current = readEntry(await this.store.lookup(key));
      if (!current) return;
      recorded = {
        ...current,
        handledReviewIds: mergeIds(current.handledReviewIds, input.reviewIds),
        handledThreadIds: mergeIds(current.handledThreadIds, input.threadIds),
      };
      await this.store.register(key, recorded);
    });
    return recorded;
  }

  /** Make an exact retained PR observation eligible for the next scheduler pass. */
  async markDue(input: MarkPrObservationDueInput): Promise<PrObservationEntry> {
    const key = entryKey(input.workspaceId, input.ticketId);
    const nowMs = timeMs(input.now);
    let recorded: PrObservationEntry;
    await this.serialized(key, async () => {
      const existing = readEntry(await this.store.lookup(key));
      const current = existing?.pullRequestUrl === input.pullRequestUrl
        ? existing
        : resetEntry(input.pullRequestUrl, nowMs);
      recorded = {
        ...current,
        nextPollAt: new Date(nowMs).toISOString(),
      };
      await this.store.register(key, recorded);
    });
    return recorded!;
  }

  private async serialized(key: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.writes.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.writes.set(key, current);
    try {
      await current;
    } finally {
      if (this.writes.get(key) === current) this.writes.delete(key);
    }
  }
}

export function createPrObservationStore(store: PrObservationKeyedStore): PrObservationStore {
  return new PrObservationStore(store);
}
