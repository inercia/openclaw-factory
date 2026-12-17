import type { LinkedSession } from "../../shared/session-link.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import {
  decideSessionArchive,
  readArchiveSession,
  readTicketDeparture,
  type ArchiveReadClient,
} from "../../shared/session-archive-guard.ts";
import type {
  DepartureArchivePolicy,
  ExecutorClient,
} from "../../shared/scheduler-executor.ts";

const MAX_CLOSED_SESSIONS_PER_PASS = 50;

export interface ClosedSessionArchiveResult {
  readonly archived: number;
  readonly skipped: number;
  readonly failed: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

/**
 * Archive every eligible linked session for a closed ticket, independent of
 * which scheduler instance (or manual launch) created it. A pause controls
 * dispatch, not this reversible housekeeping.
 */
export async function archiveClosedTicketSessions(input: {
  readonly client: ExecutorClient;
  readonly workspaceId: string;
  readonly cards: readonly PassCard[];
  readonly links: ReadonlyMap<string, LinkedSession>;
  readonly policy: DepartureArchivePolicy;
  readonly now: number;
  readonly log?: (message: string) => void;
}): Promise<ClosedSessionArchiveResult> {
  if (!input.policy.enabled) return { archived: 0, skipped: 0, failed: 0 };

  const closedIds = new Set(input.cards
    .filter((card) => card.status === "closed")
    .map((card) => card.id));
  const candidates = [...input.links.values()]
    .filter((session) =>
      session.link.workspaceId === input.workspaceId &&
      closedIds.has(session.link.ticketId) &&
      session.archived !== true,
    )
    .sort((left, right) =>
      (left.lastActivityAt ?? left.updatedAt ?? 0) -
        (right.lastActivityAt ?? right.updatedAt ?? 0) ||
      left.key.localeCompare(right.key),
    )
    .slice(0, MAX_CLOSED_SESSIONS_PER_PASS);

  let archived = 0;
  let skipped = 0;
  let failed = 0;
  const client = input.client as ExecutorClient & ArchiveReadClient;
  for (const candidate of candidates) {
    try {
      const ticket = await readTicketDeparture(client, input.workspaceId, candidate.link.ticketId);
      if (ticket.status === "unreadable") {
        failed += 1;
        input.log?.(
          `factory scheduler: could not read closed ticket ${candidate.link.ticketId}: ${ticket.reason}`,
        );
        continue;
      }
      if (ticket.status !== "departed") {
        skipped += 1;
        continue;
      }
      const session = await readArchiveSession(client, candidate.key);
      if (session.status === "unreadable") {
        failed += 1;
        input.log?.(
          `factory scheduler: could not read session ${candidate.key} of closed ticket ${candidate.link.ticketId}: ${session.reason}`,
        );
        continue;
      }
      if (session.status === "missing") {
        skipped += 1;
        continue;
      }
      const decision = decideSessionArchive({
        session: session.session,
        now: input.now,
        idleMs: input.policy.idleMs,
        enabled: input.policy.enabled,
      });
      if (decision.action === "skip") {
        skipped += 1;
        continue;
      }
      await client.request("sessions.patch", {
        key: candidate.key,
        expectedSessionId: session.session.sessionId,
        ...(session.session.lifecycleRevision
          ? { expectedLifecycleRevision: session.session.lifecycleRevision }
          : {}),
        archived: true,
      });
      archived += 1;
      input.log?.(
        `factory scheduler: archived idle session ${candidate.key} for closed ticket ${candidate.link.ticketId}`,
      );
    } catch (error) {
      failed += 1;
      input.log?.(
        `factory scheduler: could not archive session ${candidate.key} of closed ticket ${candidate.link.ticketId}: ${errorMessage(error)}`,
      );
    }
  }
  return { archived, skipped, failed };
}
