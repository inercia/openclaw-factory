/**
 * ticket: the manual cleanup of ticket-linked sessions (ob-3i5.72).
 *
 * This is the user-triggered counterpart of scripts/session-sweep.ts. It walks
 * every session carrying a `factory/ticket` link for one workspace, resolves the
 * ticket, and applies one rule:
 *
 * - the ticket is gone (resolved, not merely unreadable): delete the session;
 * - active code work: preserve its session; otherwise archive existing work;
 * - anything unknown, or a session with an active run: skip and report it.
 *
 * The only branch that deletes is the gone branch. The automatic sweep keeps its own idle/blocked/grace policy
 * and is not changed here.
 *
 * Everything in this module is pure or injected so the decision matrix and the
 * failure handling are testable without a Gateway or a DOM.
 */

import type {
  LinkedSession,
  UnknownSessionRow,
} from "./session-link.ts";

/** What the store said about one ticket. */
export type TicketResolution =
  | { readonly state: "gone" }
  | { readonly state: "exists"; readonly status?: string; readonly codeWork?: boolean }
  | { readonly state: "unknown"; readonly reason: string };

export type SessionCleanupAction = "delete" | "archive" | "skip";

export type SessionCleanupReason =
  | { readonly code: "ticket-gone" }
  | { readonly code: "ticket-exists"; readonly status?: string }
  | { readonly code: "ticket-unknown"; readonly detail: string }
  | { readonly code: "active-run" }
  | { readonly code: "run-unknown" }
  | { readonly code: "session-id-unknown" }
  | { readonly code: "already-archived" };

export interface SessionCleanupItem {
  readonly key: string;
  /** Present for every action this module can actually perform. */
  readonly sessionId?: string;
  /** Fence: the session must not have changed between the scan and the action. */
  readonly lifecycleRevision?: string;
  readonly ticketId: string;
  readonly action: SessionCleanupAction;
  readonly reason: SessionCleanupReason;
}

export interface SessionCleanupCounts {
  readonly delete: number;
  readonly archive: number;
  readonly skip: number;
}

export interface SessionCleanupPlan {
  readonly workspaceId: string;
  readonly items: readonly SessionCleanupItem[];
  readonly counts: SessionCleanupCounts;
  /** Rows the scan could not classify; they are never part of an action. */
  readonly unknownRows: readonly UnknownSessionRow[];
}

export interface SessionCleanupDecisionInput {
  readonly session: Pick<
    LinkedSession,
    "sessionId" | "archived" | "hasActiveRun" | "status"
  >;
  readonly ticket: TicketResolution;
}

export interface SessionCleanupDecision {
  readonly action: SessionCleanupAction;
  readonly reason: SessionCleanupReason;
}

/**
 * One decision per linked session.
 *
 * A run state is only quiet on an explicit `hasActiveRun: false`; a missing
 * flag is unknown, and unknown never becomes an archive or a deletion. The same
 * conservatism applies to the session id: without it the caller cannot fence
 * the delete against a reused key, so the row is skipped instead.
 */
export function decideSessionCleanup(
  input: SessionCleanupDecisionInput,
): SessionCleanupDecision {
  const { session, ticket } = input;
  if (
    session.hasActiveRun === true ||
    session.status === "queued" ||
    session.status === "running"
  ) {
    return { action: "skip", reason: { code: "active-run" } };
  }
  if (session.hasActiveRun !== false) {
    return { action: "skip", reason: { code: "run-unknown" } };
  }
  if (ticket.state === "unknown") {
    return {
      action: "skip",
      reason: { code: "ticket-unknown", detail: ticket.reason },
    };
  }
  if (!session.sessionId) {
    return { action: "skip", reason: { code: "session-id-unknown" } };
  }
  if (ticket.state === "gone") {
    return { action: "delete", reason: { code: "ticket-gone" } };
  }
  if (ticket.codeWork && ticket.status !== "closed") {
    return { action: "skip", reason: { code: "ticket-unknown", detail: "Active code work retains its primary session and checkout." } };
  }
  if (session.archived === true) {
    return { action: "skip", reason: { code: "already-archived" } };
  }
  return {
    action: "archive",
    reason: {
      code: "ticket-exists",
      ...(ticket.status ? { status: ticket.status } : {}),
    },
  };
}

export interface PlanSessionCleanupInput {
  readonly workspaceId: string;
  readonly sessions: readonly LinkedSession[];
  readonly unknownRows?: readonly UnknownSessionRow[];
  readonly resolveTicket: (
    workspaceId: string,
    ticketId: string,
  ) => Promise<TicketResolution>;
}

/**
 * Builds the plan the confirmation shows.
 *
 * Only links whose workspace identity matches this board are considered. A ticket
 * is resolved once per id, and a failed read stays unknown instead of aborting
 * the whole scan or becoming an archive.
 */
export async function planSessionCleanup(
  input: PlanSessionCleanupInput,
): Promise<SessionCleanupPlan> {
  const inScope = input.sessions.filter(
    (session) => session.link.workspaceId === input.workspaceId,
  );
  const factory = new Map<string, TicketResolution>();
  for (const session of inScope) {
    const ticketId = session.link.ticketId;
    if (factory.has(ticketId)) continue;
    try {
      factory.set(ticketId, await input.resolveTicket(input.workspaceId, ticketId));
    } catch (error) {
      factory.set(ticketId, {
        state: "unknown",
        reason: error instanceof Error && error.message ? error.message : "read failed",
      });
    }
  }

  const items: SessionCleanupItem[] = inScope.map((session) => {
    const ticket = factory.get(session.link.ticketId) ?? {
      state: "unknown" as const,
      reason: "ticket was not resolved",
    };
    const decision = decideSessionCleanup({ session, ticket });
    return {
      key: session.key,
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      ...(session.lifecycleRevision
        ? { lifecycleRevision: session.lifecycleRevision }
        : {}),
      ticketId: session.link.ticketId,
      action: decision.action,
      reason: decision.reason,
    };
  });

  return {
    workspaceId: input.workspaceId,
    items,
    counts: countActions(items),
    unknownRows: input.unknownRows ?? [],
  };
}

export function countActions(
  items: readonly SessionCleanupItem[],
): SessionCleanupCounts {
  return items.reduce<SessionCleanupCounts>(
    (counts, item) => ({
      delete: counts.delete + (item.action === "delete" ? 1 : 0),
      archive: counts.archive + (item.action === "archive" ? 1 : 0),
      skip: counts.skip + (item.action === "skip" ? 1 : 0),
    }),
    { delete: 0, archive: 0, skip: 0 },
  );
}

export interface SessionCleanupFailure {
  readonly key: string;
  readonly ticketId: string;
  readonly action: "delete" | "archive";
  readonly reason: string;
}

export interface SessionCleanupOutcome {
  readonly deleted: number;
  readonly archived: number;
  readonly skipped: number;
  readonly failed: readonly SessionCleanupFailure[];
  readonly unknownRows: readonly UnknownSessionRow[];
}

export interface SessionCleanupHandlers {
  readonly delete: (item: SessionCleanupItem) => Promise<unknown>;
  readonly archive: (item: SessionCleanupItem) => Promise<unknown>;
}

/**
 * Applies the plan sequentially. A failure is recorded and the next item still
 * runs, so one broken session never hides the rest of the outcome.
 */
export async function runSessionCleanup(
  plan: SessionCleanupPlan,
  handlers: SessionCleanupHandlers,
): Promise<SessionCleanupOutcome> {
  let deleted = 0;
  let archived = 0;
  let skipped = 0;
  const failed: SessionCleanupFailure[] = [];
  for (const item of plan.items) {
    if (item.action === "skip") {
      skipped += 1;
      continue;
    }
    try {
      if (item.action === "delete") {
        await handlers.delete(item);
        deleted += 1;
      } else {
        await handlers.archive(item);
        archived += 1;
      }
    } catch (error) {
      failed.push({
        key: item.key,
        ticketId: item.ticketId,
        action: item.action,
        reason:
          error instanceof Error && error.message ? error.message : `${item.action} failed`,
      });
    }
  }
  return {
    deleted,
    archived,
    skipped,
    failed,
    unknownRows: plan.unknownRows,
  };
}

export interface SessionCleanupCapability {
  readonly canWrite: boolean;
  readonly canAdmin: boolean;
}

/**
 * The capability preflight, before anything changes.
 *
 * `sessions.delete` needs `operator.admin`; archiving uses `sessions.patch`,
 * which needs `operator.write`. A plan that needs neither never asks.
 */
export function cleanupCapabilityError(
  plan: SessionCleanupPlan,
  capability: SessionCleanupCapability,
): "delete" | "archive" | null {
  if (plan.counts.delete > 0 && !capability.canAdmin) return "delete";
  if (plan.counts.archive > 0 && !(capability.canWrite || capability.canAdmin)) {
    return "archive";
  }
  return null;
}

/**
 * Maps the issue read to a resolved ticket. A payload without an issue is not a
 * missing ticket: only an explicit not-found error proves the ticket is gone.
 */
export function ticketResolutionFromPayload(payload: unknown): TicketResolution {
  if (typeof payload !== "object" || payload === null) {
    return { state: "unknown", reason: "the ticket read returned no payload" };
  }
  const issue = (payload as { issue?: unknown }).issue;
  if (typeof issue !== "object" || issue === null || Array.isArray(issue)) {
    return { state: "unknown", reason: "the ticket read returned no issue" };
  }
  const { status, repository, worktreeMode } = issue as { status?: unknown; repository?: unknown; worktreeMode?: unknown };
  return {
    state: "exists",
    ...(repository || worktreeMode === "managed" ? { codeWork: true } : {}),
    ...(typeof status === "string" && status ? { status } : {}),
  };
}

/**
 * A failed ticket read is gone only when the Gateway says NOT_FOUND. Anything
 * else — a timeout, a permission error, a malformed response — is unknown and
 * must never become a deletion.
 */
export function ticketResolutionFromError(error: unknown): TicketResolution {
  const codes =
    typeof error === "object" && error !== null
      ? [
          (error as { gatewayCode?: unknown }).gatewayCode,
          (error as { code?: unknown }).code,
        ].filter((value): value is string => typeof value === "string")
      : [];
  if (codes.includes("NOT_FOUND")) return { state: "gone" };
  return {
    state: "unknown",
    reason:
      error instanceof Error && error.message
        ? error.message
        : "the ticket could not be read",
  };
}
