/**
 * Scheduler executor: the half that can create sessions (ob-3i5.26.3).
 *
 * The coordinator decides; this module launches, because a session can only be
 * created from the Control UI. It never decides eligibility itself, so there is
 * no second opinion about "next".
 *
 * Three rules shape it:
 * - At most once per ticket: the ownership write happens before the launch, and a
 *   ticket that already carries our token is skipped. The agent claims the ticket;
 *   the plugin never moves it to in_progress.
 * - A failure is reported and retried within a budget, then left to the
 *   coordinator's error state instead of looping.
 * - Pause stops new orders; a launch already in flight finishes.
 */

import type { ResolveSessionWorkspaceInput } from "./session-workspace.ts";
import { errorMessage, isLabelInUse } from "./session-launch.ts";
import {
  DEFAULT_ARCHIVE_IDLE_MS,
  decideSessionArchive,
  readArchiveSession,
  readTicketDeparture,
  type ArchiveReadClient,
} from "./session-archive-guard.ts";

/**
 * Where orders come from. The caller owns the transport: this layer only knows
 * that something can answer with a decision, never which RPC or alias does it.
 */
export interface OrderSource {
  orders(input: {
    workspaceId: string;
    capacity: number;
    boardFilter: string;
  }): Promise<OrdersResult>;
}

export interface SchedulerOrder {
  readonly id: string;
  readonly title: string;
  readonly assignee?: string;
  /** Facts the shared workspace resolver reads; absent means none recorded. */
  readonly repository?: string;
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  /** Per-ticket managed intent; outranks an off policy. */
  readonly worktreeMode?: "managed" | "none";
  readonly worktreeBaseRef?: string;
  readonly worktreeName?: string;
  readonly workdir?: string;
  /** One direct launch selected after isolated ranking and exclusivity fencing. */
  readonly exclusiveDirect?: boolean;
  /** One explicit no-checkout launch selected for a repository-less ticket. */
  readonly noCheckout?: boolean;
}

/**
 * The per-ticket workspace inputs the caller owns: the operator policy and the
 * verifier for a recorded checkout. The plan itself is resolved here, next to
 * the create it describes, so no caller can pass a checkout it did not verify.
 */
export type WorkspacePlanSource = Pick<
  ResolveSessionWorkspaceInput,
  "policy" | "inspect" | "sourceRoot" | "preflight"
>;

export interface OrdersResult {
  readonly state: string;
  readonly launches: readonly string[];
  readonly reason?: string;
}

export interface ExecutorClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

export interface LaunchRecord {
  readonly id: string;
  readonly token: string;
  /** Exact explanation emitted by the shared ranking pass. */
  readonly reason?: string;
  readonly sessionKey?: string;
  readonly resolution?: "created" | "resumed" | "restored";
  readonly exclusiveDirect?: boolean;
  readonly noCheckout?: boolean;
}

export interface ExecutorBudget {
  readonly attempts: number;
  readonly baseDelayMs: number;
}

export interface ExecutorOutcome {
  readonly launched: readonly LaunchRecord[];
  readonly failed: readonly { readonly id: string; readonly reason: string; readonly attempts: number; readonly uncertain?: boolean }[];
  readonly skipped: readonly string[];
  readonly state: string;
  readonly reason?: string;
}

export const DEFAULT_EXECUTOR_BUDGET: ExecutorBudget = { attempts: 3, baseDelayMs: 30_000 };

/** Backoff for the next attempt of a ticket, capped so the menu never stalls. */
export function retryDelay(attempt: number, budget: ExecutorBudget = DEFAULT_EXECUTOR_BUDGET): number {
  const exponent = Math.max(0, attempt - 1);
  return Math.min(budget.baseDelayMs * 2 ** exponent, 10 * 60_000);
}

interface AttemptState {
  attempts: number;
  readyAt: number;
  reason?: string;
}

/**
 * One pass. `paused` short-circuits before anything is claimed, and an order
 * already launched by this executor is skipped rather than launched twice.
 */
export async function runSchedulerPass(params: {
  client: ExecutorClient;
  orders: OrderSource;
  workspaceId: string;
  capacity: number;
  boardFilter: string;
  token: string;
  /** Sidebar group for launched sessions; absent means ungrouped. */
  group?: string;
  /** Workspace policy and verifier; absent keeps the agent default. */
  workspace?: WorkspacePlanSource;
  cards: ReadonlyMap<string, SchedulerOrder>;
  launched: Map<string, LaunchRecord>;
  failures: Map<string, AttemptState>;
  now: number;
  budget?: ExecutorBudget;
  paused?: boolean;
}): Promise<ExecutorOutcome> {
  const budget = params.budget ?? DEFAULT_EXECUTOR_BUDGET;
  if (params.paused) {
    return { launched: [], failed: [], skipped: [], state: "paused", reason: "paused" };
  }
  const orders = await params.orders.orders({
    workspaceId: params.workspaceId,
    capacity: params.capacity,
    boardFilter: params.boardFilter,
  });
  const running = [...params.launched.keys()];
  const due = (orders.launches ?? []).filter((id) => {
    if (params.launched.has(id) || running.includes(id)) return false;
    const attempt = params.failures.get(id);
    return !attempt || attempt.readyAt <= params.now;
  });

  const launched: LaunchRecord[] = [];
  const failed: { id: string; reason: string; attempts: number; uncertain?: boolean }[] = [];
  const skipped = (orders.launches ?? []).filter((id) => !due.includes(id));

  for (const id of due) {
    const order = params.cards.get(id);
    if (!order) {
      skipped.push(id);
      continue;
    }
    const record = await launchTicket(params, order, budget);
    if (record.ok) {
      params.launched.set(id, {
        id,
        token: params.token,
        ...(record.sessionKey ? { sessionKey: record.sessionKey } : {}),
        ...(record.resolution ? { resolution: record.resolution } : {}),
      });
      params.failures.delete(id);
      launched.push({
        id,
        token: params.token,
        ...(record.sessionKey ? { sessionKey: record.sessionKey } : {}),
        ...(record.resolution ? { resolution: record.resolution } : {}),
      });
      continue;
    }
    const previous = params.failures.get(id)?.attempts ?? 0;
    const attempts = previous + 1;
    params.failures.set(id, {
      attempts,
      readyAt: params.now + retryDelay(attempts, budget),
      reason: record.reason,
    });
    failed.push({ id, reason: record.reason, attempts, ...(record.uncertain ? { uncertain: true } : {}) });
  }

  return {
    launched,
    failed,
    skipped,
    state: orders.state,
    ...(orders.reason ? { reason: orders.reason } : {}),
  };
}

/** One launch, exported for a ticket-driven pass that does its own selection. */
export async function launchTicket(
  params: {
    client: ExecutorClient;
    workspaceId: string;
    token: string;
    /** Sidebar group for the launched session; absent means ungrouped. */
    group?: string;
    budget?: ExecutorBudget;
    dispatchPhase?: (request: {
      workspaceId: string;
      ticketId: string;
      phase: "implementation";
      initiator: "scheduler";
      schedulerToken: string;
      scheduler?: { mode?: "exclusive-direct" | "no-checkout" };
    }) => Promise<{
      state: "accepted" | "partial" | "failed";
      sessionKey?: string;
      resolution?: "created" | "resumed" | "restored";
      code?: string;
      reason?: string;
      ownerConflict?: {
        ownerKind: string;
        ownerId: string;
        worktreeName: string;
      };
    }>;
    /** Re-check the ownership fence after the claim and before session creation. */
    afterClaim?: () => Promise<void>;
  },
  order: SchedulerOrder,
  budget: ExecutorBudget,
): Promise<
  | {
      ok: true;
      sessionKey?: string;
      resolution?: "created" | "resumed" | "restored";
      exclusiveDirect?: boolean;
      noCheckout?: boolean;
    }
  | {
      ok: false;
      reason: string;
      phase?: string;
      uncertain?: boolean;
      sessionKey?: string;
      ownerConflict?: {
        readonly ownerMissing: true;
        readonly ownerKind: string;
        readonly ownerId: string;
        readonly worktreeName: string;
      };
    }
> {
  // A ticket without an assignee cannot be launched, and this is not a transient
  // failure: retrying it would burn the budget on a configuration problem.
  if (!order.assignee) return { ok: false, reason: "unassigned" };
  let phase = "claim";
  try {
    // Ownership first: a crash after this leaves owned-but-not-running.
    await params.client.request("factory.write.issue.scheduler", {
      workspaceId: params.workspaceId,
      issueId: order.id,
      token: params.token,
    });
    await params.afterClaim?.();
    // The agent owns the lifecycle write: the authoritative dispatcher owns
    // the exact prompt, session identity and acceptance reconciliation.
    phase = "launch";
    const request = {
      workspaceId: params.workspaceId,
      ticketId: order.id,
      phase: "implementation" as const,
      initiator: "scheduler" as const,
      schedulerToken: params.token,
      ...(order.exclusiveDirect
        ? { scheduler: { mode: "exclusive-direct" as const } }
        : order.noCheckout
          ? { scheduler: { mode: "no-checkout" as const } }
          : {}),
    };
    const resolved = params.dispatchPhase
      ? await params.dispatchPhase(request)
      : await params.client.request("factory.write.ticket.phaseDispatch", request) as Awaited<ReturnType<NonNullable<typeof params.dispatchPhase>>>;
    if (resolved.state !== "accepted" || !resolved.sessionKey) {
      throw Object.assign(
        new Error(resolved.reason ?? `${resolved.state} phase dispatch was not accepted`),
        {
          code: resolved.code ?? "PHASE_DISPATCH_FAILED",
          ...(resolved.state === "partial" && resolved.sessionKey
            ? { stage: "send", sessionKey: resolved.sessionKey }
            : {}),
          ...(resolved.ownerConflict
            ? { ownerMissing: true, ...resolved.ownerConflict }
            : {}),
        },
      );
    }
    return {
      ok: true,
      sessionKey: resolved.sessionKey,
      ...(resolved.resolution ? { resolution: resolved.resolution } : {}),
      ...(order.exclusiveDirect ? { exclusiveDirect: true } : {}),
      ...(order.noCheckout ? { noCheckout: true } : {}),
    };
  } catch (error) {
    const detail = errorMessage(error) || "unknown error";
    let releaseError = "";
    // No status rollback exists because the plugin never moved the ticket: a
    // failed launch leaves the ticket exactly where it was.
    // Release the ownership so the next pass can try again within the budget.
    try {
      await params.client.request("factory.write.issue.scheduler", {
        workspaceId: params.workspaceId,
        issueId: order.id,
        token: "",
      });
    } catch (releaseFailure) {
      releaseError = `; release failed: ${errorMessage(releaseFailure)}`;
    }
    void budget;
    // A failure after the session exists may have left it behind: report it as
    // uncertain so the coordinator does not retry into a duplicate. A create
    // stage failure has no session yet, and a label conflict was definitely
    // rejected, so neither is uncertain.
    const errorChain: Array<Record<string, unknown>> = [];
    let cursor: unknown = error;
    while (typeof cursor === "object" && cursor !== null && errorChain.length < 6) {
      const record = cursor as Record<string, unknown>;
      errorChain.push(record);
      cursor = record.cause;
    }
    const conflictFact = errorChain.find((entry) => entry.ownerMissing === true) ?? errorChain[0];
    const stage = errorChain[0]?.stage;
    const sessionKey = errorChain[0]?.sessionKey;
    const ownerMissing = conflictFact?.ownerMissing === true;
    const ownerKind = conflictFact?.ownerKind;
    const ownerId = conflictFact?.ownerId;
    const worktreeName = conflictFact?.worktreeName;
    const ownerConflict = errorChain.some((entry) => entry.code === "WORKTREE_OWNER_CONFLICT");
    const uncertain =
      !ownerConflict &&
      !isLabelInUse(error) &&
      ((typeof sessionKey === "string" && sessionKey.length > 0) ||
        stage === "create" ||
        stage === "link" ||
        stage === "send");
    return {
      ok: false,
      reason: detail + releaseError,
      phase: typeof stage === "string" ? stage : phase,
      ...(uncertain ? { uncertain: true } : {}),
      ...(typeof sessionKey === "string" && sessionKey ? { sessionKey } : {}),
      ...(ownerMissing &&
          typeof ownerKind === "string" &&
          typeof ownerId === "string" &&
          typeof worktreeName === "string"
        ? { ownerConflict: { ownerMissing: true as const, ownerKind, ownerId, worktreeName } }
        : {}),
    };
  }
}

/** Runtime switch and quiet window for departures (ob-3i5.95). */
export interface DepartureArchivePolicy {
  readonly enabled: boolean;
  readonly idleMs: number;
}

export const DEFAULT_DEPARTURE_ARCHIVE_POLICY: DepartureArchivePolicy = {
  // On by default, as the operator asked; the window is one minute.
  enabled: true,
  idleMs: DEFAULT_ARCHIVE_IDLE_MS,
};

export interface DepartureArchiveOptions {
  readonly policy?: DepartureArchivePolicy;
  readonly now?: () => number;
  /** Audit trail: the session metadata cannot name a plugin actor by itself. */
  readonly log?: (message: string) => void;
}

/** One departure the archive guard still has to revisit on a later pass. */
export interface PendingArchive {
  readonly ticketId: string;
  readonly token: string;
  readonly sessionKey: string;
  readonly since: number;
  readonly because?: string;
}

export type ArchiveAttemptOutcome =
  | { readonly status: "archived"; readonly reason: string }
  /** Facts may change: keep it queued and try on a later pass. */
  | { readonly status: "retry"; readonly reason: string }
  /** Never archive this one: already archived, disabled or gone. */
  | { readonly status: "settled"; readonly reason: string }
  | { readonly status: "failed"; readonly reason: string };

/**
 * One archive attempt for a ticket that already left active work.
 *
 * Archiving a session aborts its active run, so the departure row is not
 * permission (ob-3i5.95): the ticket is re-read from the store, the session is
 * re-read through the Gateway, and the archive only lands when the ticket really
 * left `in_progress`, no run is active, and the session has been quiet for the
 * configured window. A skip that may change (activity, transient read failure)
 * reports `retry` so the caller can revisit it on a later pass.
 */
export async function archiveDepartedSession(
  client: ExecutorClient,
  workspaceId: string,
  departure: {
    readonly ticketId: string;
    readonly sessionKey: string;
    readonly because?: string;
  },
  options: DepartureArchiveOptions = {},
): Promise<ArchiveAttemptOutcome> {
  const policy = options.policy ?? DEFAULT_DEPARTURE_ARCHIVE_POLICY;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => undefined);
  if (!policy.enabled) {
    logKept(departure, "sessions.archiveOnDeparture is disabled", log);
    return { status: "settled", reason: "sessions.archiveOnDeparture is disabled" };
  }
  const archiveClient = client as unknown as ArchiveReadClient;
  const ticket = await readTicketDeparture(archiveClient, workspaceId, departure.ticketId);
  if (ticket.status === "active") {
    logKept(departure, ticket.reason, log);
    return { status: "retry", reason: ticket.reason };
  }
  if (ticket.status === "unreadable") {
    logKept(departure, ticket.reason, log);
    return { status: "retry", reason: ticket.reason };
  }
  if (ticket.status === "missing") {
    // A deleted ticket cannot come back with the same identity; the session is
    // still archived only under the same activity rules.
  }
  const read = await readArchiveSession(archiveClient, departure.sessionKey);
  if (read.status === "missing") {
    logKept(departure, "the linked session no longer exists", log);
    return { status: "settled", reason: "the linked session no longer exists" };
  }
  if (read.status === "unreadable") {
    logKept(departure, read.reason, log);
    return { status: "retry", reason: read.reason };
  }
  const decision = decideSessionArchive({
    session: read.session,
    now: now(),
    idleMs: policy.idleMs,
    enabled: true,
  });
  if (decision.action === "skip") {
    logKept(departure, decision.reason, log);
    return { status: decision.retry ? "retry" : "settled", reason: decision.reason };
  }
  try {
    // The patch is guarded by the session id this read saw, so an archive
    // cannot land on a session that was replaced meanwhile.
    await client.request("sessions.patch", {
      key: departure.sessionKey,
      expectedSessionId: read.session.sessionId,
      ...(read.session.lifecycleRevision
        ? { expectedLifecycleRevision: read.session.lifecycleRevision }
        : {}),
      archived: true,
    });
  } catch (error) {
    const reason = errorMessage(error) || "archive failed";
    log(
      `factory scheduler: could not archive session ${departure.sessionKey} of ticket ${departure.ticketId}: ${reason}`,
    );
    return { status: "failed", reason };
  }
  log(
    `factory scheduler: archived session ${departure.sessionKey} of ticket ${departure.ticketId}` +
      ` after departure${departure.because ? ` (${departure.because})` : ""}` +
      ` — ${decision.reason}; session ${read.session.sessionId}`,
  );
  // Report the real outcome instead of the accepted patch.
  const confirmed = await readArchiveSession(archiveClient, departure.sessionKey);
  if (confirmed.status !== "found" || confirmed.session.archived !== true) {
    log(
      `factory scheduler: archive of session ${departure.sessionKey} for ticket ${departure.ticketId}` +
        ` was not confirmed by a re-read`,
    );
    return { status: "failed", reason: "the archive was not confirmed by a re-read" };
  }
  return { status: "archived", reason: decision.reason };
}

/**
 * Applies a departure: the slot is already free by the ticket's status, so the
 * ownership is cleared first and the session archive is a best effort after it
 * (ob-3i5.26.7). An archive failure never blocks the refill and never keeps a
 * ticket claimed. Departures whose facts can still change are returned in
 * `retry` so a later pass can try again without holding the slot.
 */
export async function releaseAndArchive(
  client: ExecutorClient,
  workspaceId: string,
  departures: readonly {
    readonly ticketId: string;
    readonly sessionKey?: string;
    /** Why the ticket departed; carried into the audit line only. */
    readonly because?: string;
  }[],
  options: DepartureArchiveOptions = {},
): Promise<{
  readonly released: number;
  readonly archived: number;
  readonly failed: readonly string[];
  /** Exact release-write failures; ids remain in `failed` for compatibility. */
  readonly releaseFailed: readonly { readonly id: string; readonly reason: string }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
  /** Attempts a later pass should repeat, with the session they belong to. */
  readonly retry: readonly {
    readonly ticketId: string;
    readonly sessionKey: string;
    readonly reason: string;
    readonly because?: string;
  }[];
}> {
  let released = 0;
  let archived = 0;
  const failed: string[] = [];
  const releaseFailed: { id: string; reason: string }[] = [];
  const skipped: { id: string; reason: string }[] = [];
  const retry: { ticketId: string; sessionKey: string; reason: string; because?: string }[] = [];
  for (const departure of departures) {
    try {
      await client.request("factory.write.issue.scheduler", {
        workspaceId,
        issueId: departure.ticketId,
        token: "",
      });
      released += 1;
    } catch (error) {
      failed.push(departure.ticketId);
      releaseFailed.push({
        id: departure.ticketId,
        reason: errorMessage(error) || "release failed",
      });
      // A stuck token stays visible and is retried next pass; the ticket status
      // already decided that the slot is free, so nothing else waits on this.
      continue;
    }
    if (!departure.sessionKey) continue;
    const outcome = await archiveDepartedSession(
      client,
      workspaceId,
      { ticketId: departure.ticketId, sessionKey: departure.sessionKey, because: departure.because },
      options,
    );
    if (outcome.status === "archived") {
      archived += 1;
      continue;
    }
    skipped.push({ id: departure.ticketId, reason: outcome.reason });
    if (outcome.status === "retry") {
      retry.push({
        ticketId: departure.ticketId,
        sessionKey: departure.sessionKey,
        reason: outcome.reason,
        ...(departure.because ? { because: departure.because } : {}),
      });
      continue;
    }
    if (outcome.status === "failed") {
      // A failed patch may be transient: report it now and keep it queued.
      failed.push(departure.ticketId);
      retry.push({
        ticketId: departure.ticketId,
        sessionKey: departure.sessionKey,
        reason: outcome.reason,
        ...(departure.because ? { because: departure.because } : {}),
      });
    }
  }
  return { released, archived, failed, releaseFailed, skipped, retry };
}

function logKept(
  departure: { readonly ticketId: string; readonly sessionKey?: string; readonly because?: string },
  reason: string,
  log: (message: string) => void,
): void {
  log(
    `factory scheduler: kept session ${departure.sessionKey ?? "?"} of ticket ${departure.ticketId} open` +
      ` after departure${departure.because ? ` (${departure.because})` : ""}: ${reason}`,
  );
}
