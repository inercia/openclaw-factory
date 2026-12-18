/**
 * ticket: what the scheduler may learn from session links (ob-3i5.34.1).
 *
 * The link lives on the session, so the scheduler rebuilds its view of the
 * world from session rows: which factory already have work, which of those
 * launches are its own, and which sessions it may archive when the ticket leaves
 * in_progress. Nothing here reads run activity, history or idle state, and a
 * ticket without a visible link is never treated as finished.
 */

import {
  linkKey,
  isInterruptedSession,
  linkedRunState,
  type TicketSessionLink,
  type TicketSessionRole,
  type LinkedSession,
} from "./session-link.ts";

export type SessionLinkIndex = ReadonlyMap<string, LinkedSession>;

/** Links this scheduler started: provenance plus its own token. */
export function schedulerOwnedLinks(
  index: SessionLinkIndex,
  token: string,
  workspaceId: string,
): { readonly ticketId: string; readonly session: LinkedSession }[] {
  const owned: { ticketId: string; session: LinkedSession }[] = [];
  for (const session of index.values()) {
    const link = session.link;
    if (link.workspaceId !== workspaceId) continue;
    if ((link.role ?? "primary") !== "primary") continue;
    if (link.launchSource !== "scheduler") continue;
    if (!link.schedulerToken || link.schedulerToken !== token) continue;
    owned.push({ ticketId: link.ticketId, session });
  }
  return owned.sort((left, right) => left.ticketId.localeCompare(right.ticketId));
}

/**
 * Live scheduler launches in this workspace that another instance wrote
 * (ob-ouy). They are never adopted for cleanup, because their token is not
 * ours, but they are still running work: a fresh page instance must count them
 * against capacity or every reload adds a full capacity on top of them.
 *
 * Manual launches are excluded: they are the operator's own work, not a
 * scheduler slot. An archived session is no longer running and holds nothing.
 */
export function otherSchedulerLinks(
  index: SessionLinkIndex,
  workspaceId: string,
  token: string,
): { readonly ticketId: string; readonly session: LinkedSession }[] {
  const links: { ticketId: string; session: LinkedSession }[] = [];
  for (const session of index.values()) {
    const link = session.link;
    if (link.workspaceId !== workspaceId) continue;
    if ((link.role ?? "primary") !== "primary") continue;
    if (link.launchSource !== "scheduler") continue;
    if (link.schedulerToken === token) continue;
    if (session.archived === true || isInterruptedSession(session)) continue;
    links.push({ ticketId: link.ticketId, session });
  }
  return links.sort((left, right) => left.ticketId.localeCompare(right.ticketId));
}

/** The session already linked to a ticket, whichever launcher created it. */
export function linkedSessionFor(
  index: SessionLinkIndex | undefined,
  workspaceId: string,
  ticketId: string,
  role: TicketSessionRole = "primary",
): LinkedSession | undefined {
  return index?.get(linkKey(workspaceId, ticketId, role));
}

/**
 * A live link: a ticket with running work must not be launched again.
 * An archived session is no longer running, so its link must not keep the ticket
 * out of selection after the ticket is reopened or its work is retried.
 */
export function hasLinkedSession(
  index: SessionLinkIndex | undefined,
  workspaceId: string,
  ticketId: string,
): boolean {
  const session = linkedSessionFor(index, workspaceId, ticketId);
  return Boolean(session && (isInterruptedSession(session) || session.archived !== true));
}

export type SchedulerSessionDestination =
  | { readonly action: "resume"; readonly session: LinkedSession }
  | { readonly action: "occupied"; readonly session: LinkedSession }
  | { readonly action: "recovery"; readonly session: LinkedSession; readonly reason: string };

/** Resolve a retained primary only after the ticket has ranked as eligible. */
export function schedulerSessionDestination(
  session: LinkedSession | undefined,
): SchedulerSessionDestination | undefined {
  if (!session) return undefined;
  if (session.linkAmbiguous) {
    return { action: "recovery", session, reason: "ambiguous retained primary session links" };
  }
  if (session.archived === true) {
    return session.sessionId
      ? { action: "resume", session }
      : { action: "recovery", session, reason: "archived retained primary session has no restorable session id" };
  }
  const run = linkedRunState(session);
  if (run === "active") return { action: "occupied", session };
  if (run === "unknown") {
    return { action: "recovery", session, reason: "retained primary session run state is unknown" };
  }
  return { action: "resume", session };
}

/**
 * The session to archive when a scheduler-owned ticket departs. A manual launch
 * is never adopted for cleanup, and a session that is already archived is not
 * archived twice.
 */
export function archivableSession(
  index: SessionLinkIndex | undefined,
  workspaceId: string,
  ticketId: string,
  token: string,
): LinkedSession | undefined {
  const session = linkedSessionFor(index, workspaceId, ticketId);
  if (!session) return undefined;
  const link: TicketSessionLink = session.link;
  if (link.launchSource !== "scheduler") return undefined;
  if (!link.schedulerToken || link.schedulerToken !== token) return undefined;
  if (session.archived) return undefined;
  return session;
}
