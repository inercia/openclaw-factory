import { isInterruptedSession, linkKey } from "./session-link.ts";
import { readTicketPresence } from "./session-archive-guard.ts";
/**
 * One ticket-driven pass (ob-3i5.26.5 + ob-3i5.26.7).
 *
 * The control, the runner and the tests all need the same sequence, so it lives
 * here once: seed what we own from the factory, reconcile against authoritative
 * statuses, release departures, fill the free slots, and launch under a
 * reservation. Explicit interruption frees capacity without reopening or retrying the ticket.
 */

import {
  captureScope,
  freeSlots,
  LAUNCH_CONSISTENCY_WINDOW_MS,
  liveReservations,
  reconcileTracking,
  sharedSessionCapacityCollisions,
  type LaunchReservation,
  type TrackedTicket,
} from "./scheduler-lifecycle.ts";
import {
  archiveDepartedSession,
  launchTicket,
  releaseAndArchive,
  type DepartureArchivePolicy,
  type ExecutorClient,
  type LaunchRecord,
  type WorkspacePlanSource,
  type PendingArchive,
} from "./scheduler-executor.ts";
import {
  archivableSession,
  linkedSessionFor,
  otherSchedulerLinks,
  schedulerOwnedLinks,
  schedulerSessionDestination,
  type SessionLinkIndex,
} from "./scheduler-discovery.ts";
import {
  effectiveSchedulerConcurrency,
  NO_CHECKOUT_CAPACITY_REASON,
  NO_ISOLATED_CHECKOUT_REASON,
  rankCandidates,
  type ParkedWorktreeReservation,
  type RankingDependency,
  type RankingRow,
} from "./scheduler-ranking.ts";
import { classifyTicketExecution } from "./ticket-execution-mode.ts";
import type { ManagedWorktreeInventoryEntry } from "./worktree-retirement.ts";
import type { FactoryDeliverySummary } from "./contracts.ts";
import type { DeliveryRequirements } from "./delivery-policy.ts";

export interface PassCard {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly agentId?: string;
  readonly priorityValue?: number;
  readonly createdAt: number;
  readonly closedAt?: number;
  readonly dependencies?: readonly RankingDependency[];
  readonly schedulerToken?: string;
  /** Opaque store revision used to fence recovery plans before a send. */
  readonly revision?: string;
  readonly sessionKey?: string;
  readonly type?: string;
  readonly boardId?: string;
  readonly parentId?: string;
  /** True only for an exact `factory.manualOnly=true` metadata value. */
  readonly manualOnly?: boolean;
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  readonly integrationChoiceError?: string;
  readonly requireVerification?: boolean;
  readonly requireIntegration?: boolean;
  readonly requirementError?: string;
  readonly requirements?: DeliveryRequirements;
  /** Workspace facts the shared resolver reads; absent means none recorded. */
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly worktreeMode?: "managed" | "none";
  readonly worktreeBaseRef?: string;
  readonly worktreeName?: string;
  readonly workdir?: string;
  readonly repository?: string;
  readonly delivery?: FactoryDeliverySummary;
  /** Decoded code-evidence fact. Undefined is reserved for legacy callers. */
  readonly hasCodeEvidence?: boolean;
  /** Scheduler-local diagnostic from the fresh delivery read. */
  readonly deliveryReadError?: string;
  /** A blocked question followed by an answer in a later comment. */
  readonly blockedRecovery?: {
    readonly episode: string;
    readonly actionableAt: string;
  };
}

export interface PassResult {
  readonly launched: readonly LaunchRecord[];
  readonly failed: readonly {
    readonly id: string;
    readonly reason: string;
    readonly attempts: number;
    /** The session may exist; retrying blindly could duplicate it. */
    readonly uncertain?: boolean;
  }[];
  readonly released: number;
  readonly archived: number;
  /** Live scheduler launches from another page instance, counted as slots. */
  readonly heldByOtherInstances: number;
  /**
   * Retained ownership set. Entries outside in_progress hold no implementation
   * slot; this count is not capacity usage.
   */
  readonly tracked: readonly TrackedTicket[];
  /**
   * Free implementation slots when this pass decided, from in_progress tracked
   * tickets, live reservations and launches from other instances.
   */
  readonly slots: number;
  /** Capacity after applying a temporary exclusive-direct episode. */
  readonly effectiveCapacity: number;
  /** Eligible candidates the pass selected for launch within those free slots. */
  readonly selected: number;
  readonly interrupted?: readonly string[];
  readonly archiveSkips?: readonly { id: string; reason: string }[];
  readonly state: "playing" | "exhausted" | "paused" | "error";
  readonly reason?: string;
  readonly skipped?: readonly { id: string; reason: string }[];
  /** Launch order with the hierarchical reason behind each pick. */
  readonly ranked?: readonly { id: string; reason: string }[];
  readonly admissions?: readonly SchedulerAdmissionStatus[];
  /** Open epics whose children are all closed: close them, do not launch them. */
  readonly closable?: readonly { id: string; reason: string }[];
  readonly parked?: readonly ParkedWorktreeReservation[];
  /** The pass selected or observed an exclusive-direct episode. */
  readonly exclusiveDirect?: boolean;
  /** Entries dropped because the store confirmed their ticket is gone. */
  readonly pruned?: readonly { readonly id: string; readonly reason: string }[];
  /** Authoritative NOT_FOUND results observed in this pass. */
  readonly missingConfirmed?: number;
  /** Actual failed authoritative reads. Deferred rows are not failures. */
  readonly reconciliationUnreadable?: number;
  /** Bounded authoritative-read failures; a later pass retries them. */
  readonly reconciliationFailures?: readonly { readonly id: string; readonly reason: string }[];
  /** Live-session collisions remain visible without repointing or archiving them. */
  readonly sharedSessionCollisions?: readonly { readonly sessionKey: string; readonly ticketIds: readonly string[] }[];
}

export interface SchedulerAdmissionStatus {
  readonly id: string;
  readonly state: "candidate" | "admitted" | "waiting_for_capacity" | "active" |
    "resuming" | "nudged" | "recovery_blocked";
  readonly reason: string;
  readonly sessionKey?: string;
}

/**
 * Per-ticket absence reads allowed in one pass. A vanished entry is resolved by
 * a direct read, and this cap keeps a pathological set from turning one pass
 * into hundreds of store calls.
 */
export const MISSING_CONFIRM_LIMIT = 50;

export async function runTicketDrivenPass(params: {
  readonly client: ExecutorClient;
  readonly workspaceId: string | undefined;
  readonly capacity: number;
  readonly noCheckoutMaxConcurrent?: number;
  readonly boardFilter: string;
  readonly cards: readonly PassCard[];
  readonly tracked: Map<string, TrackedTicket>;
  readonly reservations: Map<string, LaunchReservation>;
  readonly token: string;
  /** Sidebar group for launched sessions; absent means ungrouped. */
  readonly group?: string;
  /** Workspace policy and verifier; absent keeps the agent default. */
  readonly workspace?: WorkspacePlanSource;
  readonly now: number;
  readonly paused?: boolean;
  readonly knownAgentIds?: readonly string[] | null;
  readonly reservationMs?: number;
  /**
   * Departure archive policy for this pass (ob-3i5.95). The service reads it
   * live so the operator's switch is honoured without a plugin reload.
   */
  readonly archive?: {
    readonly policy?: DepartureArchivePolicy;
    readonly log?: (message: string) => void;
  };
  /**
   * Departures whose archive was skipped for a reason that may change. They are
   * retried on later passes without holding a slot; the caller persists them.
   */
  readonly pendingArchives?: Map<string, PendingArchive>;
  /**
   * Upper bound on launches for this call. The automatic loop leaves it unset
   * and is bounded by capacity; the one-shot Next action passes 1.
   */
  readonly maxLaunches?: number;
  readonly dispatchPhase?: (request: {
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
  /**
   * Factory this call must not select even when every other rule allows them —
   * an earlier launch whose outcome is unknown.
   */
  readonly excluded?: readonly string[];
  /** Recovery-deferral retains the durable session/worktree after departure. */
  readonly retainDepartures?: ReadonlySet<string>;
  /**
   * Blocker-aware ids from `bd ready`, read with the board snapshot. Undefined
   * means unreadable: the pass fails closed and says so instead of widening.
   */
  readonly readyIds?: readonly string[];
  readonly readyError?: string;
  /**
   * Links discovered on session rows. When present it is the authority for
   * "this ticket already has work" and for which sessions may be archived;
   * ticket metadata stays as the fallback until the backfill retires it.
   */
  readonly links?: SessionLinkIndex;
  /** Persisted stale-reservation containment owned by the service caller. */
  readonly parked?: Map<string, ParkedWorktreeReservation>;
  /** Authoritative Gateway inventory; undefined means reconciliation is unavailable. */
  readonly worktrees?: readonly ManagedWorktreeInventoryEntry[];
  /** Re-read linked sessions after ranking to fence a direct reservation race. */
  readonly refreshLinks?: () => Promise<SessionLinkIndex>;
}): Promise<PassResult> {
  // No decision was made: report the slots this pass would have had, from the
  // same in_progress accounting used everywhere else.
  const idleSlots = () => freeSlots({
    capacity: params.capacity,
    tracking: { keep: [...params.tracked.values()] },
    reservations: [...params.reservations.values()],
    now: params.now,
    heldByOtherInstances: 0,
  });
  if (params.paused) {
    return {
      launched: [],
      failed: [],
      released: 0,
      archived: 0,
      heldByOtherInstances: 0,
      tracked: [...params.tracked.values()],
      slots: idleSlots(),
      effectiveCapacity: params.capacity,
      selected: 0,
      state: "paused",
      reason: "paused",
      archiveSkips: [],
    };
  }
  if (!params.workspaceId) {
    return {
      launched: [],
      failed: [],
      released: 0,
      archived: 0,
      heldByOtherInstances: 0,
      tracked: [...params.tracked.values()],
      slots: idleSlots(),
      effectiveCapacity: params.capacity,
      selected: 0,
      state: "paused",
      reason: "no workspace",
      archiveSkips: [],
    };
  }

  if (params.parked && params.worktrees !== undefined) {
    for (const [ticketId, parked] of params.parked) {
      if (!params.worktrees.some((entry) => entry.name === parked.worktreeName)) {
        params.parked.delete(ticketId);
      }
    }
  }

  // 1) Ownership comes from the session links this scheduler wrote, and from
  // the ticket token while the legacy metadata is still around.
  for (const owned of schedulerOwnedLinks(params.links ?? new Map(), params.token, params.workspaceId!)) {
    if (params.tracked.has(owned.ticketId)) continue;
    params.tracked.set(owned.ticketId, {
      id: owned.ticketId,
      token: params.token,
      status: "in_progress",
      sessionKey: owned.session.key,
      ...(Date.parse(owned.session.link.startedAt) > 0
        ? { launchedAt: Date.parse(owned.session.link.startedAt) }
        : {}),
      ...(owned.session.link.schedulerMode === "exclusive-direct" ? {
        exclusiveDirect: true,
        ...(owned.session.link.repository ? { repository: owned.session.link.repository } : {}),
      } : owned.session.link.schedulerMode === "no-checkout" ? { noCheckout: true } : {}),
    });
  }
  for (const card of params.cards) {
    if (!card.schedulerToken || params.tracked.has(card.id)) continue;
    params.tracked.set(card.id, {
      id: card.id,
      token: card.schedulerToken,
      status: card.status,
      ...(card.sessionKey ? { sessionKey: card.sessionKey } : {}),
    });
  }

  // 1b) A board snapshot that omits a row is not proof the ticket is gone. An
  // entry already held as `missing`, or one whose failed departure left release
  // state behind, is confirmed here with a direct per-ticket read. A NOT_FOUND
  // is the store's own proof; a failed read keeps the entry (never completion).
  const snapshotStatus = new Map(params.cards.map((card) => [card.id, card.status]));
  const confirmedMissing = new Set<string>();
  const authoritativeRows = new Set<string>();
  const unreadableRows = new Set<string>();
  const probedRows: { id: string; status: string }[] = [];
  const reconciliationFailures: { id: string; reason: string }[] = [];
  const probedIds = new Set<string>();
  let probes = 0;
  for (const ticket of [...params.tracked.values()]) {
    const snapshot = snapshotStatus.get(ticket.id);
    const recentLaunch = typeof ticket.launchedAt === "number" &&
      Number.isFinite(ticket.launchedAt) &&
      params.now - ticket.launchedAt < LAUNCH_CONSISTENCY_WINDOW_MS;
    const staleOpen = snapshot === "open" && (
      ticket.confirmedInProgress === true ||
      ticket.status === "reconciliation_unreadable" ||
      !recentLaunch
    );
    const vanished = snapshot === undefined && (
      ticket.status === "missing" || ticket.status === "reconciliation_unreadable" ||
      ticket.releaseFailure !== undefined
    );
    if (!staleOpen && !vanished) continue;
    // The first bounded batch is deterministic. Kept entries processed in this
    // batch move behind the unprocessed suffix below, so persistent transport
    // failures cannot starve later candidates and no unprobed row is mislabeled
    // as an unreadable incident merely because the batch is full.
    if (probes >= MISSING_CONFIRM_LIMIT) break;
    probes += 1;
    probedIds.add(ticket.id);
    const read = await readTicketPresence(params.client, params.workspaceId!, ticket.id);
    if (read.status === "missing") {
      confirmedMissing.add(ticket.id);
      continue;
    }
    if (read.status === "unreadable") {
      unreadableRows.add(ticket.id);
      reconciliationFailures.push({ id: ticket.id, reason: `authoritative ticket read failed: ${read.reason}` });
      continue;
    }
    authoritativeRows.add(ticket.id);
    probedRows.push({ id: ticket.id, status: read.ticketStatus });
  }

  // 2) Reconcile against authoritative statuses: the ticket decides the slot.
  const reconciled = reconcileTracking(
    [...params.tracked.values()].map((ticket) => {
      const session = params.links?.get(linkKey(params.workspaceId!, ticket.id));
      return session && isInterruptedSession(session) ? { ...ticket, interrupted: true } : ticket;
    }),
    [
      ...params.cards.map((card) => ({ id: card.id, status: card.status })),
      ...probedRows,
    ],
    { confirmedMissing, authoritativeRows, unreadableRows, now: params.now },
  );
  params.tracked.clear();
  for (const ticket of reconciled.keep) params.tracked.set(ticket.id, ticket);
  const processedAndKept = [...probedIds].flatMap((id) => {
    const ticket = params.tracked.get(id);
    if (!ticket) return [];
    params.tracked.delete(id);
    return [ticket];
  });
  for (const ticket of processedAndKept) params.tracked.set(ticket.id, ticket);
  const reopenedThisPass = new Set(reconciled.depart
    .filter((entry) => entry.because === "reopened")
    .map((entry) => entry.ticket.id));

  let released = 0;
  let archived = 0;
  let archiveSkips: { id: string; reason: string }[] = [];
  const pruned: { id: string; reason: string }[] = [];
  const failed: { id: string; reason: string; attempts: number; uncertain?: boolean }[] = [];
  // A confirmed-absent ticket leaves without a release write: there is no row
  // left to clear, and retrying a write against a deleted ticket is exactly what
  // kept these entries frozen. Its pending archive goes with it.
  for (const departure of reconciled.depart) {
    if (!confirmedMissing.has(departure.ticket.id)) continue;
    params.tracked.delete(departure.ticket.id);
    params.pendingArchives?.delete(departure.ticket.id);
    pruned.push({ id: departure.ticket.id, reason: "confirmed absent from the store" });
  }
  const departures = reconciled.depart.filter((entry) => !confirmedMissing.has(entry.ticket.id));
  if (departures.length) {
    const dueDepartures = departures.filter((entry) =>
      entry.ticket.releaseRetryAt === undefined || entry.ticket.releaseRetryAt <= params.now
    );
    const deferredDepartures = departures.filter((entry) =>
      entry.ticket.releaseRetryAt !== undefined && entry.ticket.releaseRetryAt > params.now
    );
    for (const entry of deferredDepartures) params.tracked.set(entry.ticket.id, entry.ticket);
    const outcome = await releaseAndArchive(
      params.client,
      params.workspaceId,
      dueDepartures.map((entry) => {
        // Only a scheduler-owned, still-live link is ours to archive; a manual
        // launch is never adopted for cleanup.
        const linked = archivableSession(
          params.links,
          params.workspaceId!,
          entry.ticket.id,
          params.token,
        );
        const discovered = params.links?.get(linkKey(params.workspaceId!, entry.ticket.id));
        const sessionKey = params.retainDepartures?.has(entry.ticket.id) || entry.because === "reopened"
          ? undefined
          : linked?.key ?? (discovered ? undefined : entry.ticket.sessionKey);
        return {
          ticketId: entry.ticket.id,
          ...(sessionKey ? { sessionKey } : {}),
          because: entry.because,
        };
      }),
      {
        ...(params.archive?.policy ? { policy: params.archive.policy } : {}),
        log: params.archive?.log,
      },
    );
    released = outcome.released;
    archived = outcome.archived;
    archiveSkips = [...outcome.skipped];
    const releaseFailures = new Map(outcome.releaseFailed.map((entry) => [entry.id, entry.reason]));
    const archiveFailures = new Map(outcome.retry
      .filter((entry) => outcome.failed.includes(entry.ticketId))
      .map((entry) => [entry.ticketId, entry.reason]));
    for (const id of outcome.failed) {
      if (!releaseFailures.has(id)) {
        failed.push({ id, reason: `archive failed: ${archiveFailures.get(id) ?? "archive outcome unavailable"}`, attempts: 1 });
      }
    }
    for (const entry of dueDepartures) {
      const releaseFailure = releaseFailures.get(entry.ticket.id);
      if (releaseFailure) {
        failed.push({ id: entry.ticket.id, reason: `release failed: ${releaseFailure}`, attempts: 1 });
        params.tracked.set(entry.ticket.id, {
          ...entry.ticket,
          status: entry.because,
          releaseRetryAt: params.now + 60_000,
          releaseFailure,
        });
      } else {
        params.tracked.delete(entry.ticket.id);
      }
    }
    const retryIds = new Set(outcome.retry.map((entry) => entry.ticketId));
    for (const entry of outcome.retry) {
      params.pendingArchives?.set(entry.ticketId, {
        ticketId: entry.ticketId,
        token: params.token,
        sessionKey: entry.sessionKey,
        since: params.now,
        ...(entry.because ? { because: entry.because } : {}),
      });
    }
    for (const entry of dueDepartures) {
      if (!retryIds.has(entry.ticket.id)) params.pendingArchives?.delete(entry.ticket.id);
    }
  }

  // A departure whose session was still running or quiet is revisited here,
  // without a slot: the guarded archive only lands once the session has been
  // quiet for the whole window (ob-3i5.95).
  if (params.pendingArchives?.size) {
    // A departure handled above was already attempted this pass; retrying it
    // here would duplicate the report (and the Gateway call).
    const handled = new Set(reconciled.depart
      .filter((entry) => entry.ticket.releaseRetryAt === undefined || entry.ticket.releaseRetryAt <= params.now)
      .map((entry) => entry.ticket.id));
    for (const [ticketId, entry] of [...params.pendingArchives]) {
      if (entry.token !== params.token) continue;
      if (handled.has(ticketId)) continue;
      if (params.retainDepartures?.has(ticketId)) {
        params.pendingArchives.delete(ticketId);
        archiveSkips.push({ id: ticketId, reason: "retained after bounded recovery deferral" });
        continue;
      }
      const outcome = await archiveDepartedSession(
        params.client,
        params.workspaceId!,
        entry,
        {
          ...(params.archive?.policy ? { policy: params.archive.policy } : {}),
          now: () => params.now,
          log: params.archive?.log,
        },
      );
      if (outcome.status === "retry") {
        archiveSkips.push({ id: ticketId, reason: outcome.reason });
        continue;
      }
      if (outcome.status === "failed") {
        // Keep it queued: a failed patch may succeed on a later pass.
        failed.push({ id: ticketId, reason: `archive failed: ${outcome.reason}`, attempts: 1 });
        continue;
      }
      params.pendingArchives.delete(ticketId);
      if (outcome.status === "archived") archived += 1;
    }
  }

  // 3) Live reservations and launches from another instance, then the free
  // slots they leave. A reload starts with an empty tracked set and a new
  // token, so without this count it would launch a full capacity on top of the
  // sessions already running (ob-ouy). Those links are not adopted: their
  // token is not ours, so they are never archived or released here.
  const statusById = new Map(params.cards.map((card) => [card.id, card.status]));
  const destinationById = new Map(params.cards.flatMap((card) => {
    const destination = schedulerSessionDestination(
      linkedSessionFor(params.links, params.workspaceId!, card.id, "primary"),
    );
    return destination ? [[card.id, destination] as const] : [];
  }));
  const occupiedLinkedIds = new Set<string>();
  const recoveryLinkedIds = new Map<string, string>();
  for (const [ticketId, destination] of destinationById) {
    if (destination.action === "occupied") occupiedLinkedIds.add(ticketId);
    else if (destination.action === "recovery") recoveryLinkedIds.set(ticketId, destination.reason);
  }
  const otherLinks = otherSchedulerLinks(
    params.links ?? new Map(),
    params.workspaceId,
    params.token,
  ).filter((entry) => {
    if (params.tracked.has(entry.ticketId)) return false;
    const status = statusById.get(entry.ticketId);
    if (status === "in_progress") return true;
    const startedAt = Date.parse(entry.session.link.startedAt);
    return status === "open" && Number.isFinite(startedAt) &&
      params.now - startedAt < LAUNCH_CONSISTENCY_WINDOW_MS;
  });
  const heldSessionKeys = new Set(otherLinks.map((entry) => entry.session.key));
  const trackedSessionKeys = new Set([...params.tracked.values()]
    .filter((entry) => entry.status === "in_progress" && entry.sessionKey)
    .map((entry) => entry.sessionKey!));
  for (const ticketId of occupiedLinkedIds) {
    const destination = destinationById.get(ticketId)!;
    if (!trackedSessionKeys.has(destination.session.key)) heldSessionKeys.add(destination.session.key);
  }
  const heldByOtherInstances = heldSessionKeys.size;

  const live = liveReservations([...params.reservations.values()], params.now);
  params.reservations.clear();
  for (const reservation of live) params.reservations.set(reservation.id, reservation);
  const directOwner = [...params.tracked.values()].some((entry) => entry.exclusiveDirect) ||
    live.some((entry) => entry.exclusiveDirect) ||
    [...(params.links ?? new Map()).values()].some((session) =>
      session.link.schedulerMode === "exclusive-direct" &&
      session.archived !== true && !isInterruptedSession(session) &&
      (session.link.workspaceId === params.workspaceId ||
        Boolean(session.link.repository && params.cards.some((card) => card.repository === session.link.repository)))
    );
  const activeNoCheckoutIds = new Set<string>();
  for (const entry of params.tracked.values()) {
    if (entry.status === "in_progress" && entry.noCheckout) activeNoCheckoutIds.add(entry.id);
  }
  for (const reservation of live) {
    if (reservation.noCheckout) activeNoCheckoutIds.add(reservation.id);
  }
  for (const session of (params.links ?? new Map()).values()) {
    if (session.archived === true || isInterruptedSession(session) ||
        session.link.schedulerMode !== "no-checkout") continue;
    const status = statusById.get(session.link.ticketId);
    const startedAt = Date.parse(session.link.startedAt);
    if (status === "in_progress" || (status === "open" && Number.isFinite(startedAt) &&
        params.now - startedAt < LAUNCH_CONSISTENCY_WINDOW_MS)) {
      activeNoCheckoutIds.add(session.link.ticketId);
    }
  }
  for (const ticketId of occupiedLinkedIds) {
    const destination = destinationById.get(ticketId)!;
    if (destination.session.link.schedulerMode === "no-checkout") activeNoCheckoutIds.add(ticketId);
  }
  const effectiveCapacity = directOwner ? 1 : params.capacity;
  const slots = directOwner ? 0 : freeSlots({
    capacity: effectiveCapacity,
    tracking: { keep: [...params.tracked.values()] },
    reservations: [...params.reservations.values()],
    now: params.now,
    heldByOtherInstances,
  });
  // The automatic loop is bounded by capacity; a one-shot call may ask for a
  // single launch without changing what "eligible" means.
  const requestedMax = params.maxLaunches;
  const limit = requestedMax === undefined || !Number.isFinite(requestedMax)
    ? Number.POSITIVE_INFINITY
    : Math.max(0, Math.floor(requestedMax));

  const scope = captureScope(params.boardFilter);
  const rows: RankingRow[] = params.cards.map((card) => ({
    id: card.id,
    status: card.status,
    priority: card.priorityValue ?? 2,
    createdAt: card.createdAt,
    ...(card.closedAt !== undefined ? { closedAt: card.closedAt } : {}),
    ...(card.dependencies ? { dependencies: card.dependencies } : {}),
    ...(card.type ? { type: card.type } : {}),
    ...(card.agentId ? { assignee: card.agentId } : {}),
    ...(card.boardId ? { boardId: card.boardId } : {}),
    ...(card.parentId ? { parentId: card.parentId } : {}),
    ...(card.manualOnly === true ? { manualOnly: true } : {}),
    ...(card.repository ? { repository: card.repository } : {}),
    ...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
    ...(card.worktree !== undefined ? { worktree: card.worktree } : {}),
    ...(card.worktreeBranch !== undefined ? { worktreeBranch: card.worktreeBranch } : {}),
    ...(card.integrationOverride !== undefined ? { integrationOverride: card.integrationOverride } : {}),
    ...(card.integrationChoiceError !== undefined ? { integrationChoiceError: card.integrationChoiceError } : {}),
    ...(card.requirementError !== undefined ? { requirementError: card.requirementError } : {}),
    hasCodeEvidence: card.hasCodeEvidence ?? Boolean(
      card.delivery?.repositoryId || card.delivery?.repositoryRoot || card.delivery?.worktreePath ||
      card.delivery?.implementationSha || card.delivery?.headSha || card.delivery?.publication ||
      card.delivery?.integration
    ),
  }));
  const ranking = rankCandidates({
    rows,
    scope,
    excluded: [
      ...params.tracked.keys(),
      ...params.reservations.keys(),
      ...reopenedThisPass,
      ...(params.excluded ?? []),
      ...occupiedLinkedIds,
      ...recoveryLinkedIds.keys(),
    ],
    knownAgentIds: params.knownAgentIds,
    worktreePolicy: params.workspace?.policy.mode,
    concurrency: effectiveSchedulerConcurrency(params.capacity, limit),
    selectionMode: "isolated",
    activeNoCheckout: activeNoCheckoutIds.size,
    noCheckoutMaxConcurrent: params.noCheckoutMaxConcurrent,
    parked: params.parked,
    now: params.now,
    readiness:
      params.readyIds === undefined
        ? {
            kind: "unavailable",
            ...(params.readyError ? { reason: params.readyError } : {}),
          }
        : { kind: "available", ids: new Set(params.readyIds) },
  });
  let skipped = ranking.rejections
    .filter(
      (entry) =>
        entry.reason === "assignee is not a Gateway agent" ||
        entry.reason === "marked manual-only" ||
        entry.reason === "repository missing" ||
        entry.reason === NO_ISOLATED_CHECKOUT_REASON ||
        entry.reason === NO_CHECKOUT_CAPACITY_REASON ||
        entry.reason === "managed worktree reservation is parked" ||
        entry.reason === "managed worktree requires repository" ||
        entry.reason === "legacy checkout metadata" ||
        entry.reason === "delivery requirement conflict" ||
        entry.reason === "code evidence present" ||
        entry.reason === "unassigned",
    )
    .map((entry) => ({ id: entry.id, reason: entry.reason }));
  skipped = [
    ...skipped,
    ...[...recoveryLinkedIds].map(([id, reason]) => ({ id, reason })),
  ];
  if (reconciliationFailures.length) skipped = [...skipped, ...reconciliationFailures];
  const closable = ranking.closable.map((entry) => ({ id: entry.id, reason: entry.reason }));
  const ranked = ranking.choices.map((choice) => ({ id: choice.id, reason: choice.reason }));

  if (ranking.readiness === "unavailable") {
    // Status and dependency counts are not readiness: stop and report instead
    // of selecting from a set this pass could not read.
    return {
      launched: [],
      failed,
      released,
      archived,
      tracked: [...params.tracked.values()],
      heldByOtherInstances,
      slots,
      effectiveCapacity,
      selected: 0,
      state: "error",
      reason: `readiness unavailable: ${ranking.readinessReason ?? "the ready set could not be read"}`,
      skipped,
      ...(closable.length ? { closable } : {}),
    };
  }

  const launchBudget = Math.min(slots, limit);
  let launchRanking = ranking;
  let exclusiveDirect = false;
  if (!ranking.choices.length && launchBudget > 0 && params.maxLaunches !== 0) {
    const liveLinks = [...(params.links ?? new Map()).values()]
      .filter((session) => session.archived !== true && !isInterruptedSession(session));
    const hasWorkspaceCompetition =
      params.tracked.size > 0 ||
      params.reservations.size > 0 ||
      heldByOtherInstances > 0 ||
      liveLinks.some((session) => session.link.workspaceId === params.workspaceId) ||
      params.cards.some((card) =>
        card.status === "in_progress" || card.status === "in_review" || card.status === "ready_to_integrate"
      );
    const directRanking = rankCandidates({
      rows,
      scope,
      excluded: [
        ...params.tracked.keys(),
        ...params.reservations.keys(),
        ...reopenedThisPass,
        ...(params.excluded ?? []),
        ...occupiedLinkedIds,
        ...recoveryLinkedIds.keys(),
      ],
      knownAgentIds: params.knownAgentIds,
      worktreePolicy: params.workspace?.policy.mode,
      concurrency: 1,
      selectionMode: "exclusive-direct",
      parked: params.parked,
      now: params.now,
      readiness:
        params.readyIds === undefined
          ? { kind: "unavailable", ...(params.readyError ? { reason: params.readyError } : {}) }
          : { kind: "available", ids: new Set(params.readyIds) },
    });
    if (directRanking.choices.length) {
      const directCard = params.cards.find((card) => card.id === directRanking.choices[0]!.id);
      const crossWorkspaceOwner = Boolean(directCard?.repository && liveLinks.some((session) =>
        session.link.schedulerMode === "exclusive-direct" &&
        session.link.repository === directCard.repository
      ));
      if (!hasWorkspaceCompetition && !crossWorkspaceOwner) {
        launchRanking = directRanking;
        exclusiveDirect = true;
        skipped = skipped.filter((entry) => entry.id !== directCard?.id);
      }
    }
  }
  // Eligible work the pass could select for this capacity, not what it managed
  // to launch: status.pending reports this count so the automation sees queued
  // work instead of a hardcoded zero.
  const selected = Math.min(exclusiveDirect ? 1 : launchBudget, launchRanking.choices.length);

  const launched: LaunchRecord[] = [];
  let occupied = 0;
  for (const { id } of launchRanking.choices) {
    if (occupied >= (exclusiveDirect ? 1 : launchBudget)) break;
    const card = params.cards.find((entry) => entry.id === id);
    if (!card?.agentId) continue;
    const classification = classifyTicketExecution({
      repository: card.repository,
      worktreeMode: card.worktreeMode,
      worktree: card.worktree,
      worktreeBranch: card.worktreeBranch,
      integrationOverride: card.integrationOverride,
      integrationChoiceError: card.integrationChoiceError,
      requirementError: card.requirementError,
      hasCodeEvidence: card.hasCodeEvidence ?? Boolean(
        card.delivery?.repositoryId || card.delivery?.repositoryRoot || card.delivery?.worktreePath ||
        card.delivery?.implementationSha || card.delivery?.headSha || card.delivery?.publication ||
        card.delivery?.integration
      ),
    }, { worktreePolicy: params.workspace?.policy.mode });
    const noCheckout = !exclusiveDirect && classification.ok && classification.mode === "no-checkout";
    params.reservations.set(id, {
      id,
      token: params.token,
      expiresAt: params.now + (params.reservationMs ?? 120_000),
      ...(noCheckout ? { noCheckout: true } : {}),
      ...(exclusiveDirect ? {
        exclusiveDirect: true,
        ...(card.repository ? { repository: card.repository } : {}),
      } : {}),
    });
    const fenceExclusive = async (): Promise<void> => {
      if (!exclusiveDirect) return;
      const competingLinks = params.refreshLinks ? [...(await params.refreshLinks()).values()].filter((session) =>
        session.archived !== true && !isInterruptedSession(session)
      ) : [];
      const reservationRace = [...params.reservations.values()].some((entry) => entry.id !== id);
      const linkRace = competingLinks.some((session) =>
        session.link.workspaceId === params.workspaceId ||
        (session.link.schedulerMode === "exclusive-direct" &&
          session.link.repository === card.repository)
      );
      if (reservationRace || linkRace) {
        throw Object.assign(
          new Error("exclusive-direct fence lost to concurrent scheduler ownership"),
          { code: "EXCLUSIVE_DIRECT_RACE" },
        );
      }
    };
    const result = await launchTicket(
      {
        client: params.client,
        workspaceId: params.workspaceId,
        token: params.token,
        ...(params.group ? { group: params.group } : {}),
        ...(params.dispatchPhase ? { dispatchPhase: params.dispatchPhase } : {}),
        ...(exclusiveDirect ? { afterClaim: fenceExclusive } : {}),
      },
      {
        id,
        title: card.title,
        assignee: card.agentId,
        ...(card.worktree ? { worktree: card.worktree } : {}),
        ...(card.worktreeBranch ? { worktreeBranch: card.worktreeBranch } : {}),
        ...(card.repository ? { repository: card.repository } : {}),
        ...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
        ...(card.worktreeBaseRef ? { worktreeBaseRef: card.worktreeBaseRef } : {}),
        ...(card.worktreeName ? { worktreeName: card.worktreeName } : {}),
        ...(card.workdir ? { workdir: card.workdir } : {}),
        ...(exclusiveDirect ? { exclusiveDirect: true } : {}),
        ...(noCheckout ? { noCheckout: true } : {}),
      },
      { attempts: 3, baseDelayMs: 30_000 },
    );
    params.reservations.delete(id);
    if (result.ok) {
      occupied += 1;
      const choiceReason = launchRanking.choices.find((choice) => choice.id === id)?.reason;
      const record: LaunchRecord = {
        id,
        token: params.token,
        ...(choiceReason ? { reason: choiceReason } : {}),
        ...(result.sessionKey ? { sessionKey: result.sessionKey } : {}),
        ...(result.resolution ? { resolution: result.resolution } : {}),
        ...(result.exclusiveDirect ? { exclusiveDirect: true } : {}),
        ...(result.noCheckout ? { noCheckout: true } : {}),
      };
      launched.push(record);
      params.tracked.set(id, {
        id,
        token: params.token,
        status: "in_progress",
        launchedAt: params.now,
        ...(result.sessionKey ? { sessionKey: result.sessionKey } : {}),
        ...(result.exclusiveDirect ? {
          exclusiveDirect: true,
          ...(card.repository ? { repository: card.repository } : {}),
        } : result.noCheckout ? { noCheckout: true } : {}),
      });
    } else {
      if (result.ownerConflict && params.parked) {
        params.parked.set(id, {
          ticketId: id,
          worktreeName: result.ownerConflict.worktreeName,
          ownerKind: result.ownerConflict.ownerKind,
          ownerId: result.ownerConflict.ownerId,
          reason: result.reason,
          parkedAt: new Date(params.now).toISOString(),
        });
      }
      // An ambiguous launch may already occupy capacity.
      if (result.uncertain) occupied += 1;
      if ((exclusiveDirect || noCheckout) && result.uncertain) {
        params.tracked.set(id, {
          id,
          token: params.token,
          status: "in_progress",
          launchedAt: params.now,
          ...(result.sessionKey ? { sessionKey: result.sessionKey } : {}),
          ...(exclusiveDirect ? { exclusiveDirect: true } : {}),
          ...(noCheckout ? { noCheckout: true } : {}),
          ...(card.repository ? { repository: card.repository } : {}),
        });
      }
      failed.push({
        id,
        reason: requestedMax === undefined && result.phase ? `${result.phase} failed: ${result.reason}` : result.reason,
        attempts: 1,
        ...(result.uncertain ? { uncertain: true } : {}),
      });
    }
  }

  const exclusiveEpisodeActive = directOwner || [...params.tracked.values()].some((entry) => entry.exclusiveDirect) ||
    launched.some((entry) => entry.exclusiveDirect) ||
    [...params.reservations.values()].some((entry) => entry.exclusiveDirect);
  const collisions = sharedSessionCapacityCollisions({ keep: [...params.tracked.values()] });
  const launchedById = new Map(launched.map((entry) => [entry.id, entry]));
  const failedById = new Map(failed.map((entry) => [entry.id, entry]));
  const admissions: SchedulerAdmissionStatus[] = [
    ...[...recoveryLinkedIds].map(([id, reason]) => ({
      id,
      state: "recovery_blocked" as const,
      reason,
    })),
    ...[...occupiedLinkedIds].map((id) => ({
      id,
      state: "active" as const,
      reason: "retained primary session has an active run",
      sessionKey: destinationById.get(id)!.session.key,
    })),
  ];
  for (const [index, choice] of launchRanking.choices.entries()) {
    const launch = launchedById.get(choice.id);
    const failure = failedById.get(choice.id);
    if (launch) {
      admissions.push({
        id: choice.id,
        state: launch.resolution === "resumed" || launch.resolution === "restored"
          ? "resuming" as const
          : "admitted" as const,
        reason: choice.reason,
        ...(launch.sessionKey ? { sessionKey: launch.sessionKey } : {}),
      });
    } else if (failure) {
      admissions.push({ id: choice.id, state: "recovery_blocked", reason: failure.reason });
    } else if (index >= launchBudget) {
      admissions.push({
        id: choice.id,
        state: "waiting_for_capacity",
        reason: "selected after the available scheduler capacity",
      });
    }
  }
  return {
    launched,
    failed,
    released,
    archived,
    heldByOtherInstances,
    tracked: [...params.tracked.values()],
    slots: exclusiveEpisodeActive ? 0 : slots,
    effectiveCapacity: exclusiveEpisodeActive ? 1 : effectiveCapacity,
    selected,
    ...(exclusiveEpisodeActive ? { exclusiveDirect: true } : {}),
    interrupted: reconciled.interrupted.map((ticket) => ticket.id),
    state: launched.length || params.tracked.size ? "playing" : "exhausted",
    skipped,
    archiveSkips,
    ...(pruned.length ? { pruned } : {}),
    missingConfirmed: confirmedMissing.size,
    reconciliationUnreadable: reconciliationFailures.length,
    ...(reconciliationFailures.length ? { reconciliationFailures } : {}),
    ...(collisions.length ? { sharedSessionCollisions: collisions } : {}),
    ...(launchRanking.choices.length
      ? { ranked: launchRanking.choices.map((choice) => ({ id: choice.id, reason: choice.reason })) }
      : ranked.length ? { ranked } : {}),
    ...(admissions.length ? { admissions } : {}),
    ...(params.parked?.size ? { parked: [...params.parked.values()] } : {}),
    ...(closable.length ? { closable } : {}),
    reason: launched.length
      ? `launched ${launched.length}: ${launchRanking.choices[0]?.reason ?? "no reason"}${exclusiveEpisodeActive ? " (exclusive direct)" : ""}`
      : failed.length
        ? failed.map((entry) => `${entry.id}: ${entry.reason}`).join("; ")
        : heldByOtherInstances
          ? `capacity held by ${heldByOtherInstances} scheduler session(s) from another page instance`
          : reconciled.interrupted.length
            ? `interrupted: ${reconciled.interrupted.map((ticket) => ticket.id).join(", ")}; resume manually`
            : archiveSkips.length
              ? `archive skipped: ${archiveSkips.map((entry) => `${entry.id}: ${entry.reason}`).join("; ")}`
              : ranking.choices.length
          ? "waiting for a slot"
          : skipped.length
            ? skipped.map((entry) => `${entry.id}: ${entry.reason}`).join("; ")
            : closable.length
              ? `no eligible ticket; close ${closable.map((entry) => entry.id).join(", ")}`
              : "no eligible ticket",
  };
}
