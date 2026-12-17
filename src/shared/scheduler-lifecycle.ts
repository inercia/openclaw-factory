/**
 * Scheduler lifecycle, ticket-driven (ob-3i5.26.7).
 *
 * The ticket is the source of truth. A slot is held by an owned ticket in
 * in_progress with a durable session link, and it is freed when that ticket's own
 * status leaves in_progress, or explicit interruption stops its execution.
 * Idle, missing, or ended turns never prove completion. Interruption preserves
 * the ticket and its session and never authorizes automatic retry.
 *
 * Ownership and capacity live here; selection does not. Which leaf is next is
 * decided once in src/shared/scheduler-ranking.ts, so the automatic pass, Next
 * and the backend orders read cannot develop different opinions.
 *
 * A launch reservation covers the window between "we decided" and "the ticket is
 * in_progress with a link". It holds a slot without pretending to be tracked
 * work, so a crash there cannot dispatch the same ticket twice.
 */

import type { StoreProjectionIdentity } from "./store-projection.ts";

export type TicketStatus = "open" | "in_progress" | "closed" | "blocked" | "deferred" | string;

/** Stable identity of the board snapshot used for a scheduler decision. */
export interface SchedulerSnapshotIdentity extends StoreProjectionIdentity {}

/** A ticket this scheduler owns, remembered across passes. */
export interface TrackedTicket {
  readonly id: string;
  readonly token: string;
  /** Ticket status the last time it was read. */
  readonly status: TicketStatus;
  readonly sessionKey?: string;
  /** This tracked launch owns the configured primary repository exclusively. */
  readonly exclusiveDirect?: boolean;
  /** This live ticket consumes the scheduler's dedicated no-checkout cap. */
  readonly noCheckout?: boolean;
  /** Canonical repository identity for cross-workspace fencing. */
  readonly repository?: string;
  /** Time the scheduler accepted the launch, used only for bounded snapshot lag. */
  readonly launchedAt?: number;
  /**
   * True once a read has actually seen this ticket in_progress after our launch.
   * A board snapshot can lag behind the status write we just made, so an
   * `open` row observed before that confirmation is stale data, not a reopen.
   */
  readonly confirmedInProgress?: boolean;
  readonly interrupted?: boolean;
  /** A failed ownership clear is retried later, not once on every pass. */
  readonly releaseRetryAt?: number;
  readonly releaseFailure?: string;
}

/** The authoritative status of a ticket, read from the store. */
export interface TicketRow {
  readonly id: string;
  readonly status: TicketStatus;
}

export type DepartureReason = "closed" | "blocked" | "deferred" | "reopened" | "missing";

export interface Departure {
  readonly ticket: TrackedTicket;
  readonly because: DepartureReason;
}

export interface TrackingResult {
  /** Still owned work. Only an in_progress entry consumes an implementation slot. */
  readonly keep: readonly TrackedTicket[];
  /** Verified completion: the implementation session may now follow cleanup policy. */
  readonly depart: readonly Departure[];
  /** Explicit cancellations retain ticket status and never enter retry/cleanup. */
  readonly interrupted: readonly TrackedTicket[];
}

export interface ReconcileOptions {
  /**
   * Ids whose absence a per-ticket read has confirmed this pass. Only this
   * authoritative answer turns a vanished board row into a departure; the
   * omission alone never does.
   */
  readonly confirmedMissing?: ReadonlySet<string>;
  /**
   * Ids whose row came from a direct per-ticket read rather than the board
   * snapshot. An authoritative `open` is a real reopen, not a stale pre-launch
   * row, so it must not hold an implementation slot.
   */
  readonly authoritativeRows?: ReadonlySet<string>;
  /** Wall clock for the bounded post-launch consistency window. */
  readonly now?: number;
  /** Rows whose authoritative read failed; these never retain implementation capacity. */
  readonly unreadableRows?: ReadonlySet<string>;
}

/**
 * A successful scheduler write may race the next board snapshot. Protect only
 * that short consistency window; legacy entries without this provenance are
 * reconciled immediately instead of reserving capacity forever.
 */
export const LAUNCH_CONSISTENCY_WINDOW_MS = 30_000;

/** The status a failed departure left behind, if it is a departure reason. */
function departureReasonOf(ticket: TrackedTicket): DepartureReason {
  const status = ticket.status;
  return status === "closed" ||
    status === "blocked" ||
    status === "deferred" ||
    status === "reopened" ||
    status === "missing"
    ? status
    : "missing";
}

/**
 * Reconciles the remembered set with the store. It reads every row it is given,
 * not only the in_progress ones, because a ticket that just closed is exactly the
 * row a "current in_progress" filter would lose.
 */
export function reconcileTracking(
  tracked: readonly TrackedTicket[],
  rows: readonly TicketRow[],
  options: ReconcileOptions = {},
): TrackingResult {
  const status = new Map(rows.map((row) => [row.id, row.status]));
  const keep: TrackedTicket[] = [];
  const depart: Departure[] = [];
  const interrupted: TrackedTicket[] = [];
  for (const ticket of tracked) {
    const current = status.get(ticket.id);
    if (ticket.interrupted && (current === "in_progress" || current === "open")) {
      interrupted.push(ticket);
      continue;
    }
    if (current === "in_progress") {
      keep.push({ ...ticket, status: "in_progress", confirmedInProgress: true });
      continue;
    }
    if (current === "open" && options.authoritativeRows?.has(ticket.id) === true) {
      depart.push({ ticket, because: "reopened" });
      continue;
    }
    if (options.unreadableRows?.has(ticket.id)) {
      keep.push({ ...ticket, status: "reconciliation_unreadable" });
      continue;
    }
    // The board can still serve the pre-launch row for a while. Until a read
    // has shown the ticket in_progress, an `open` row is not evidence of a
    // reopen and must not free the slot the launch just took.
    if (
      current === "open" &&
      ticket.confirmedInProgress !== true &&
      typeof ticket.launchedAt === "number" &&
      Number.isFinite(ticket.launchedAt) &&
      (options.now ?? Date.now()) - ticket.launchedAt < LAUNCH_CONSISTENCY_WINDOW_MS
    ) {
      keep.push({ ...ticket, status: "in_progress" });
      continue;
    }
    if (current === "closed") {
      depart.push({ ticket, because: "closed" });
      continue;
    }
    // A per-ticket read answered NOT_FOUND: the store itself says the row is
    // gone, so the entry leaves with its stale release state.
    if (current === undefined && options.confirmedMissing?.has(ticket.id)) {
      depart.push({ ticket, because: "missing" });
      continue;
    }
    // A stored release failure means the departure was already decided and only
    // the ownership clear failed. While the store still reports the ticket, the
    // departure path must be re-entered so that retry stays reachable; otherwise
    // the entry freezes as `missing` and the retry never runs again. An absent
    // row is decided by the absence probe instead, not by this branch.
    if (ticket.releaseFailure !== undefined && current !== undefined && current !== "open") {
      depart.push({
        ticket,
        because: current === "blocked" || current === "deferred" ? current : departureReasonOf(ticket),
      });
      continue;
    }
    // Delivery WIP, blocked/deferred work and a reopened ticket are unfinished.
    // Keep the primary session/link and phase identity recoverable without
    // charging the implementation capacity. A missing row is also not proof of
    // completion: retain ownership until an authoritative read proves absence.
    keep.push({
      ...ticket,
      status: current ?? "missing",
      ...(ticket.confirmedInProgress ? { confirmedInProgress: true } : {}),
    });
  }
  return { keep, depart, interrupted };
}

/** A slot held by a launch that has not produced a linked in_progress ticket yet. */
export interface LaunchReservation {
  readonly id: string;
  readonly token: string;
  readonly expiresAt: number;
  readonly exclusiveDirect?: boolean;
  readonly noCheckout?: boolean;
  readonly repository?: string;
}

/**
 * Live reservations only. A reservation that expired is not a slot: the ticket can
 * be selected again, which is what stops a crashed launch from blocking work
 * forever while still preventing an immediate double dispatch.
 */
export function liveReservations(
  reservations: readonly LaunchReservation[],
  now: number,
): LaunchReservation[] {
  return reservations.filter((reservation) => reservation.expiresAt > now);
}

/**
 * Slots taken by tracked factory, unexpired reservations, and live launches from
 * other scheduler instances. Those launches are not ours to track or clean up,
 * but they are concurrent work and must bound capacity (ob-ouy).
 */
export function usedSlots(
  tracking: Pick<TrackingResult, "keep">,
  reservations: readonly LaunchReservation[],
  now: number,
  heldByOtherInstances = 0,
): number {
  const other = Number.isFinite(heldByOtherInstances)
    ? Math.max(0, Math.floor(heldByOtherInstances))
    : 0;
  const implementation = trackedInProgressCount(tracking.keep);
  return implementation + liveReservations(reservations, now).length + other;
}

/** Count scheduler-owned authoritative in_progress tickets, not retained identity. */
export function trackedInProgressCount(tracking: readonly TrackedTicket[]): number {
  const occupiedSessions = new Set<string>();
  let implementation = 0;
  for (const ticket of tracking) {
    if (ticket.status !== "in_progress") continue;
    if (ticket.sessionKey) {
      if (occupiedSessions.has(ticket.sessionKey)) continue;
      occupiedSessions.add(ticket.sessionKey);
    }
    implementation += 1;
  }
  return implementation;
}

/** Separate retained bookkeeping from confirmed and reserved active work. */
export function trackedProjectionCounts(tracking: readonly TrackedTicket[]): {
  readonly confirmed: number;
  readonly unconfirmed: number;
  readonly stale: number;
} {
  let confirmed = 0;
  let unconfirmed = 0;
  let stale = 0;
  for (const ticket of tracking) {
    if (ticket.status !== "in_progress") stale += 1;
    else if (ticket.confirmedInProgress === true) confirmed += 1;
    else unconfirmed += 1;
  }
  return { confirmed, unconfirmed, stale };
}

/** A shared live session cannot consume one scheduler slot per legacy ticket. */
export function sharedSessionCapacityCollisions(
  tracking: Pick<TrackingResult, "keep">,
): readonly { readonly sessionKey: string; readonly ticketIds: readonly string[] }[] {
  const sessions = new Map<string, string[]>();
  for (const ticket of tracking.keep) {
    if (ticket.status !== "in_progress" || !ticket.sessionKey) continue;
    const ticketIds = sessions.get(ticket.sessionKey) ?? [];
    ticketIds.push(ticket.id);
    sessions.set(ticket.sessionKey, ticketIds);
  }
  return [...sessions]
    .filter(([, ticketIds]) => new Set(ticketIds).size > 1)
    .map(([sessionKey, ticketIds]) => ({ sessionKey, ticketIds: [...new Set(ticketIds)].sort() }));
}

export function freeSlots(input: {
  readonly capacity: number;
  readonly tracking: Pick<TrackingResult, "keep">;
  readonly reservations: readonly LaunchReservation[];
  readonly now: number;
  /** Live scheduler links from another instance, counted but never adopted. */
  readonly heldByOtherInstances?: number;
}): number {
  const capacity = Number.isFinite(input.capacity) ? Math.max(0, Math.floor(input.capacity)) : 0;
  return Math.max(
    0,
    capacity - usedSlots(input.tracking, input.reservations, input.now, input.heldByOtherInstances),
  );
}

export interface SelectionScope {
  readonly boardFilter: string;
  readonly allBoards: boolean;
}

const ALL_BOARDS = "__all__";

export function captureScope(boardFilter: string): SelectionScope {
  const normalized = boardFilter.trim();
  return normalized === "" || normalized === ALL_BOARDS
    ? { boardFilter: ALL_BOARDS, allBoards: true }
    : { boardFilter: normalized, allBoards: false };
}

/**
 * Sessions worth archiving after a departure. Archiving is an effect, not a
 * capacity decision: the slot is already free, so a failure here is reported and
 * never blocks the refill.
 */
export function archiveAfterDeparture(departures: readonly Departure[]): {
  readonly ticketId: string;
  readonly sessionKey: string;
}[] {
  return departures.flatMap((departure) =>
    departure.ticket.sessionKey ? [{ ticketId: departure.ticket.id, sessionKey: departure.ticket.sessionKey }] : [],
  );
}
