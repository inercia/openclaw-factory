/**
 * Client for the Gateway-owned scheduler (ob-3i5.90.1).
 *
 * The control surface is three authorized methods: status is shared with any
 * permitted reader, start and pause need operator.write. The service owns the
 * intent, the captured scope and the tracked set, so this module never keeps a
 * second copy of them or decides eligibility.
 */

export const SCHEDULER_METHODS = {
  status: "factory.scheduler.status",
  start: "factory.scheduler.start",
  pause: "factory.scheduler.pause",
} as const;

export type SchedulerServiceState =
  | "disabled"
  | "idle"
  | "playing"
  | "paused"
  | "waiting"
  | "blocked"
  | "error";

const STATES = new Set<string>([
  "disabled",
  "idle",
  "playing",
  "paused",
  "waiting",
  "blocked",
  "error",
]);

export type SchedulerScanEvent = "no-ready" | "all-blocked" | "no-slots" | "paused" | "error" | "ok";
const SCAN_EVENTS = new Set<string>(["no-ready", "all-blocked", "no-slots", "paused", "error", "ok"]);

export interface SchedulerLastScan {
  readonly at: string;
  readonly source: "service" | "automation";
  readonly started: number;
  readonly integrating: number;
  readonly reviewing?: number;
  readonly failed: number;
  readonly pending: number;
  readonly event?: SchedulerScanEvent;
  readonly detail?: string;
}

function lastScan(value: unknown): SchedulerLastScan | undefined {
  if (!isRecord(value)) return undefined;
  const at = text(value.at);
  if (!at || !Number.isFinite(Date.parse(at))) return undefined;
  if (value.source !== "service" && value.source !== "automation") return undefined;
  const event = typeof value.event === "string" && SCAN_EVENTS.has(value.event)
    ? value.event as SchedulerScanEvent : undefined;
  const detail = text(value.detail)?.slice(0, 120);
  return {
    at,
    source: value.source,
    started: Math.max(0, count(value.started)),
    integrating: Math.max(0, count(value.integrating)),
    ...(typeof value.reviewing === "number" ? { reviewing: Math.max(0, count(value.reviewing)) } : {}),
    failed: Math.max(0, count(value.failed)),
    pending: Math.max(0, count(value.pending)),
    ...(event ? { event } : {}),
    ...(detail ? { detail } : {}),
  };
}

export interface SchedulerLaunchReceipt {
  readonly id: string;
  readonly sequence: number;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly title: string;
  readonly reason?: string;
  /** Delivery-phase receipts announce an integration instead of a launch. */
  readonly kind?: "integration";
  readonly sessionKey: string;
  readonly schedulerToken: string;
  readonly acceptedAt: string;
}

export interface SchedulerParkedReservation {
  readonly ticketId: string;
  readonly worktreeName: string;
  readonly ownerKind: string;
  readonly ownerId: string;
  readonly reason: string;
  readonly parkedAt: string;
  readonly repair?: {
    readonly redundant: boolean;
    readonly reason: string;
    readonly snapshotId?: string;
    readonly snapshotRef?: string;
    readonly snapshotOid?: string;
    readonly removedAt?: number;
    readonly retainedRef?: string;
    readonly retainedOid?: string;
    readonly command?: string;
  };
}

export interface SchedulerReconcilerPlanView {
  readonly ticketId: string;
  readonly episode: string;
  readonly action: "transition" | "dispatch" | "wait";
  readonly code?: string;
  readonly reason: string;
  readonly decisionSource?: "agent" | "human" | "human_override";
  readonly result?: "OK" | "FAILED";
  readonly reviewedSha?: string;
  readonly commentId?: string;
}

export interface SchedulerReconcilerReceiptView {
  readonly id: string;
  readonly ticketId: string;
  readonly action: "transition" | "dispatch" | "wait";
  readonly decisionSource: "agent" | "human" | "human_override";
  readonly reviewedSha: string;
  readonly decisionCommentId: string;
  readonly state: "observed" | "applied" | "failed";
  readonly reason: string;
  readonly recordedAt: string;
}

export interface SchedulerServiceStatus {
  readonly state: SchedulerServiceState;
  readonly reason?: string;
  /** Persisted operator intent. Older payloads are inferred from running states. */
  readonly intent?: "playing" | "paused" | null;
  readonly workspaceId?: string;
  readonly startedAt?: string;
  readonly boardFilter?: string;
  readonly allBoards?: boolean;
  readonly snapshot?: import("../../../src/shared/scheduler-lifecycle.ts").SchedulerSnapshotIdentity;
  readonly capacity: number;
  readonly effectiveCapacity?: number;
  readonly tracked: number;
  readonly confirmedTracked: number;
  readonly unconfirmedTracked: number;
  readonly staleTracked: number;
  readonly pending: number;
  readonly availableSlots: number;
  readonly heldByOtherInstances: number;
  readonly reservations: number;
  readonly launches: number;
  readonly failures: number;
  readonly failureBreakdown: readonly { readonly reason: string; readonly count: number }[];
  readonly parked?: readonly SchedulerParkedReservation[];
  readonly lastPassAt?: string;
  readonly nextPassInMs?: number;
  readonly lastScan?: SchedulerLastScan;
  readonly launchReceiptCursor?: number;
  readonly launchReceipts: readonly SchedulerLaunchReceipt[];
  readonly automation?: Record<string, unknown>;
  readonly skipped?: readonly { readonly id: string; readonly reason: string }[];
  readonly reconciliationFailures?: readonly { readonly id: string; readonly reason: string }[];
  readonly missingConfirmed?: number;
  readonly pruned?: number;
  readonly reconciliationUnreadable?: number;
  readonly sharedSessionCollisions?: readonly {
    readonly sessionKey: string;
    readonly ticketIds: readonly string[];
  }[];
  readonly recoverySummaries: readonly SchedulerRecoverySummary[];
  readonly reconciler?: {
    readonly mode: "off" | "observe" | "apply";
    readonly maxTransitionsPerPass: number;
    readonly applied: number;
  };
  readonly reconcilerPlans: readonly SchedulerReconcilerPlanView[];
  readonly reconcilerReceipts: readonly SchedulerReconcilerReceiptView[];
}

export interface SchedulerRecoverySummary {
  readonly ticketId: string;
  readonly phase: "evidence" | "implementation" | "requested_changes" | "blocked_answer" | "blocked_delivery" | "review" | "integration";
  readonly state: "waiting" | "exhausted";
  readonly attempts: number;
  readonly limit: number;
  readonly reason: string;
  readonly episode: string;
}

export type SchedulerRequest = (method: string, params?: unknown) => Promise<unknown>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const count = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

function receipt(value: unknown): SchedulerLaunchReceipt | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const workspaceId = text(value.workspaceId);
  const ticketId = text(value.ticketId);
  const title = text(value.title);
  const sessionKey = text(value.sessionKey);
  const schedulerToken = text(value.schedulerToken);
  const acceptedAt = text(value.acceptedAt);
  if (!id || !workspaceId || !ticketId || !title || !sessionKey || !schedulerToken || !acceptedAt) return undefined;
  if (typeof value.sequence !== "number" || !Number.isSafeInteger(value.sequence) || value.sequence < 1) return undefined;
  const reason = text(value.reason);
  const kind = value.kind === "integration" ? "integration" as const : undefined;
  return {
    id,
    sequence: value.sequence,
    workspaceId,
    ticketId,
    title,
    ...(reason ? { reason } : {}),
    ...(kind ? { kind } : {}),
    sessionKey,
    schedulerToken,
    acceptedAt,
  };
}

function recoverySummary(value: unknown): SchedulerRecoverySummary | undefined {
  if (!isRecord(value)) return undefined;
  const ticketId = text(value.ticketId);
  const phase = text(value.phase);
  const reason = text(value.reason);
  const episode = text(value.episode);
  const phases = new Set([
    "evidence", "implementation", "requested_changes", "blocked_answer",
    "blocked_delivery", "review", "integration",
  ]);
  if (!ticketId || !phase || !phases.has(phase) || !reason || !episode ||
      (value.state !== "waiting" && value.state !== "exhausted") ||
      typeof value.attempts !== "number" || !Number.isSafeInteger(value.attempts) || value.attempts < 0 ||
      typeof value.limit !== "number" || !Number.isSafeInteger(value.limit) || value.limit < 1) return undefined;
  return {
    ticketId,
    phase: phase as SchedulerRecoverySummary["phase"],
    state: value.state,
    attempts: value.attempts,
    limit: value.limit,
    reason: reason.slice(0, 500),
    episode: episode.slice(0, 1_000),
  };
}

function parkedReservation(value: unknown): SchedulerParkedReservation | undefined {
  if (!isRecord(value)) return undefined;
  const ticketId = text(value.ticketId);
  const worktreeName = text(value.worktreeName);
  const ownerKind = text(value.ownerKind);
  const ownerId = text(value.ownerId);
  const reason = text(value.reason);
  const parkedAt = text(value.parkedAt);
  if (!ticketId || !worktreeName || !ownerKind || !ownerId || !reason || !parkedAt) return undefined;
  const repair = isRecord(value.repair) && typeof value.repair.redundant === "boolean" &&
      typeof value.repair.reason === "string"
    ? {
        redundant: value.repair.redundant,
        reason: value.repair.reason,
        ...(typeof value.repair.snapshotId === "string" ? { snapshotId: value.repair.snapshotId } : {}),
        ...(typeof value.repair.snapshotRef === "string" ? { snapshotRef: value.repair.snapshotRef } : {}),
        ...(typeof value.repair.snapshotOid === "string" ? { snapshotOid: value.repair.snapshotOid } : {}),
        ...(typeof value.repair.removedAt === "number" ? { removedAt: value.repair.removedAt } : {}),
        ...(typeof value.repair.retainedRef === "string" ? { retainedRef: value.repair.retainedRef } : {}),
        ...(typeof value.repair.retainedOid === "string" ? { retainedOid: value.repair.retainedOid } : {}),
        ...(typeof value.repair.command === "string" ? { command: value.repair.command } : {}),
      }
    : undefined;
  return { ticketId, worktreeName, ownerKind, ownerId, reason, parkedAt, ...(repair ? { repair } : {}) };
}

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

function reconcilerPlan(value: unknown): SchedulerReconcilerPlanView | undefined {
  if (!isRecord(value) || typeof value.ticketId !== "string" || typeof value.episode !== "string") return undefined;
  const action = value.action === "transition" || value.action === "dispatch" || value.action === "wait"
    ? value.action : undefined;
  const decision = isRecord(value.decision) ? value.decision : undefined;
  const reason = text(decision?.reason);
  if (!action || !reason) return undefined;
  const effective = isRecord(decision?.effectiveReview) ? decision.effectiveReview : undefined;
  const review = isRecord(effective?.review) ? effective.review : undefined;
  const source = effective?.source === "agent" || effective?.source === "human" || effective?.source === "human_override"
    ? effective.source : undefined;
  const result = effective?.result === "OK" || effective?.result === "FAILED" ? effective.result : undefined;
  const reviewedSha = text(review?.sha);
  const commentId = text(review?.commentId);
  const code = text(decision?.code);
  return {
    ticketId: value.ticketId,
    episode: value.episode,
    action,
    reason,
    ...(code ? { code } : {}),
    ...(source ? { decisionSource: source } : {}),
    ...(result ? { result } : {}),
    ...(reviewedSha ? { reviewedSha } : {}),
    ...(commentId ? { commentId } : {}),
  };
}

function reconcilerReceipt(value: unknown): SchedulerReconcilerReceiptView | undefined {
  if (!isRecord(value)) return undefined;
  const id = text(value.id);
  const ticketId = text(value.ticketId);
  const source = value.decisionSource === "agent" || value.decisionSource === "human" ||
    value.decisionSource === "human_override" ? value.decisionSource : undefined;
  const action = value.action === "transition" || value.action === "dispatch" || value.action === "wait"
    ? value.action : undefined;
  const state = value.state === "observed" || value.state === "applied" || value.state === "failed"
    ? value.state : undefined;
  const reviewedSha = text(value.reviewedSha);
  const decisionCommentId = text(value.decisionCommentId);
  const reason = text(value.reason);
  const recordedAt = text(value.recordedAt);
  if (!id || !ticketId || !source || !action || !state || !reviewedSha || !decisionCommentId ||
      !reason || !recordedAt) return undefined;
  return { id, ticketId, action, decisionSource: source, reviewedSha, decisionCommentId, state, reason, recordedAt };
}

/** Parse the status the service returns, tolerating the envelope the Gateway adds. */
export function parseSchedulerStatus(payload: unknown): SchedulerServiceStatus {
  const envelope = isRecord(payload) ? payload : undefined;
  const value = isRecord(envelope?.scheduler) ? envelope.scheduler : envelope;
  if (!isRecord(value) || typeof value.state !== "string" || !STATES.has(value.state)) {
    throw new Error("The scheduler returned an unknown state");
  }
  const reason = text(value.reason);
  const workspaceId = text(value.workspaceId);
  const startedAt = text(value.startedAt);
  const parsedStartedAt = startedAt && Number.isFinite(Date.parse(startedAt)) ? startedAt : undefined;
  const boardFilter = text(value.boardFilter);
  const lastPassAt = text(value.lastPassAt);
  const nextPassInMs = typeof value.nextPassInMs === "number" ? value.nextPassInMs : undefined;
  const scan = lastScan(value.lastScan);
  const launchReceipts = Array.isArray(value.launchReceipts)
    ? value.launchReceipts.flatMap((entry) => {
        const parsed = receipt(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  const skipped = Array.isArray(value.skipped)
    ? value.skipped.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const id = text(entry.id);
        const reason = text(entry.reason);
        return id && reason ? [{ id, reason }] : [];
      })
    : [];
  const parked = Array.isArray(value.parked)
    ? value.parked.flatMap((entry) => {
        const parsed = parkedReservation(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  const failureBreakdown = Array.isArray(value.failureBreakdown)
    ? value.failureBreakdown.flatMap((entry) => {
        if (!isRecord(entry)) return [];
        const reason = text(entry.reason);
        if (!reason || typeof entry.count !== "number" || !Number.isSafeInteger(entry.count) || entry.count < 1) return [];
        return [{ reason, count: entry.count }];
      })
    : [];
  const recoverySummaries = isRecord(value.recovery) && Array.isArray(value.recovery.summaries)
    ? value.recovery.summaries.flatMap((entry) => {
        const parsed = recoverySummary(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  const rawReconciler = isRecord(value.reconciler) ? value.reconciler : undefined;
  const reconciler = rawReconciler &&
    (rawReconciler.mode === "off" || rawReconciler.mode === "observe" || rawReconciler.mode === "apply") &&
    typeof rawReconciler.maxTransitionsPerPass === "number" &&
    Number.isSafeInteger(rawReconciler.maxTransitionsPerPass) && rawReconciler.maxTransitionsPerPass >= 1 &&
    typeof rawReconciler.applied === "number" && Number.isSafeInteger(rawReconciler.applied) && rawReconciler.applied >= 0
    ? {
        mode: rawReconciler.mode as "off" | "observe" | "apply",
        maxTransitionsPerPass: rawReconciler.maxTransitionsPerPass,
        applied: rawReconciler.applied,
      }
    : undefined;
  const reconcilerPlans = isRecord(value.delivery) && Array.isArray(value.delivery.reconcilerPlans)
    ? value.delivery.reconcilerPlans.flatMap((entry) => {
        const parsed = reconcilerPlan(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  const reconcilerReceipts = Array.isArray(value.reconcilerReceipts)
    ? value.reconcilerReceipts.flatMap((entry) => {
        const parsed = reconcilerReceipt(entry);
        return parsed ? [parsed] : [];
      })
    : [];
  return {
    state: value.state as SchedulerServiceState,
    ...(value.intent === "playing" || value.intent === "paused" || value.intent === null
      ? { intent: value.intent }
      : value.state === "playing" || value.state === "waiting" || value.state === "blocked"
        ? { intent: "playing" as const }
        : value.state === "paused"
          ? { intent: "paused" as const }
          : {}),
    ...(reason ? { reason } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    ...(parsedStartedAt ? { startedAt: parsedStartedAt } : {}),
    ...(boardFilter !== undefined ? { boardFilter } : {}),
    ...(typeof value.allBoards === "boolean" ? { allBoards: value.allBoards } : {}),
    ...(isRecord(value.snapshot) && typeof value.snapshot.workspaceId === "string" &&
        typeof value.snapshot.generation === "number" && Number.isSafeInteger(value.snapshot.generation) &&
        typeof value.snapshot.capturedAt === "string" && typeof value.snapshot.refreshedAt === "string" &&
        typeof value.snapshot.source === "string"
      ? { snapshot: {
          workspaceId: value.snapshot.workspaceId,
          ...(typeof value.snapshot.projectId === "string" ? { projectId: value.snapshot.projectId } : {}),
          ...(typeof value.snapshot.schemaVersion === "number" ? { schemaVersion: value.snapshot.schemaVersion } : {}),
          ...(typeof value.snapshot.doltMode === "string" ? { doltMode: value.snapshot.doltMode } : {}),
          generation: value.snapshot.generation,
          capturedAt: value.snapshot.capturedAt,
          refreshedAt: value.snapshot.refreshedAt,
          source: value.snapshot.source,
          ...(value.snapshot.health === "ok" || value.snapshot.health === "stale" || value.snapshot.health === "error"
            ? { health: value.snapshot.health }
            : {}),
          ...(isRecord(value.snapshot.counts) && typeof value.snapshot.counts.open === "number" &&
              Number.isSafeInteger(value.snapshot.counts.open) && value.snapshot.counts.open >= 0 &&
              typeof value.snapshot.counts.inProgress === "number" &&
              Number.isSafeInteger(value.snapshot.counts.inProgress) && value.snapshot.counts.inProgress >= 0
            ? { counts: { open: value.snapshot.counts.open, inProgress: value.snapshot.counts.inProgress } }
            : {}),
        } }
      : {}),
    capacity: count(value.capacity),
    ...(typeof value.effectiveCapacity === "number" && Number.isFinite(value.effectiveCapacity)
      ? { effectiveCapacity: count(value.effectiveCapacity) }
      : {}),
    tracked: count(value.tracked),
    confirmedTracked: count(value.confirmedTracked),
    unconfirmedTracked: count(value.unconfirmedTracked),
    staleTracked: count(value.staleTracked),
    pending: count(value.pending),
    availableSlots: count(value.availableSlots),
    heldByOtherInstances: count(value.heldByOtherInstances),
    reservations: count(value.reservations),
    launches: count(value.launches),
    failures: count(value.failures),
    failureBreakdown,
    parked,
    ...(lastPassAt ? { lastPassAt } : {}),
    ...(nextPassInMs !== undefined ? { nextPassInMs } : {}),
    ...(scan ? { lastScan: scan } : {}),
    ...(typeof value.launchReceiptCursor === "number" && Number.isSafeInteger(value.launchReceiptCursor)
      ? { launchReceiptCursor: value.launchReceiptCursor }
      : {}),
    ...(isRecord(value.automation) ? { automation: value.automation } : {}),
    ...(skipped.length ? { skipped } : {}),
    ...(Array.isArray(value.reconciliationFailures)
      ? { reconciliationFailures: value.reconciliationFailures.flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const id = text(entry.id);
          const reason = text(entry.reason);
          return id && reason ? [{ id, reason }] : [];
        }) }
      : {}),
    ...(typeof value.missingConfirmed === "number" && Number.isSafeInteger(value.missingConfirmed) && value.missingConfirmed >= 0
      ? { missingConfirmed: value.missingConfirmed }
      : {}),
    ...(typeof value.pruned === "number" && Number.isSafeInteger(value.pruned) && value.pruned >= 0
      ? { pruned: value.pruned }
      : {}),
    ...(typeof value.reconciliationUnreadable === "number" && Number.isSafeInteger(value.reconciliationUnreadable) && value.reconciliationUnreadable >= 0
      ? { reconciliationUnreadable: value.reconciliationUnreadable }
      : {}),
    ...(Array.isArray(value.sharedSessionCollisions)
      ? { sharedSessionCollisions: value.sharedSessionCollisions.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.sessionKey !== "string" || !Array.isArray(entry.ticketIds)) return [];
          const ticketIds = entry.ticketIds.filter((id): id is string => typeof id === "string" && Boolean(id));
          return ticketIds.length > 1 ? [{ sessionKey: entry.sessionKey, ticketIds }] : [];
        }) }
      : {}),
    recoverySummaries,
    ...(reconciler ? { reconciler } : {}),
    reconcilerPlans,
    reconcilerReceipts,
    launchReceipts,
  };
}

/** True while the service holds playing intent, including a blocked or waiting pass. */
export function schedulerIsRunning(status: SchedulerServiceStatus | null): boolean {
  return status?.state === "playing" || status?.state === "waiting" || status?.state === "blocked";
}

/** True only for a fresh, authoritative scan with no active or eligible work. */
export function schedulerHasNoEligibleTickets(status: SchedulerServiceStatus | null): boolean {
  if (!schedulerIsRunning(status) || !status?.startedAt || !status.lastScan) return false;
  const scanAt = Date.parse(status.lastScan.at);
  const startedAt = Date.parse(status.startedAt);
  if (!Number.isFinite(scanAt) || !Number.isFinite(startedAt) || scanAt < startedAt) return false;
  if (status.lastScan.event !== "no-ready" && status.lastScan.event !== "all-blocked") return false;
  return status.tracked === 0 && status.pending === 0 && status.reservations === 0 &&
    status.lastScan.started === 0 && status.lastScan.pending === 0;
}

/** The service reason an operator must see instead of a silent stopped state. */
export function schedulerReason(status: SchedulerServiceStatus | null): string | null {
  if (!status) return null;
  if (status.state === "blocked" || status.state === "error" || status.state === "waiting") {
    return status.reason ?? null;
  }
  return null;
}

export async function readSchedulerStatus(
  request: SchedulerRequest,
  workspaceId: string,
): Promise<SchedulerServiceStatus> {
  return parseSchedulerStatus(
    await request(SCHEDULER_METHODS.status, { workspaceId }),
  );
}

export async function startScheduler(
  request: SchedulerRequest,
  input: { readonly workspaceId: string; readonly boardFilter: string },
): Promise<SchedulerServiceStatus> {
  return parseSchedulerStatus(
    await request(SCHEDULER_METHODS.start, {
      workspaceId: input.workspaceId,
      boardFilter: input.boardFilter,
    }),
  );
}

export async function pauseScheduler(
  request: SchedulerRequest,
  workspaceId: string,
): Promise<SchedulerServiceStatus> {
  return parseSchedulerStatus(await request(SCHEDULER_METHODS.pause, { workspaceId }));
}
