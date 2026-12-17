/**
 * ticket: may a departure archive a session? (ob-3i5.95)
 *
 * Archiving a session aborts its active run, so "the ticket left in_progress" is
 * not permission by itself. This module owns the decision and the two
 * authoritative reads it needs:
 *
 * - the session row, which says whether a run is active and how long the
 *   session has been quiet;
 * - the ticket row, read from the store instead of the board snapshot, so a row
 *   that still lags a launch cannot trigger an archive.
 *
 * Unknown facts never become an archive: the pass skips, reports the reason and
 * tries again on a later pass. Archiving stays reversible; nothing is deleted.
 */

export const DEFAULT_ARCHIVE_ON_DEPARTURE = true;
/** One minute of quiet is the operator's default before a departure archives. */
export const DEFAULT_ARCHIVE_IDLE_MS = 60_000;
/** A longer window would stop departures from ever archiving in practice. */
export const MAX_ARCHIVE_IDLE_MS = 24 * 60 * 60_000;

const ACTIVE_STATUSES = new Set(["running", "queued"]);

/** The session facts the archive decision needs, fresh from the store. */
export interface ArchiveSessionFacts {
  readonly key?: string;
  readonly sessionId?: string;
  readonly lifecycleRevision?: string;
  readonly archived?: boolean;
  readonly hasActiveRun?: boolean;
  readonly status?: string;
  readonly lastActivityAt?: number;
  readonly lastInteractionAt?: number;
  readonly updatedAt?: number;
}

export type SessionArchiveDecision =
  | { readonly action: "archive"; readonly reason: string }
  | { readonly action: "skip"; readonly reason: string; readonly retry: boolean };

export type TicketDepartureRead =
  | { readonly status: "departed"; readonly ticketStatus: string }
  | { readonly status: "missing" }
  /** The store still says `in_progress`: the departure row was stale. */
  | { readonly status: "active"; readonly reason: string }
  | { readonly status: "unreadable"; readonly reason: string };

/**
 * What one authoritative per-ticket read says about the store, without judging
 * whether that status is a departure. A scheduler entry whose board row vanished
 * needs exactly this: proof of absence, or the status to reconcile against
 * instead of a snapshot omission.
 */
export type TicketPresenceRead =
  | { readonly status: "found"; readonly ticketStatus: string }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly reason: string };

export type ArchiveSessionRead =
  | { readonly status: "found"; readonly session: ArchiveSessionFacts }
  | { readonly status: "missing" }
  | { readonly status: "unreadable"; readonly reason: string };

export interface ArchiveReadClient {
  request<T = unknown>(method: string, params?: unknown): Promise<T>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function positiveNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

const ERROR_CONTAINERS = ["error", "cause", "data", "details", "detail", "response", "result", "payload", "body"];

function errorValues(error: unknown, values: unknown[] = [], seen = new Set<object>(), depth = 0): unknown[] {
  if (depth > 5 || values.length > 64) return values;
  if (typeof error === "object" && error !== null) {
    if (seen.has(error)) return values;
    seen.add(error);
  }
  values.push(error);
  if (!isRecord(error)) return values;
  for (const key of ERROR_CONTAINERS) {
    if (key in error) errorValues(error[key], values, seen, depth + 1);
  }
  if (isRecord(error.code)) errorValues(error.code, values, seen, depth + 1);
  return values;
}

function rawErrorMessage(error: unknown): string {
  for (const value of errorValues(error)) {
    if (value instanceof Error && value.message) return value.message;
    if (typeof value === "string" && value) return value;
    if (isRecord(value)) {
      for (const key of ["message", "detail", "description"] as const) {
        if (typeof value[key] === "string" && value[key]) return value[key];
      }
    }
  }
  return "";
}

function errorMessageOf(error: unknown): string {
  const message = rawErrorMessage(error);
  return message
    .replace(/\/[A-Za-z0-9._~@-]+(?:\/[A-Za-z0-9._~@-]+)+/g, "<path>")
    .replace(/\bagent:[^\s,;)}]+/gi, "<session>")
    .slice(0, 500);
}

function normalizedCodes(error: unknown): string[] {
  const codes: string[] = [];
  for (const value of errorValues(error)) {
    if (!isRecord(value)) continue;
    for (const key of ["code", "gatewayCode", "type", "kind"] as const) {
      const candidate = value[key];
      const text = typeof candidate === "string"
        ? candidate
        : isRecord(candidate) && typeof candidate.id === "string"
          ? candidate.id
          : undefined;
      if (text) codes.push(text.trim().toLowerCase());
    }
  }
  return codes;
}

function isNotFound(error: unknown): boolean {
  const codes = normalizedCodes(error);
  if (codes.includes("not_found")) return true;
  const messages = errorValues(error).flatMap((value) => {
    if (typeof value === "string") return [value];
    if (value instanceof Error && value.message) return [value.message];
    if (!isRecord(value)) return [];
    return [value.message, value.detail, value.description]
      .filter((entry): entry is string => typeof entry === "string");
  });
  return messages.some((message) => /\b(?:issue|issues|wisp|wisps|ticket|session)s?\b[^\n]{0,48}\bnot found\b|no issue or wisp with that id|no issues found matching the provided ids/i.test(message));
}

/**
 * The latest activity the row reports. `lastActivityAt` counts completed runs,
 * `lastInteractionAt` counts user or channel input, and `updatedAt` is a
 * conservative fallback for a row that has neither (a session created and
 * linked but not yet run). Using the maximum can only delay an archive.
 */
export function lastSessionActivity(facts: ArchiveSessionFacts): number | undefined {
  const candidates = [facts.lastActivityAt, facts.lastInteractionAt, facts.updatedAt]
    .map(positiveNumber)
    .filter((value): value is number => value !== undefined);
  return candidates.length ? Math.max(...candidates) : undefined;
}

export function sessionHasActiveRun(facts: ArchiveSessionFacts): boolean {
  if (facts.hasActiveRun === true) return true;
  return typeof facts.status === "string" && ACTIVE_STATUSES.has(facts.status);
}

function describeSeconds(ms: number): string {
  const seconds = Math.round(ms / 1000);
  return seconds >= 120 ? `${Math.round(seconds / 60)} min` : `${seconds} s`;
}

/**
 * One decision per departed session. Archiving needs every fact: a known
 * session id, a proven quiet run state, and a last activity older than the
 * configured window. Anything less skips and is retried later.
 */
export function decideSessionArchive(input: {
  readonly session: ArchiveSessionFacts;
  readonly now: number;
  readonly idleMs: number;
  readonly enabled: boolean;
}): SessionArchiveDecision {
  const session = input.session;
  if (!input.enabled) {
    return { action: "skip", reason: "sessions.archiveOnDeparture is disabled", retry: false };
  }
  if (session.archived === true) {
    return { action: "skip", reason: "already archived", retry: false };
  }
  if (!session.sessionId) {
    return { action: "skip", reason: "session id unavailable", retry: true };
  }
  if (sessionHasActiveRun(session)) {
    return { action: "skip", reason: "an agent run is active", retry: true };
  }
  // Only an explicit `hasActiveRun: false` proves quiet. A missing flag is
  // unknown, and an unknown run state never authorizes an archive.
  if (session.hasActiveRun !== false) {
    return { action: "skip", reason: "run state unknown", retry: true };
  }
  const lastActivity = lastSessionActivity(session);
  if (lastActivity === undefined) {
    return { action: "skip", reason: "no activity timestamp", retry: true };
  }
  const idleMs = Math.max(0, Math.floor(input.idleMs));
  const quietFor = input.now - lastActivity;
  if (idleMs > 0 && quietFor < idleMs) {
    return {
      action: "skip",
      reason: `quiet for ${describeSeconds(Math.max(0, quietFor))}, needs ${describeSeconds(idleMs)}`,
      retry: true,
    };
  }
  return { action: "archive", reason: `quiet for ${describeSeconds(Math.max(0, quietFor))}` };
}

/** One session row as the archive guard wants it; omissions stay unknown. */
export function archiveSessionFacts(row: unknown): ArchiveSessionFacts | undefined {
  if (!isRecord(row)) return undefined;
  const lastActivityAt = positiveNumber(row.lastActivityAt);
  const lastInteractionAt = positiveNumber(row.lastInteractionAt);
  const updatedAt = positiveNumber(row.updatedAt);
  return {
    ...(typeof row.key === "string" && row.key ? { key: row.key } : {}),
    ...(typeof row.sessionId === "string" && row.sessionId ? { sessionId: row.sessionId } : {}),
    ...(typeof row.lifecycleRevision === "string" && row.lifecycleRevision
      ? { lifecycleRevision: row.lifecycleRevision }
      : {}),
    ...(typeof row.archived === "boolean" ? { archived: row.archived } : {}),
    ...(typeof row.hasActiveRun === "boolean" ? { hasActiveRun: row.hasActiveRun } : {}),
    ...(typeof row.status === "string" ? { status: row.status } : {}),
    ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
    ...(lastInteractionAt !== undefined ? { lastInteractionAt } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

/** A direct session read, bound to this connection, not the link index. */
export async function readArchiveSession(
  client: ArchiveReadClient,
  key: string,
): Promise<ArchiveSessionRead> {
  try {
    const result = await client.request<{ session?: unknown }>("sessions.describe", { key });
    // The Gateway's successful missing-session shape is an explicit null row.
    // Treat it as settled instead of retrying an unreachable archive forever;
    // an omitted or malformed row remains unknown and fail-closed.
    if (result?.session === null) return { status: "missing" };
    const session = archiveSessionFacts(result?.session);
    if (!session) return { status: "unreadable", reason: "sessions.describe returned no session row" };
    return { status: "found", session };
  } catch (error) {
    if (isNotFound(error)) return { status: "missing" };
    return { status: "unreadable", reason: errorMessageOf(error) || "session read failed" };
  }
}

/**
 * One authoritative per-ticket read straight from the store, bypassing the
 * snapshot. A NOT_FOUND is the store's own proof of absence; a failed read is
 * never proof and stays `unreadable` so the caller keeps what it remembers.
 */
export async function readTicketPresence(
  client: ArchiveReadClient,
  workspaceId: string,
  ticketId: string,
): Promise<TicketPresenceRead> {
  try {
    const result = await client.request<{ issue?: { status?: unknown } }>(
      "factory.viewer.issues.read",
      { workspaceId, issueId: ticketId },
    );
    const status = result?.issue?.status;
    if (typeof status !== "string" || !status) {
      return { status: "unreadable", reason: "issue read returned no status" };
    }
    return { status: "found", ticketStatus: status };
  } catch (error) {
    if (isNotFound(error)) return { status: "missing" };
    return { status: "unreadable", reason: errorMessageOf(error) || "ticket read failed" };
  }
}

/**
 * The ticket's status from the store. A departure is only applied when this read
 * agrees; a board row that still says `open` after a launch is not evidence.
 */
export async function readTicketDeparture(
  client: ArchiveReadClient,
  workspaceId: string,
  ticketId: string,
): Promise<TicketDepartureRead> {
  const read = await readTicketPresence(client, workspaceId, ticketId);
  if (read.status !== "found") return read;
  return read.ticketStatus === "closed"
    ? { status: "departed", ticketStatus: read.ticketStatus }
    : { status: "active", reason: `the ticket is still unfinished (${read.ticketStatus}) in the store` };
}
