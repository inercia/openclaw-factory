/**
 * ticket: the ticket/session link lives on the session, not on the ticket
 * (ob-3i5.34).
 *
 * The Gateway has no create-with-metadata call, so a launch is three separate
 * operations: create an idle session, persist the registered session extension
 * that names the ticket, and only then send the work prompt. Doing them in that
 * order means an agent never starts work that no session link points at, and a
 * failure leaves a recoverable session instead of a second one.
 *
 * The value is namespaced `factory/ticket` and carries the stable workspace
 * identity plus the ticket id: ticket ids repeat across workspaces, titles and
 * prompt text do not identify anything, and a board is optional context.
 */

import { deliveryActor } from "./delivery-actors.ts";

export const FACTORY_TICKET_PLUGIN_ID = "factory";
export const FACTORY_TICKET_NAMESPACE = "ticket";
export const FACTORY_TICKET_SCHEMA_VERSION = 1 as const;

export type TicketLaunchSource = "manual" | "scheduler";
export type TicketSchedulerMode = "exclusive-direct" | "no-checkout";

/**
 * The stable delivery role a ticket session carries. The primary implementation
 * session is the only one that may own the ticket's work; reviewer and
 * integrator sessions are additive role links for the same ticket.
 */
export type TicketSessionRole = "primary" | "reviewer" | "integrator";

export function isTicketSessionRole(value: unknown): value is TicketSessionRole {
  return value === "primary" || value === "reviewer" || value === "integrator";
}

export interface TicketSessionLink {
  readonly schemaVersion: typeof FACTORY_TICKET_SCHEMA_VERSION;
  /** Stable store/workspace identity, not a display name. */
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly launchSource?: TicketLaunchSource;
  /**
   * The stable delivery role of this session. Old links without a role are the
   * primary implementation session; additive role links may coexist for the
   * same ticket without replacing it.
   */
  readonly role?: TicketSessionRole;
  /** Context only: the board the ticket was launched from. */
  readonly boardId?: string;
  /** Scheduler ownership identity, when a scheduler launched it. */
  readonly schedulerToken?: string;
  /** Latest scheduler-owned subagent run, used for crash-safe run-state reads. */
  readonly schedulerRunId?: string;
  /** Stable role actor used by Beads writes from this ticket session. */
  readonly actor?: string;
  /** Prior primary identity preserved when an operator explicitly replaced it. */
  readonly replacesSessionKey?: string;
  /** Bounded diagnostic explaining why the prior primary was replaced. */
  readonly replacementReason?: string;
  /** Persisted scheduler fallback that owns the primary repository exclusively. */
  readonly schedulerMode?: TicketSchedulerMode;
  /** Canonical primary repository reserved by an exclusive-direct episode. */
  readonly repository?: string;
  readonly startedAt: string;
}

export interface SessionLinkClient {
  request(method: string, params?: unknown): Promise<unknown>;
  /** Backend-only create+prompt path for runtimes without trusted Gateway RPC. */
  launchLinkedSession?(request: LaunchRequest): Promise<{ readonly sessionKey: string }>;
  /** Backend-only repair of an exact retained session bound to the wrong checkout. */
  reconcileManagedSession?(params: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly agentId: string;
    readonly sessionKey: string;
    readonly expectedSessionId?: string;
    readonly expectedCurrentWorkspaceId?: string;
    readonly expectedCurrentTicketId?: string;
    readonly allowForeignTicketLink?: boolean;
    readonly expectedWorktreePath: string;
    readonly expectedWorktreeBranch?: string;
    readonly expectedRepositoryRoot?: string;
  }): Promise<{
    readonly worktreePath: string;
    readonly worktreeBranch?: string;
  }>;
  /** Backend-only repair for a retained role session that lacks parent lineage. */
  reconcileParentSession?(params: {
    readonly agentId: string;
    readonly sessionKey: string;
    readonly parentSessionKey: string;
  }): Promise<void>;
}

const LINK_KEY_SEPARATOR = "\u0000";

/** One index key: the same ticket id in two stores must not collide. */
export function linkKey(
  workspaceId: string,
  ticketId: string,
  role: TicketSessionRole = "primary",
): string {
  return role === "primary"
    ? `${workspaceId}${LINK_KEY_SEPARATOR}${ticketId}`
    : `${workspaceId}${LINK_KEY_SEPARATOR}${ticketId}${LINK_KEY_SEPARATOR}${role}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * The ticket link of one session row, if the row carries one. Compact rows
 * omit `pluginExtensions` entirely. A full row also omits that field when the
 * session has no stored extension, so the row mode must distinguish the two.
 */
export function ticketLinkOfRow(row: unknown): TicketSessionLink | null {
  if (!isRecord(row)) return null;
  const extensions = row.pluginExtensions;
  if (!Array.isArray(extensions)) return null;
  for (const entry of factoryTicketEntries(extensions)) {
    const value = entry.value;
    if (!isRecord(value)) return null;
    if (value.schemaVersion !== FACTORY_TICKET_SCHEMA_VERSION) return null;
    const workspaceId = typeof value.workspaceId === "string" ? value.workspaceId.trim() : "";
    const ticketId = typeof value.ticketId === "string" ? value.ticketId.trim() : "";
    const launchSource = value.launchSource;
    if (!workspaceId || !ticketId) return null;
    if (launchSource !== undefined && launchSource !== "manual" && launchSource !== "scheduler") return null;
    const role = value.role;
    if (role !== undefined && !isTicketSessionRole(role)) return null;
    const replacesSessionKey = value.replacesSessionKey;
    const replacementReason = value.replacementReason;
    if (replacesSessionKey !== undefined && (
      typeof replacesSessionKey !== "string" || !replacesSessionKey ||
      replacesSessionKey.length > 300 || (role !== undefined && role !== "primary")
    )) return null;
    if (replacementReason !== undefined && (
      typeof replacementReason !== "string" || !replacementReason ||
      replacementReason.length > 1000 || (role !== undefined && role !== "primary")
    )) return null;
    const schedulerMode = value.schedulerMode;
    if (schedulerMode !== undefined &&
        schedulerMode !== "exclusive-direct" && schedulerMode !== "no-checkout") return null;
    const repository = value.repository;
    if (repository !== undefined && (typeof repository !== "string" || !repository.startsWith("/"))) return null;
    if (schedulerMode === "no-checkout" && repository !== undefined) return null;
    return {
      schemaVersion: FACTORY_TICKET_SCHEMA_VERSION,
      workspaceId,
      ticketId,
      ...(launchSource ? { launchSource } : {}),
      ...(role ? { role } : {}),
      ...(typeof value.boardId === "string" && value.boardId
        ? { boardId: value.boardId }
        : {}),
      ...(typeof value.schedulerToken === "string" && value.schedulerToken
        ? { schedulerToken: value.schedulerToken }
        : {}),
      ...(typeof value.schedulerRunId === "string" && value.schedulerRunId
        ? { schedulerRunId: value.schedulerRunId }
        : {}),
      ...(typeof value.actor === "string" && value.actor
        ? { actor: value.actor }
        : {}),
      ...(typeof replacesSessionKey === "string"
        ? { replacesSessionKey }
        : {}),
      ...(typeof replacementReason === "string"
        ? { replacementReason }
        : {}),
      ...(schedulerMode ? { schedulerMode } : {}),
      ...(typeof repository === "string" ? { repository } : {}),
      startedAt: typeof value.startedAt === "string" ? value.startedAt : "",
    };
  }
  return null;
}

export interface TicketLinkCompatibilityDiagnostic {
  readonly code: "additive_role_replacement_metadata_ignored";
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly role: "reviewer" | "integrator";
}

export interface CompatibleTicketLink {
  readonly link: TicketSessionLink;
  readonly diagnostic?: TicketLinkCompatibilityDiagnostic;
}

const reportedLegacyLinkDiagnostics = new Set<string>();
const SESSION_LINK_DIAGNOSTIC_ID_LIMIT = 128;

function boundedIdentityFact(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const bounded = value.trim().slice(0, SESSION_LINK_DIAGNOSTIC_ID_LIMIT);
  return bounded || undefined;
}

function reportLegacyLinkDiagnostic(diagnostic: TicketLinkCompatibilityDiagnostic): void {
  const identity = `${diagnostic.workspaceId}\u0000${diagnostic.ticketId}\u0000${diagnostic.role}\u0000${diagnostic.code}`;
  if (reportedLegacyLinkDiagnostics.has(identity)) return;
  if (reportedLegacyLinkDiagnostics.size >= 200) {
    const oldest = reportedLegacyLinkDiagnostics.values().next().value;
    if (oldest !== undefined) reportedLegacyLinkDiagnostics.delete(oldest);
  }
  reportedLegacyLinkDiagnostics.add(identity);
  console.warn("[factory] historical Factory session link normalized", diagnostic);
}

/** Report a quarantined strict-parse failure without exposing row contents. */
export function reportInvalidTicketLink(value: unknown): void {
  if (!isRecord(value)) return;
  const role = value.role === "reviewer" || value.role === "integrator" || value.role === "primary"
    ? value.role
    : undefined;
  const diagnostic = {
    code: "invalid_factory_session_link_quarantined" as const,
    ...(boundedIdentityFact(value.workspaceId) ? { workspaceId: boundedIdentityFact(value.workspaceId) } : {}),
    ...(boundedIdentityFact(value.ticketId) ? { ticketId: boundedIdentityFact(value.ticketId) } : {}),
    ...(role ? { role } : {}),
  };
  const identity = `${diagnostic.workspaceId ?? ""}\u0000${diagnostic.ticketId ?? ""}\u0000${diagnostic.role ?? ""}`;
  if (reportedLegacyLinkDiagnostics.has(identity)) return;
  if (reportedLegacyLinkDiagnostics.size >= 200) {
    const oldest = reportedLegacyLinkDiagnostics.values().next().value;
    if (oldest !== undefined) reportedLegacyLinkDiagnostics.delete(oldest);
  }
  reportedLegacyLinkDiagnostics.add(identity);
  console.warn("[factory] invalid Factory session link quarantined", diagnostic);
}

/**
 * Read one strict link, with a narrow in-memory compatibility path for the
 * historical additive-role links that accidentally carried primary replacement
 * provenance. No session row is modified: the bounded diagnostic fields are
 * stripped from a copy and that copy must pass the shared strict parser.
 */
export function compatibleTicketLinkOfRow(row: unknown): CompatibleTicketLink | null {
  const strict = ticketLinkOfRow(row);
  if (strict) return { link: strict };
  if (!isRecord(row) || !Array.isArray(row.pluginExtensions)) return null;
  let normalized = false;
  const pluginExtensions = row.pluginExtensions.map((entry) => {
    if (!isRecord(entry) || entry.pluginId !== FACTORY_TICKET_PLUGIN_ID ||
        entry.namespace !== FACTORY_TICKET_NAMESPACE || !isRecord(entry.value)) {
      return entry;
    }
    const value = entry.value;
    if (value.role !== "reviewer" && value.role !== "integrator") return entry;
    if (value.replacesSessionKey === undefined && value.replacementReason === undefined) return entry;
    const { replacesSessionKey: _replacesSessionKey, replacementReason: _replacementReason, ...safeValue } = value;
    normalized = true;
    return { ...entry, value: safeValue };
  });
  if (!normalized) return null;
  const link = ticketLinkOfRow({ ...row, pluginExtensions });
  if (!link || (link.role !== "reviewer" && link.role !== "integrator")) return null;
  const diagnostic: TicketLinkCompatibilityDiagnostic = {
    code: "additive_role_replacement_metadata_ignored",
    workspaceId: boundedIdentityFact(link.workspaceId)!,
    ticketId: boundedIdentityFact(link.ticketId)!,
    role: link.role,
  };
  reportLegacyLinkDiagnostic(diagnostic);
  return { link, diagnostic };
}

/** A linked session as the listing reported it. */
export interface LinkedSession {
  readonly key: string;
  readonly sessionId?: string;
  readonly link: TicketSessionLink;
  readonly archived?: boolean;
  /** Latest session run reported by the host, including non-scheduler work. */
  readonly lastRunId?: string;
  /** Exact parent topology reported by the Gateway session entry. */
  readonly parentSessionKey?: string;
  readonly abortedLastRun?: boolean;
  /** Run state reported by the listing, when the row carries it. */
  readonly hasActiveRun?: boolean;
  /** Child-agent work reported by the listing, when the row carries it. */
  readonly hasActiveSubagentRun?: boolean;
  readonly status?: string;
  /** Why authoritative backend run-state hydration was unavailable. */
  readonly runStateError?: string;
  /** Multiple live rows claim this exact role link. */
  readonly linkAmbiguous?: boolean;
  readonly updatedAt?: number;
  /** Branch the Gateway created for the session's managed worktree, when recorded. */
  readonly worktreeBranch?: string;
  /** Verified worktree path reported by the Gateway session entry. */
  readonly worktreePath?: string;
  /** The row claims a managed checkout but its path/repository cannot be read. */
  readonly worktreeUnverified?: boolean;
  /** Last session interaction/activity timestamp, when the host reports it. */
  readonly lastActivityAt?: number;
  /** Lifecycle fence for a later delete/archive, when the row carries it. */
  readonly lifecycleRevision?: string;
  /** Sanitized terminal outcome for the latest scheduler-owned run. */
  readonly lastRun?: LinkedRunOutcome;
}

/**
 * Terminal run metadata exposed by OpenClaw's standard agent wait result.
 * Error details remain bounded strings and are never persisted by Factory.
 */
export interface LinkedRunOutcome {
  readonly runId: string;
  readonly status: "ok" | "error" | "timeout" | "pending";
  readonly error?: string;
  readonly startedAt?: string;
  readonly endedAt?: string;
  readonly stopReason?: string;
  readonly livenessState?: string;
  readonly yielded?: boolean;
  readonly pendingError?: boolean;
  readonly timeoutPhase?: string;
  readonly providerStarted?: boolean;
}

/** Managed checkouts are created on `openclaw/<name>` branches. */
export const MANAGED_BRANCH_PREFIX = "openclaw/";

/**
 * The ticket identity a managed checkout branch carries.
 *
 * The host derives the managed worktree name from the ticket id, replacing
 * every non-alphanumeric run with a dash (`ob-3i5.204` becomes
 * `ob-3i5-204`), and an optional configured prefix may precede it. The branch
 * therefore names the ticket without a stored link, which is the only
 * association a subagent-owned checkout leaves behind.
 */
export function ticketSlug(ticketId: string): string {
  return ticketId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Whether a managed branch name (with or without a prefix) names this ticket. */
export function branchNamesTicket(branch: string, ticketId: string): boolean {
  if (typeof branch !== "string" || !branch.startsWith(MANAGED_BRANCH_PREFIX)) return false;
  const name = branch.slice(MANAGED_BRANCH_PREFIX.length);
  if (!name || name.includes("/")) return false;
  const slug = ticketSlug(ticketId);
  if (!slug) return false;
  return name === slug || name.endsWith(`-${slug}`);
}

/** A managed checkout recorded on a session row, bound to its source repository. */
export interface SessionManagedCheckout {
  /** Primary repository the managed worktree was created from. */
  readonly repositoryRoot: string;
  /** The isolated checkout the session works in, never the primary root. */
  readonly path: string;
  readonly branch?: string;
}

function absoluteDir(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("/") && value.trim() === value
    ? value
    : undefined;
}

/**
 * The managed checkout a session row owns, if the row records one.
 *
 * `worktree.repoRoot` proves the managed binding but is never the checkout
 * itself; the isolated path is `spawnedCwd` (or the equivalent
 * `sessionRoot`). A row without both stays unknown.
 */
export function managedCheckoutOfRow(row: unknown): SessionManagedCheckout | undefined {
  if (!isRecord(row)) return undefined;
  const worktree = row.worktree;
  if (!isRecord(worktree)) return undefined;
  const repositoryRoot = absoluteDir(worktree.repoRoot);
  if (!repositoryRoot) return undefined;
  const path = absoluteDir(row.spawnedCwd) ?? absoluteDir(row.sessionRoot);
  if (!path || path === repositoryRoot) return undefined;
  const branch = typeof worktree.branch === "string" &&
    worktree.branch.trim() === worktree.branch && worktree.branch
    ? worktree.branch
    : undefined;
  return { repositoryRoot, path, ...(branch ? { branch } : {}) };
}

/** Explicit interruption is not idleness or a retryable scheduler failure. */
export function isInterruptedSession(session: LinkedSession): boolean {
  if (
    session.hasActiveRun === true ||
    session.hasActiveSubagentRun === true ||
    session.status === "running" ||
    session.status === "queued"
  ) return false;
  return session.status === "killed" || session.abortedLastRun === true;
}

/**
 * Whether the linked session can accept a wake-up right now.
 *
 * Only an explicit `hasActiveRun: false` on a row that is not queued or running
 * proves quiet. A missing flag or a still-running status is unknown/active and
 * never becomes a send: an extra prompt is worse than an honest message.
 */
export type LinkedRunState = "active" | "quiet" | "unknown";

export function linkedRunState(
  session: Pick<LinkedSession, "hasActiveRun" | "hasActiveSubagentRun" | "status" | "lastRun">,
): LinkedRunState {
  if (session.hasActiveRun === true || session.hasActiveSubagentRun === true) return "active";
  if (session.status === "queued" || session.status === "running") return "active";
  // A completed transcript turn can yield while verification or other child
  // work continues. The host's yielded/pending result is positive evidence of
  // that outstanding work, not proof that the retained session is idle.
  if (session.lastRun?.yielded === true || session.lastRun?.status === "pending") return "active";
  if (session.hasActiveRun === false || session.status === "done" ||
      session.status === "completed") return "quiet";
  return "unknown";
}

/**
 * Combine all session roles linked to one ticket. Active work wins over an
 * unknown sibling and unknown work prevents a false quiet result. The roster
 * order cannot affect the result.
 */
export function combinedLinkedRunState(
  sessions: readonly Pick<LinkedSession, "hasActiveRun" | "hasActiveSubagentRun" | "status" | "lastRun">[],
): LinkedRunState {
  let unknown = false;
  for (const session of sessions) {
    const state = linkedRunState(session);
    if (state === "active") return "active";
    if (state === "unknown") unknown = true;
  }
  if (unknown || sessions.length === 0) return "unknown";
  return "quiet";
}

/** What the list said about one session: a link, no link, or unknown. */
export type LinkedSessionState =
  | { readonly status: "linked"; readonly link: TicketSessionLink }
  | { readonly status: "absent" }
  | { readonly status: "unknown" };

export function linkedStateOfRow(row: unknown): LinkedSessionState {
  if (!isRecord(row)) return { status: "unknown" };
  const link = ticketLinkOfRow(row);
  if (link) return { status: "linked", link };
  const extensions = row.pluginExtensions;
  if (!Array.isArray(extensions)) {
    return row.rowMode === "compact" ? { status: "unknown" } : { status: "absent" };
  }
  return hasFactoryTicketEntry(extensions) ? { status: "unknown" } : { status: "absent" };
}

/** Whether an unreadable row has evidence that it could own this ticket. */
export function unknownRowCouldBelongToTicket(
  row: unknown,
  identity: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly sessionKey?: string;
  },
): boolean {
  if (linkedStateOfRow(row).status !== "unknown" || !isRecord(row)) return false;
  const key = typeof row.key === "string" ? row.key : "";
  if (key === identity.ticketId || (identity.sessionKey && key === identity.sessionKey)) {
    return true;
  }
  const label = typeof row.label === "string" ? row.label : "";
  if (label.startsWith(`${identity.ticketId} · `)) return true;
  const extensions = row.pluginExtensions;
  if (!Array.isArray(extensions)) return false;
  for (const entry of factoryTicketEntries(extensions)) {
    const value = entry.value;
    if (!isRecord(value) || value.ticketId !== identity.ticketId) continue;
    const workspaceId = typeof value.workspaceId === "string" ? value.workspaceId.trim() : "";
    if (!workspaceId || workspaceId === identity.workspaceId) return true;
  }
  return false;
}

export interface SessionListingPage {
  readonly sessions?: readonly unknown[];
  readonly hasMore?: boolean;
  readonly nextOffset?: number;
}

/**
 * A row the scan could not classify. These rows are never acted on: a compact
 * row hides its extensions, and a malformed link could name any ticket.
 */
export type UnknownSessionRowReason = "compact" | "invalid-link" | "missing-key" | "unreadable";

export interface UnknownSessionRow {
  readonly key?: string;
  readonly label?: string;
  readonly reason: UnknownSessionRowReason;
}

export interface LinkedSessionScan {
  readonly linked: LinkedSession[];
  readonly unknownRows: UnknownSessionRow[];
  /** Every readable session key, linked or not, for ownership conflict checks. */
  readonly sessionKeys: ReadonlySet<string>;
  /**
   * Every label the listing reported, including rows with no ticket link. The
   * start path needs it to choose a label that is free before creating.
   */
  readonly labels: ReadonlySet<string>;
  /** Unlinked labels that may still belong to an in-flight create. */
  readonly unsettledLabels: ReadonlySet<string>;
  readonly incomplete?: unknown;
}

export interface ReadLinksOptions {
  /**
   * Run state the caller already verified for a session key. The public plugin
   * runtime cannot derive it from the synchronous session listing.
   */
  readonly runStateOf?: (sessionKey: string) => boolean | undefined;
  readonly agentId?: string;
  /** Bounded pagination: a list that never ends must not hang a board. */
  readonly maxPages?: number;
  readonly pageSize?: number;
  readonly allowIncomplete?: boolean;
}

/**
 * Every ticket link this caller can see, keyed by workspace and ticket.
 *
 * Full rows are read page by page: the first page alone would miss links, and a
 * compact row is treated as unknown instead of overwriting a known link.
 */
export async function readLinkedSessions(
  client: SessionLinkClient,
  options: ReadLinksOptions = {},
): Promise<Map<string, LinkedSession>> {
  const links = new Map<string, LinkedSession>();
  for (const session of await readLinkedSessionRows(client, options)) {
    const identity = linkKey(session.link.workspaceId, session.link.ticketId, session.link.role ?? "primary");
    const existing = links.get(identity);
    if (!existing) {
      links.set(identity, session);
      continue;
    }
    // The map mirrors the backend reader: archived history never supersedes one
    // live link, while multiple simultaneous rows preserve the ambiguity for
    // every scheduler and recovery caller.
    if (existing.archived === false && session.archived === true) {
      continue;
    }
    if (existing.archived === true && session.archived === false) {
      links.set(identity, session);
      continue;
    }
    const preferred = existing.key.localeCompare(session.key) <= 0 ? existing : session;
    links.set(identity, { ...preferred, linkAmbiguous: true });
  }
  return links;
}

/**
 * Every linked session row the caller can see, duplicates included.
 *
 * The map above collapses rows per ticket; a caller that must not guess (the
 * Start resume) needs to notice that two live sessions claim the same ticket.
 */
export async function readLinkedSessionRows(
  client: SessionLinkClient,
  options: ReadLinksOptions = {},
): Promise<LinkedSession[]> {
  return (await readLinkedSessionScan(client, options)).linked;
}

/**
 * Every linked row plus the rows this scan could not classify.
 *
 * A full row without `pluginExtensions` reports no link and is skipped. A
 * compact row omits the extensions by contract, so its link state is unknown
 * and it is reported instead of being treated as unlinked (ob-3i5.72).
 */
export async function readLinkedSessionScan(
  client: SessionLinkClient,
  options: ReadLinksOptions = {},
): Promise<LinkedSessionScan> {
  const linked: LinkedSession[] = [];
  const unknownRows: UnknownSessionRow[] = [];
  const sessionKeys = new Set<string>();
  const labels = new Set<string>();
  const unsettledLabels = new Set<string>();
  const pageSize = Math.max(1, Math.min(200, options.pageSize ?? 100));
  const maxPages = Math.max(1, Math.min(50, options.maxPages ?? 20));
  let offset = 0;
  for (let page = 0; page < maxPages; page += 1) {
    let result: SessionListingPage;
    try {
      result = (await client.request("sessions.list", {
        archived: "all",
        limit: pageSize,
        offset,
        ...(options.agentId ? { agentId: options.agentId } : {}),
      })) as SessionListingPage;
    } catch (cause) {
      if (!options.allowIncomplete) throw cause;
      return { linked, unknownRows, sessionKeys, labels, unsettledLabels, incomplete: cause ?? true };
    }
    const rows = Array.isArray(result?.sessions) ? result.sessions : [];
    for (const row of rows) {
      if (!isRecord(row)) {
        unknownRows.push({ reason: "unreadable" });
        continue;
      }
      const label = typeof row.label === "string" ? row.label : "";
      if (label) labels.add(label);
      const key = typeof row.key === "string" ? row.key : "";
      if (key) sessionKeys.add(key);
      const strictState = linkedStateOfRow(row);
      const compatible = strictState.status === "unknown" ? compatibleTicketLinkOfRow(row) : null;
      const state: LinkedSessionState = compatible
        ? { status: "linked", link: compatible.link }
        : strictState;
      if (state.status === "unknown") {
        const reason: UnknownSessionRowReason = Array.isArray(row.pluginExtensions)
          ? "invalid-link"
          : row.rowMode === "compact"
            ? "compact"
            : "unreadable";
        unknownRows.push({ ...(key ? { key } : {}), ...(label ? { label } : {}), reason });
        continue;
      }
      if (state.status === "absent") {
        // A quiet archived row cannot be the idle live session between create and link.
        if (label && (row.archived !== true || row.hasActiveRun === true ||
            row.status === "queued" || row.status === "running")) {
          unsettledLabels.add(label);
        }
        continue;
      }
      const link = state.link;
      if (!key) {
        unknownRows.push({ reason: "missing-key" });
        continue;
      }
      const knownRunState = typeof row.hasActiveRun === "boolean"
        ? row.hasActiveRun
        : options.runStateOf?.(key);
      const checkout = managedCheckoutOfRow(row);
      linked.push({
        key,
        ...(typeof row.sessionId === "string" && row.sessionId
          ? { sessionId: row.sessionId }
          : {}),
        ...(typeof row.lastRunId === "string" && row.lastRunId
          ? { lastRunId: row.lastRunId }
          : {}),
        ...(typeof row.archived === "boolean" ? { archived: row.archived } : {}),
        ...(typeof knownRunState === "boolean"
          ? { hasActiveRun: knownRunState }
          : {}),
        ...(typeof row.hasActiveSubagentRun === "boolean"
          ? { hasActiveSubagentRun: row.hasActiveSubagentRun }
          : {}),
        ...(typeof row.abortedLastRun === "boolean" ? { abortedLastRun: row.abortedLastRun } : {}),
        ...(typeof row.status === "string" ? { status: row.status } : {}),
        ...(typeof row.updatedAt === "number" ? { updatedAt: row.updatedAt } : {}),
        ...(typeof row.lastActivityAt === "number"
          ? { lastActivityAt: row.lastActivityAt }
          : typeof row.lastInteractionAt === "number"
            ? { lastActivityAt: row.lastInteractionAt }
            : {}),
        ...(typeof row.lifecycleRevision === "string" && row.lifecycleRevision
          ? { lifecycleRevision: row.lifecycleRevision }
          : {}),
        link,
        ...(typeof row.parentSessionKey === "string" && row.parentSessionKey
          ? { parentSessionKey: row.parentSessionKey }
          : {}),
        ...(checkout?.path
          ? { worktreePath: checkout.path }
          : typeof row.worktreePath === "string" && row.worktreePath.startsWith("/")
            ? { worktreePath: row.worktreePath }
            : {}),
        ...(checkout?.branch
          ? { worktreeBranch: checkout.branch }
          : typeof row.worktreeBranch === "string" && row.worktreeBranch
            ? { worktreeBranch: row.worktreeBranch }
            : {}),
        ...(row.worktree !== undefined && !checkout
          ? { worktreeUnverified: true }
          : {}),
      });
    }
    if (!result || !Array.isArray(result.sessions)) {
      if (options.allowIncomplete) return { linked, unknownRows, sessionKeys, labels, unsettledLabels, incomplete: true };
      throw new Error("Session listing unavailable");
    }
    if (!result.hasMore) return { linked, unknownRows, sessionKeys, labels, unsettledLabels };
    if (!rows.length) {
      if (options.allowIncomplete) return { linked, unknownRows, sessionKeys, labels, unsettledLabels, incomplete: true };
      throw new Error("Incomplete session listing");
    }
    const next = typeof result.nextOffset === "number" ? result.nextOffset : offset + pageSize;
    if (next <= offset) {
      if (options.allowIncomplete) return { linked, unknownRows, sessionKeys, labels, unsettledLabels, incomplete: true };
      throw new Error("Incomplete session listing");
    }
    offset = next;
  }
  if (options.allowIncomplete) return { linked, unknownRows, sessionKeys, labels, unsettledLabels, incomplete: true };
  throw new Error("Session listing page budget exceeded");
}

function factoryTicketEntries(extensions: readonly unknown[]): Record<string, unknown>[] {
  return extensions.filter(
    (entry): entry is Record<string, unknown> =>
      isRecord(entry) &&
      entry.pluginId === FACTORY_TICKET_PLUGIN_ID &&
      entry.namespace === FACTORY_TICKET_NAMESPACE,
  );
}

function hasFactoryTicketEntry(extensions: readonly unknown[]): boolean {
  return factoryTicketEntries(extensions).length > 0;
}

/** Sessions already linked to one ticket, oldest launch first. */
export function linksForTicket(
  links: ReadonlyMap<string, LinkedSession>,
  workspaceId: string,
  ticketId: string,
): LinkedSession[] {
  const link = links.get(linkKey(workspaceId, ticketId));
  return link ? [link] : [];
}

/** Writes the link. This is the only authoritative record of the association. */
export async function linkSessionToTicket(
  client: SessionLinkClient,
  params: {
    readonly key: string;
    readonly link: TicketSessionLink;
    readonly agentId?: string;
  },
): Promise<void> {
  await client.request("sessions.pluginPatch", {
    key: params.key,
    ...(params.agentId ? { agentId: params.agentId } : {}),
    pluginId: FACTORY_TICKET_PLUGIN_ID,
    namespace: FACTORY_TICKET_NAMESPACE,
    value: params.link,
  });
}

export type LaunchFailure =
  | { readonly kind: "create"; readonly cause: unknown }
  | { readonly kind: "link"; readonly cause: unknown; readonly sessionKey: string }
  | { readonly kind: "send"; readonly cause: unknown; readonly sessionKey: string };

export interface LaunchRequest {
  readonly agentId: string;
  readonly label: string;
  readonly message: string | ((sessionKey: string) => string);
  readonly link: TicketSessionLink;
  readonly workdir?: string;
  /** Managed git worktree to create for this launch, using `workdir` as cwd. */
  readonly worktree?: { readonly baseRef?: string; readonly name: string };
  readonly group?: string;
  /** Exact parent selected from a complete session listing for a role child. */
  readonly parentSessionKey?: string;
  /** Reuse this key when a previous attempt already created the idle session. */
  readonly sessionKey?: string;
  readonly idempotencyKey?: string;
  /** Refuse a create response that resolves to an already-owned session. */
  readonly validateCreatedSessionKey?: (sessionKey: string) => void | Promise<void>;
  /**
   * Stop after create+link. The scheduled agent must send the prompt with its
   * attributed session-messaging tool; an agent-exec CLI send is refused.
   */
  readonly deferPrompt?: boolean;
  /** Test/dispatch seam: the final send remains on this one launch path. */
  readonly sendPrompt?: (request: {
    readonly sessionKey: string;
    readonly agentId: string;
    readonly message: string;
    readonly idempotencyKey?: string;
  }) => Promise<void>;
}

/**
 * Create idle, link, then prompt. The stages are sequential on purpose: the
 * prompt is the only step that starts agent work, so it goes last.
 */
export async function launchLinkedSession(
  client: SessionLinkClient,
  request: LaunchRequest,
): Promise<{ readonly sessionKey: string }> {
  if (!request.sessionKey && client.launchLinkedSession) {
    return client.launchLinkedSession(request);
  }
  let sessionKey = request.sessionKey;
  if (!sessionKey) {
    let created: { sessionKey?: unknown; key?: unknown } | undefined;
    const createParams = (parentSessionKey?: string) => ({
      agentId: request.agentId,
      label: request.label.slice(0, 120),
      ...(parentSessionKey ? { parentSessionKey } : {}),
      // Idle on purpose: the prompt waits for the link.
      ...(request.worktree
        ? {
            ...(request.workdir ? { cwd: request.workdir } : {}),
            worktree: true,
            ...(request.worktree.baseRef ? { worktreeBaseRef: request.worktree.baseRef } : {}),
            worktreeName: request.worktree.name,
          }
        : request.workdir
          ? { cwd: request.workdir }
          : {}),
      ...(request.group ? { category: request.group } : {}),
      ...(request.idempotencyKey ? { idempotencyKey: request.idempotencyKey } : {}),
    });
    try {
      created = (await client.request("sessions.create", createParams(request.parentSessionKey))) as {
        sessionKey?: unknown;
        key?: unknown;
      };
    } catch (cause) {
      if (request.parentSessionKey && /unknown parent session|parent session.*(?:not found|missing|does not exist)/i.test(
        cause instanceof Error ? cause.message : String(cause ?? ""),
      )) {
        try {
          const current = await readLinkedSessionScan(client);
          if (!current.incomplete && !current.unknownRows.length &&
              !current.sessionKeys.has(request.parentSessionKey)) {
            created = (await client.request("sessions.create", createParams())) as {
              sessionKey?: unknown;
              key?: unknown;
            };
          } else {
            throw cause;
          }
        } catch (retryCause) {
          if (retryCause === cause) throw retryCause;
          cause = retryCause;
        }
      }
      if (!created) {
        // The reason travels with the error: a rejected working directory must be
        // visible instead of looking like a generic failure.
        const reason = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
        throw Object.assign(new Error(`The session could not be created${reason}`), {
          code: "SESSION_FAILED",
          stage: "create" satisfies LaunchFailure["kind"],
          cause,
        });
      }
    }
    const key = created?.sessionKey ?? created?.key;
    if (typeof key !== "string" || !key) {
      throw Object.assign(new Error("The session was created without a key"), {
        code: "SESSION_FAILED",
        stage: "create" satisfies LaunchFailure["kind"],
      });
    }
    sessionKey = key;
  }

  await request.validateCreatedSessionKey?.(sessionKey);

  const role = request.link.role;
  const actorLink = role
    ? { ...request.link, actor: deliveryActor(role, request.agentId, sessionKey) }
    : request.link;
  try {
    await linkSessionToTicket(client, {
      key: sessionKey,
      agentId: request.agentId,
      link: actorLink,
    });
  } catch (cause) {
    const reason = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
    throw Object.assign(new Error(`The ticket link could not be stored${reason}`), {
      code: "LINK_FAILED",
      stage: "link" satisfies LaunchFailure["kind"],
      sessionKey,
      cause,
    });
  }

  if (request.deferPrompt) return { sessionKey };
  try {
    const message = typeof request.message === "function" ? request.message(sessionKey) : request.message;
    const send = {
      sessionKey,
      agentId: request.agentId,
      message,
      ...(request.idempotencyKey ? { idempotencyKey: `${request.idempotencyKey}:start` } : {}),
    };
    if (request.sendPrompt) {
      await request.sendPrompt(send);
    } else {
      await client.request("chat.send", { ...send, deliver: false });
    }
  } catch (cause) {
    const code = (cause as { code?: unknown } | undefined)?.code;
    if (code === "ORDER_RECONCILIATION_REQUIRED" || code === "DISPATCH_BUDGET_EXHAUSTED") {
      throw cause;
    }
    const reason = cause instanceof Error && cause.message ? `: ${cause.message}` : "";
    throw Object.assign(new Error(`The work prompt could not be sent${reason}`), {
      code: "MESSAGE_FAILED",
      stage: "send" satisfies LaunchFailure["kind"],
      sessionKey,
      cause,
    });
  }

  return { sessionKey };
}
