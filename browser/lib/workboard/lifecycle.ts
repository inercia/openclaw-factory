import type { GatewaySessionRow } from "../../api/types.ts";
import { factoryHost } from "../../host.ts";
import {
  combinedLinkedRunState,
  ticketLinkOfRow,
} from "../factory/session-link.ts";
import { factoryCardSessionKey } from "./card-state.ts";
import { isReservedSessionKey } from "./session-links.ts";
import type { FactorySessionResolution } from "./session-resolution.ts";
import type { FactoryCard, FactoryLifecycle } from "./types.ts";
import { isAllStoresWorkspace, qualifyStoreId } from "../store-identity.ts";

export function findFactorySession(
  card: FactoryCard,
  sessions: readonly GatewaySessionRow[],
  resolution?: FactorySessionResolution,
  workspaceId?: string | null,
): GatewaySessionRow | null {
  const sessionKey = factoryCardSessionKey(card);
  // The focused-card resolution is shared by the board, not owned by every card.
  if (
    !sessionKey &&
    resolution?.status === "resolved" &&
    resolution.ticket &&
    (resolution.ticket.ticketId === card.id ||
      qualifyStoreId(resolution.ticket.workspaceId, resolution.ticket.ticketId) === card.id) &&
    (!workspaceId || workspaceId === "__all_stores__" ||
      resolution.ticket.workspaceId === workspaceId)
  ) {
    return resolution.session;
  }
  if (!sessionKey || isReservedSessionKey(sessionKey)) {
    return null;
  }
  const key = factoryHost().sessions.normalizeKey(sessionKey);
  if (resolution?.key === key) {
    return resolution.status === "resolved" ? resolution.session : null;
  }
  // A filtered roster proves exact positive matches, never provisional uniqueness.
  return (
    sessions.find((session) => factoryHost().sessions.normalizeKey(session.key) === key) ?? null
  );
}

export function getFactoryLifecycle(
  card: FactoryCard,
  sessions: readonly GatewaySessionRow[],
  resolution?: FactorySessionResolution,
  workspaceId?: string | null,
): FactoryLifecycle {
  const sessionKey = factoryCardSessionKey(card);
  const resolvedTicket = resolution?.status === "resolved" ? resolution.ticket : undefined;
  const resolutionMatches = Boolean(
    resolvedTicket &&
    (resolvedTicket.ticketId === card.id ||
      qualifyStoreId(resolvedTicket.workspaceId, resolvedTicket.ticketId) === card.id),
  );
  const linkWorkspace = workspaceId && !isAllStoresWorkspace(workspaceId)
    ? workspaceId
    : resolutionMatches ? resolvedTicket!.workspaceId : undefined;
  const linkTicketId = resolutionMatches ? resolvedTicket!.ticketId : card.id;
  const ticketSessions = linkWorkspace
    ? linkedTicketSessions(linkTicketId, sessions, linkWorkspace)
    : [];
  const primarySession = primaryTicketSession(ticketSessions);
  const session =
    findFactorySession(card, sessions, resolution, workspaceId) ??
    (!sessionKey ? primarySession : null);
  if (!factoryCardSessionKey(card) && !session) {
    return {
      session: null,
      state: ticketSessions.some((row) => (ticketLinkOfRow(row)?.role ?? "primary") === "primary")
        ? "ambiguous"
        : "unlinked",
    };
  }
  if (!session) {
    const current =
      resolution?.key ===
      factoryHost().sessions.normalizeKey(factoryCardSessionKey(card) ?? "");
    return {
      session: null,
      state:
        current && (resolution.status === "ambiguous" || resolution.status === "unavailable")
          ? resolution.status
          : "unknown",
    };
  }
  if (session.status === "queued") {
    return { session, state: "queued" };
  }
  const relevantSessions = ticketSessions.some((row) => row.key === session.key)
    ? ticketSessions
    : [session, ...ticketSessions];
  const runState = combinedLinkedRunState(relevantSessions);
  if (
    session.status === "running" &&
    session.hasActiveRun === false &&
    typeof session.updatedAt === "number" &&
    !(Date.now() - session.updatedAt < 30 * 60 * 1000) &&
    !relevantSessions.some((row) =>
      row.hasActiveRun === true || row.hasActiveSubagentRun === true
    )
  ) {
    return { session, state: "stale" };
  }
  if (runState === "active") {
    return { session, state: "running" };
  }
  if (
    session.abortedLastRun ||
    session.status === "failed" ||
    session.status === "killed" ||
    session.status === "timeout"
  ) {
    return { session, state: "failed" };
  }
  if (session.status === "done") {
    return { session, state: "succeeded" };
  }
  if (runState === "unknown") {
    return { session, state: "unknown" };
  }
  return { session, state: "idle" };
}

export function linkedTicketSessions(
  ticketId: string,
  sessions: readonly GatewaySessionRow[],
  workspaceId?: string | null,
): readonly GatewaySessionRow[] {
  const matches = sessions.filter((session) => {
    const link = ticketLinkOfRow(session);
    return (
      link?.ticketId === ticketId &&
      (!workspaceId || link.workspaceId === workspaceId)
    );
  });
  const live = matches.filter((session) => session.archived !== true);
  return live.length ? live : matches;
}

/** The one primary row that may own navigation; additive roles are not targets. */
export function primaryTicketSession(
  sessions: readonly GatewaySessionRow[],
): GatewaySessionRow | null {
  const primaries = sessions.filter((session) => {
    const role = ticketLinkOfRow(session)?.role ?? "primary";
    return role === "primary";
  });
  const keys = new Set(primaries.map((session) => factoryHost().sessions.normalizeKey(session.key)));
  return primaries.length === 1 && keys.size === 1 ? primaries[0]! : null;
}

/** Activity precedence for the selected primary and every additive ticket role. */
export function ticketRunState(sessions: readonly GatewaySessionRow[]) {
  return sessions.length ? combinedLinkedRunState(sessions) : "unknown";
}
