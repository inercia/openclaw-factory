/**
 * ticket: deleting completed tickets can also delete their linked sessions
 * (ob-3i5.97).
 *
 * The association is the session's own `factory/ticket` extension, read from the
 * same link scan the manual session cleanup uses. Nothing here infers a link
 * from a title, a label or a prompt, and a session outside the selected
 * candidates of this workspace is never a target.
 *
 * The plan is built from the confirmation's snapshot. The run deletes a session
 * only after its ticket deletion succeeded, because a failed ticket deletion
 * leaves a live ticket whose session must stay usable.
 */

import type {
  CleanupOutcome,
  CleanupRunOptions,
  CleanupTarget,
} from "./cleanup-scope.ts";
import {
  linkKey,
  type LinkedSession,
  type UnknownSessionRow,
} from "../../lib/factory/session-link.ts";
import {
  decideSessionCleanup,
  type SessionCleanupReason,
} from "./session-cleanup.ts";

export type CleanupSessionSkipReason =
  | "active-run"
  | "run-unknown"
  | "session-id-unknown"
  | "ticket-delete-failed";

export interface CleanupSessionCandidate {
  readonly ticketId: string;
  readonly key: string;
  /** Present on every candidate the run may delete; the delete is fenced on it. */
  readonly sessionId?: string;
  readonly lifecycleRevision?: string;
}

export interface CleanupSessionSkip {
  readonly ticketId: string;
  readonly key: string;
  readonly reason: CleanupSessionSkipReason;
}

export interface CleanupSessionPlan {
  readonly workspaceId: string;
  /** Every candidate with a linked session, deletable or skipped. */
  readonly linked: readonly CleanupSessionCandidate[];
  /** Deletable candidates, keyed by ticket id. */
  readonly deletable: ReadonlyMap<string, CleanupSessionCandidate>;
  readonly skipped: readonly CleanupSessionSkip[];
  /** Rows the scan could not classify; never part of an action. */
  readonly unknownRows: readonly UnknownSessionRow[];
}

export interface PlanCleanupSessionsInput {
  readonly workspaceId: string;
  /** The exact ticket ids selected by the confirmation. */
  readonly candidateIds: readonly string[];
  readonly sessions: readonly LinkedSession[];
  readonly unknownRows?: readonly UnknownSessionRow[];
}

/**
 * Only the three skip rules the deletion policy can return are reachable here:
 * the ticket is being deleted by this run, so the decision sees it as gone.
 */
function skipReasonOf(reason: SessionCleanupReason): CleanupSessionSkipReason {
  switch (reason.code) {
    case "active-run":
      return "active-run";
    case "run-unknown":
      return "run-unknown";
    case "session-id-unknown":
      return "session-id-unknown";
    default:
      // Unreachable for a gone ticket; an unexpected code still never deletes.
      return "run-unknown";
  }
}

/**
 * Builds the session side of the confirmation.
 *
 * A link counts only when its workspace identity matches this board and its
 * ticket id is one of the dialog's candidates. Compact or malformed rows stay
 * unknown and are reported instead of being guessed at.
 */
export function planCleanupSessions(
  input: PlanCleanupSessionsInput,
): CleanupSessionPlan {
  const candidateIds = new Set(input.candidateIds);
  const byTicket = new Map<string, LinkedSession>();
  for (const session of input.sessions) {
    if (session.link.workspaceId !== input.workspaceId) continue;
    if (!candidateIds.has(session.link.ticketId)) continue;
    const identity = linkKey(input.workspaceId, session.link.ticketId);
    const current = byTicket.get(identity);
    // The link index is authoritative and holds one session per ticket; a
    // duplicate row must not make an archived copy-shadow the live one.
    if (current && (current.archived === false || session.archived === true)) {
      continue;
    }
    byTicket.set(identity, session);
  }

  const linked: CleanupSessionCandidate[] = [];
  const deletable = new Map<string, CleanupSessionCandidate>();
  const skipped: CleanupSessionSkip[] = [];
  for (const session of byTicket.values()) {
    const decision = decideSessionCleanup({
      session,
      // The ticket is deleted by this run, so the ticket is gone for the policy.
      ticket: { state: "gone" },
    });
    const candidate: CleanupSessionCandidate = {
      ticketId: session.link.ticketId,
      key: session.key,
      ...(session.sessionId ? { sessionId: session.sessionId } : {}),
      ...(session.lifecycleRevision
        ? { lifecycleRevision: session.lifecycleRevision }
        : {}),
    };
    linked.push(candidate);
    if (decision.action === "delete") {
      deletable.set(candidate.ticketId, candidate);
    } else {
      skipped.push({
        ticketId: candidate.ticketId,
        key: candidate.key,
        reason: skipReasonOf(decision.reason),
      });
    }
  }

  return {
    workspaceId: input.workspaceId,
    linked,
    deletable,
    skipped,
    unknownRows: input.unknownRows ?? [],
  };
}

export interface CleanupSessionReport {
  readonly deleted: readonly { readonly ticketId: string; readonly key: string }[];
  readonly skipped: readonly CleanupSessionSkip[];
  readonly failed: readonly {
    readonly ticketId: string;
    readonly key: string;
    readonly reason: string;
  }[];
  /** Rows the scan could not classify; never part of an action. */
  readonly unknownRows: readonly UnknownSessionRow[];
}

export interface CleanupWithSessionsOutcome extends CleanupOutcome {
  readonly sessions: CleanupSessionReport;
}

function failureReason(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "delete failed";
}

/**
 * Deletes tickets sequentially, then the linked session of each ticket whose
 * deletion succeeded.
 *
 * A ticket failure is reported and its session is retained: the ticket still
 * exists, so removing the session would destroy a valid association. Session
 * failures never hide the ticket outcome, and skipped candidates are reported
 * whether or not their ticket was deleted.
 */
export async function runCleanupWithSessions(
  targets: readonly CleanupTarget[],
  plan: CleanupSessionPlan,
  remove: (target: CleanupTarget) => Promise<unknown>,
  deleteSession: (candidate: CleanupSessionCandidate) => Promise<unknown>,
  options: CleanupRunOptions = {},
): Promise<CleanupWithSessionsOutcome> {
  const failedTickets: { id: string; reason: string }[] = [];
  const deleted: { ticketId: string; key: string }[] = [];
  const failed: { ticketId: string; key: string; reason: string }[] = [];
  const skipped: CleanupSessionSkip[] = [...plan.skipped];
  let deletedTickets = 0;

  for (const [index, target] of targets.entries()) {
    const reason = options.halt?.();
    if (reason) {
      // The remaining tickets were never attempted, so their sessions stay as
      // they are: the report names them instead of implying a deletion.
      return {
        deleted: deletedTickets,
        failed: failedTickets,
        halted: { reason, remaining: targets.slice(index).map((entry) => entry.id) },
        sessions: { deleted, skipped, failed, unknownRows: plan.unknownRows },
      };
    }
    try {
      await remove(target);
      deletedTickets += 1;
    } catch (error) {
      failedTickets.push({ id: target.id, reason: failureReason(error) });
      const retained = plan.deletable.get(target.id);
      if (retained) {
        skipped.push({
          ticketId: retained.ticketId,
          key: retained.key,
          reason: "ticket-delete-failed",
        });
      }
      continue;
    }

    const candidate = plan.deletable.get(target.id);
    if (!candidate) continue;
    try {
      await deleteSession(candidate);
      deleted.push({ ticketId: candidate.ticketId, key: candidate.key });
    } catch (error) {
      failed.push({
        ticketId: candidate.ticketId,
        key: candidate.key,
        reason: failureReason(error),
      });
    }
  }

  return {
    deleted: deletedTickets,
    failed: failedTickets,
    sessions: { deleted, skipped, failed, unknownRows: plan.unknownRows },
  };
}

/** The supported delete call: session identity, lifecycle fence and transcript. */
export function deleteLinkedSession(
  request: (method: string, params?: unknown) => Promise<unknown>,
  candidate: CleanupSessionCandidate,
): Promise<unknown> {
  return request("sessions.delete", {
    key: candidate.key,
    ...(candidate.sessionId ? { expectedSessionId: candidate.sessionId } : {}),
    ...(candidate.lifecycleRevision
      ? { expectedLifecycleRevision: candidate.lifecycleRevision }
      : {}),
    deleteTranscript: true,
  });
}
