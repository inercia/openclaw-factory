/**
 * Rebuild the ticket→session index from the Gateway session store (ob-3i5.90).
 *
 * The browser reads session rows through `sessions.list`; a Gateway service has
 * the public session-store helper instead. Both must produce the same index, so
 * the stored value is validated by the same `ticketLinkOfRow` the browser uses:
 * the link is `pluginExtensions["factory"]["ticket"]`, and a row without it is
 * unknown, never "unlinked".
 */

import {
  MANAGED_BRANCH_PREFIX,
  compatibleTicketLinkOfRow,
  linkKey,
  managedCheckoutOfRow,
  reportInvalidTicketLink,
  ticketSlug,
  type LinkedSession,
  type SessionManagedCheckout,
} from "../../shared/session-link.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { SchedulerRuntimeLike } from "./scheduler-host.ts";

interface SchedulerRunWaitOutcome {
  readonly status?: string;
  readonly error?: string;
  readonly startedAt?: number;
  readonly endedAt?: number;
  readonly stopReason?: string;
  readonly livenessState?: string;
  readonly yielded?: boolean;
  readonly pendingError?: boolean;
  readonly timeoutPhase?: string;
  readonly providerStarted?: boolean;
}

function terminalRunOutcome(runId: string, run: SchedulerRunWaitOutcome): LinkedSession["lastRun"] {
  if (run.status !== "ok" && run.status !== "error" && run.status !== "timeout" && run.status !== "pending") {
    return undefined;
  }
  return {
    runId,
    status: run.status,
    ...(typeof run.error === "string" && run.error ? { error: run.error.slice(0, 500) } : {}),
    ...(typeof run.startedAt === "number" ? { startedAt: new Date(run.startedAt).toISOString() } : {}),
    ...(typeof run.endedAt === "number" ? { endedAt: new Date(run.endedAt).toISOString() } : {}),
    ...(typeof run.stopReason === "string" && run.stopReason ? { stopReason: run.stopReason } : {}),
    ...(typeof run.livenessState === "string" && run.livenessState ? { livenessState: run.livenessState } : {}),
    ...(typeof run.yielded === "boolean" ? { yielded: run.yielded } : {}),
    ...(typeof run.pendingError === "boolean" ? { pendingError: run.pendingError } : {}),
    ...(typeof run.timeoutPhase === "string" && run.timeoutPhase ? { timeoutPhase: run.timeoutPhase } : {}),
    ...(typeof run.providerStarted === "boolean" ? { providerStarted: run.providerStarted } : {}),
  };
}

interface SessionListRuntime {
  listSessionEntries?: (params?: {
    readonly agentId?: string;
  }) => ReadonlyArray<{ readonly sessionKey: string; readonly entry?: unknown }>;
}

function entryArchived(entry: Record<string, unknown>): boolean {
  return typeof entry.archivedAt === "number" && entry.archivedAt > 0;
}

/**
 * The checkout a managed session actually works in.
 *
 * A session entry records the primary repository root under `worktree.repoRoot`;
 * that is not a checkout of the ticket's work. The isolated checkout is
 * `spawnedCwd` (`sessionRoot` names the same directory when the host recorded
 * it). Falling back to the primary root would report main's HEAD as ticket work,
 * so a missing checkout stays unknown instead.
 */
function sessionWorktree(
  entry: Record<string, unknown>,
): { worktreePath?: string; worktreeBranch?: string } {
  const checkout = managedCheckoutOfRow(entry);
  if (!checkout) return {};
  return {
    worktreePath: checkout.path,
    ...(checkout.branch ? { worktreeBranch: checkout.branch } : {}),
  };
}

/** A live session that owns a managed checkout, without a ticket link of its own. */
export interface ManagedCheckoutOwner {
  readonly sessionKey: string;
  readonly worktreePath: string;
  readonly worktreeBranch?: string;
  readonly updatedAt?: number;
}

const CHECKOUT_KEY_SEPARATOR = "\u0000";

function managedBranchName(checkout: SessionManagedCheckout): string | undefined {
  const branch = checkout.branch;
  if (!branch || !branch.startsWith(MANAGED_BRANCH_PREFIX)) return undefined;
  const name = branch.slice(MANAGED_BRANCH_PREFIX.length);
  return name && !name.includes("/") ? name : undefined;
}

function checkoutKey(repositoryRoot: string, name: string): string {
  return `${repositoryRoot}${CHECKOUT_KEY_SEPARATOR}${name}`;
}

/**
 * Every live session that owns a managed checkout, keyed by source repository
 * and the ticket slug its branch carries.
 *
 * A subagent can own the checkout a ticket launch created and is then the only
 * row that records it, with no factory ticket extension. The branch is the
 * durable association: the host derives it from the ticket id, so it cannot
 * name an unrelated ticket by accident. An archived row proves nothing current
 * and is skipped; two live rows for one identity make the association unsafe,
 * so that key is dropped.
 */
export function readBackendManagedCheckouts(
  runtime: SchedulerRuntimeLike | undefined,
  agentIds: readonly string[] | null,
): Map<string, ManagedCheckoutOwner> {
  const list = (runtime?.agent?.session as SessionListRuntime | undefined)?.listSessionEntries;
  if (typeof list !== "function") return new Map();
  const index = new Map<string, ManagedCheckoutOwner>();
  const ambiguous = new Set<string>();
  const agents = agentIds && agentIds.length ? agentIds : [undefined];
  for (const agentId of agents) {
    let rows: ReadonlyArray<{ readonly sessionKey: string; readonly entry?: unknown }>;
    try {
      rows = list.call(runtime?.agent?.session, agentId ? { agentId } : {}) ?? [];
    } catch {
      continue;
    }
    for (const row of rows) {
      if (!row || typeof row.sessionKey !== "string" || !row.sessionKey) continue;
      if (!row.entry || typeof row.entry !== "object") continue;
      const entry = row.entry as Record<string, unknown>;
      if (entryArchived(entry)) continue;
      const checkout = managedCheckoutOfRow(entry);
      if (!checkout) continue;
      const name = managedBranchName(checkout);
      if (!name) continue;
      const key = checkoutKey(checkout.repositoryRoot, name);
      if (ambiguous.has(key)) continue;
      if (index.has(key)) {
        index.delete(key);
        ambiguous.add(key);
        continue;
      }
      index.set(key, {
        sessionKey: row.sessionKey,
        worktreePath: checkout.path,
        ...(checkout.branch ? { worktreeBranch: checkout.branch } : {}),
        ...(typeof entry.updatedAt === "number" ? { updatedAt: entry.updatedAt } : {}),
      });
    }
  }
  return index;
}

function samePath(left: string, right: string): boolean {
  const trim = (value: string) => (value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value);
  return trim(left) === trim(right);
}

/**
 * The one live checkout a ticket provably owns, or nothing.
 *
 * Verification is strict: the source repository must be the ticket's own and
 * the branch must name it, with an optional configured prefix. Two matches stay
 * unresolved because choosing one would silently abandon the other.
 */
export function managedCheckoutFor(
  owners: ReadonlyMap<string, ManagedCheckoutOwner>,
  query: { readonly repositoryRoot: string; readonly ticketId: string },
): ManagedCheckoutOwner | undefined {
  const slug = ticketSlug(query.ticketId);
  if (!slug) return undefined;
  let match: ManagedCheckoutOwner | undefined;
  for (const [key, owner] of owners) {
    const at = key.indexOf(CHECKOUT_KEY_SEPARATOR);
    if (at < 0) continue;
    const repositoryRoot = key.slice(0, at);
    const name = key.slice(at + 1);
    if (!samePath(repositoryRoot, query.repositoryRoot)) continue;
    if (name !== slug && !name.endsWith(`-${slug}`)) continue;
    if (match) return undefined;
    match = owner;
  }
  return match;
}

/** The durable primary session plus the checkout verified for it, if any. */
export interface PrimarySessionResolution {
  readonly sessionKey: string;
  readonly agentId?: string;
  readonly actor?: string;
  readonly runId?: string;
  readonly hasActiveRun?: boolean;
  readonly status?: string;
  readonly runStateError?: string;
  readonly ambiguous?: boolean;
  readonly linkedAt: string;
  readonly reviewer?: {
    readonly sessionKey: string;
    readonly agentId?: string;
    readonly actor?: string;
    readonly runId?: string;
    readonly hasActiveRun?: boolean;
    readonly status?: string;
    readonly runStateError?: string;
  };
  readonly reviewerAmbiguous?: boolean;
  readonly verifiedWorktree?: string;
  readonly verifiedWorktreeBranch?: string;
}

function agentIdOf(sessionKey: string): string | undefined {
  return sessionKey.match(/^agent:([^:]+):/)?.[1];
}

/**
 * Resolves the ticket's primary implementation session and its verified
 * worktree without weakening replacement provenance.
 *
 * A linked session stays the primary session; a checkout owned by a different
 * live session is not borrowed for it. Only when no live link exists does the
 * uniquely attributable managed checkout become the association, which is the
 * case a subagent-owned checkout leaves behind.
 */
export function resolvePrimarySessionLink(
  runtime: SchedulerRuntimeLike | undefined,
  agentIds: readonly string[] | null,
  input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly repositoryRoot?: string;
    readonly includeArchived?: boolean;
  },
  links: SessionLinkIndex = readBackendSessionLinks(runtime, agentIds),
): PrimarySessionResolution | undefined {
  const session = links.get(linkKey(input.workspaceId, input.ticketId));
  const reviewer = links.get(linkKey(input.workspaceId, input.ticketId, "reviewer"));
  const reviewerAmbiguous = reviewer?.linkAmbiguous === true;
  const reviewerResolution = reviewer && !reviewerAmbiguous && (!reviewer.archived || input.includeArchived)
    ? {
        sessionKey: reviewer.key,
        ...(agentIdOf(reviewer.key) ? { agentId: agentIdOf(reviewer.key) } : {}),
        ...(reviewer.link.actor ? { actor: reviewer.link.actor } : {}),
        ...(reviewer.lastRunId ?? reviewer.link.schedulerRunId
          ? { runId: reviewer.lastRunId ?? reviewer.link.schedulerRunId }
          : {}),
        ...(reviewer.hasActiveRun !== undefined ? { hasActiveRun: reviewer.hasActiveRun } : {}),
        ...(reviewer.status ? { status: reviewer.status } : {}),
        ...(reviewer.runStateError ? { runStateError: reviewer.runStateError } : {}),
      }
    : undefined;
  const checkout = input.repositoryRoot
    ? managedCheckoutFor(readBackendManagedCheckouts(runtime, agentIds), {
        repositoryRoot: input.repositoryRoot,
        ticketId: input.ticketId,
      })
    : undefined;
  if (session) {
    if (session.archived && !input.includeArchived) return undefined;
    const linkedAt = session.link.startedAt ||
      (typeof session.updatedAt === "number" ? new Date(session.updatedAt).toISOString() : "");
    if (!linkedAt) return undefined;
    const owned = checkout && checkout.sessionKey === session.key ? checkout : undefined;
    const worktreePath = session.worktreePath ?? owned?.worktreePath;
    const worktreeBranch = session.worktreePath
      ? session.worktreeBranch
      : owned?.worktreeBranch;
    const agentId = agentIdOf(session.key);
    return {
      sessionKey: session.key,
      ...(agentId ? { agentId } : {}),
      ...(session.link.actor ? { actor: session.link.actor } : {}),
      ...(session.lastRunId ?? session.link.schedulerRunId
        ? { runId: session.lastRunId ?? session.link.schedulerRunId }
        : {}),
      ...(session.hasActiveRun !== undefined ? { hasActiveRun: session.hasActiveRun } : {}),
      ...(session.status ? { status: session.status } : {}),
      ...(session.runStateError ? { runStateError: session.runStateError } : {}),
      ...(session.linkAmbiguous ? { ambiguous: true } : {}),
      linkedAt,
      ...(worktreePath ? { verifiedWorktree: worktreePath } : {}),
      ...(worktreeBranch ? { verifiedWorktreeBranch: worktreeBranch } : {}),
      ...(reviewerResolution ? { reviewer: reviewerResolution } : {}),
      ...(reviewerAmbiguous ? { reviewerAmbiguous: true } : {}),
    };
  }
  if (input.includeArchived || !checkout || typeof checkout.updatedAt !== "number") return undefined;
  const agentId = agentIdOf(checkout.sessionKey);
  return {
    sessionKey: checkout.sessionKey,
    ...(agentId ? { agentId } : {}),
    linkedAt: new Date(checkout.updatedAt).toISOString(),
    verifiedWorktree: checkout.worktreePath,
    ...(checkout.worktreeBranch ? { verifiedWorktreeBranch: checkout.worktreeBranch } : {}),
  };
}

/** Resolves delivery role provenance only from authoritatively hydrated runs. */
export async function resolvePrimarySessionLinkWithRunState(
  runtime: SchedulerRuntimeLike | undefined,
  agentIds: readonly string[] | null,
  input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly repositoryRoot?: string;
    readonly includeArchived?: boolean;
  },
): Promise<PrimarySessionResolution | undefined> {
  const links = await readBackendSessionLinksWithRunState(runtime, agentIds);
  return resolvePrimarySessionLink(runtime, agentIds, input, links);
}

/**
 * Reads every configured agent store. A failing store is skipped, which leaves
 * its links unknown for this pass; the caller must not treat that as "no link".
 */
export function readBackendSessionLinks(
  runtime: SchedulerRuntimeLike | undefined,
  agentIds: readonly string[] | null,
  requireComplete = false,
): SessionLinkIndex {
  const list = (runtime?.agent?.session as SessionListRuntime | undefined)?.listSessionEntries;
  if (typeof list !== "function") {
    if (requireComplete) throw new Error("session listing is unavailable");
    return new Map();
  }
  const index = new Map<string, LinkedSession>();
  const ambiguous = new Set<string>();
  const agents = agentIds && agentIds.length ? agentIds : [undefined];
  for (const agentId of agents) {
    let rows: ReadonlyArray<{ readonly sessionKey: string; readonly entry?: unknown }>;
    try {
      rows = list.call(runtime?.agent?.session, agentId ? { agentId } : {}) ?? [];
    } catch (error) {
      if (requireComplete) throw error;
      continue;
    }
    for (const row of rows) {
      if (!row || typeof row.sessionKey !== "string" || !row.entry || typeof row.entry !== "object") {
        continue;
      }
      const entry = row.entry as Record<string, unknown>;
      const extensions = entry.pluginExtensions;
      if (!extensions || typeof extensions !== "object") continue;
      const value = (extensions as Record<string, Record<string, unknown>>).factory?.ticket;
      if (value === undefined) continue;
      const compatible = compatibleTicketLinkOfRow({
        pluginExtensions: [
          { pluginId: "factory", namespace: "ticket", value },
        ],
      });
      if (!compatible) {
        reportInvalidTicketLink(value);
        continue;
      }
      const { link } = compatible;
      const session: LinkedSession = {
        key: row.sessionKey,
        ...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId } : {}),
        ...(typeof entry.lastRunId === "string" && entry.lastRunId
          ? { lastRunId: entry.lastRunId }
          : {}),
        link,
        ...(entryArchived(entry) ? { archived: true } : {}),
        ...(typeof entry.hasActiveRun === "boolean" ? { hasActiveRun: entry.hasActiveRun } : {}),
        ...(typeof entry.hasActiveSubagentRun === "boolean"
          ? { hasActiveSubagentRun: entry.hasActiveSubagentRun }
          : {}),
        ...(typeof entry.status === "string" ? { status: entry.status } : {}),
        ...(entry.abortedLastRun === true ? { abortedLastRun: true } : {}),
        ...(typeof entry.updatedAt === "number" ? { updatedAt: entry.updatedAt } : {}),
        ...(typeof entry.lastActivityAt === "number" ? { lastActivityAt: entry.lastActivityAt } :
          typeof entry.lastInteractionAt === "number" ? { lastActivityAt: entry.lastInteractionAt } : {}),
        ...(typeof entry.lifecycleRevision === "string"
          ? { lifecycleRevision: entry.lifecycleRevision }
          : {}),
        ...sessionWorktree(entry),
        ...(entry.worktree !== undefined && !managedCheckoutOfRow(entry)
          ? { worktreeUnverified: true }
          : {}),
      };
      const key = linkKey(link.workspaceId, link.ticketId, link.role ?? "primary");
      if (ambiguous.has(key)) continue;
      const previous = index.get(key);
      if (previous && previous.key !== session.key) {
        // Match the browser scan: a live link supersedes an archived historical
        // row. Only two simultaneously live rows make the association unsafe.
        if (previous.archived !== true && session.archived === true) continue;
        if (previous.archived === true && session.archived !== true) {
          index.set(key, session);
          continue;
        }
        // A duplicate primary is an occupied, unsafe identity even when this
        // reader is not otherwise strict. Keep a synthetic active row so an
        // absent-looking map can never trigger a second launch or prompt.
        index.set(key, {
          ...previous,
          hasActiveRun: true,
          linkAmbiguous: true,
          runStateError: "multiple live sessions claim this ticket role",
        });
        ambiguous.add(key);
        continue;
      }
      index.set(key, session);
    }
  }
  return index;
}

/**
 * Enrich persisted links with the authoritative state of the latest scheduler
 * run. Missing or unreadable state stays unknown; an idle session row alone is
 * not proof that a prompt can be sent safely.
 */
export async function readBackendSessionLinksWithRunState(
  runtime: SchedulerRuntimeLike | undefined,
  agentIds: readonly string[] | null,
  requireComplete = false,
): Promise<SessionLinkIndex> {
  const index = new Map(readBackendSessionLinks(runtime, agentIds, requireComplete));
  const unknown = (session: LinkedSession, reason: string): LinkedSession => {
    const { hasActiveRun: _untrustedRunState, ...rest } = session;
    return { ...rest, runStateError: reason };
  };
  const waitForRun = runtime?.subagent?.waitForRun as
    | ((params: { runId: string; timeoutMs?: number }) => Promise<SchedulerRunWaitOutcome>)
    | undefined;
  if (typeof waitForRun !== "function") {
    for (const [identity, session] of index) {
      if (session.hasActiveRun !== true && session.status !== "queued" && session.status !== "running") {
        index.set(identity, unknown(session, "authoritative scheduler run observation is unavailable"));
      }
    }
    return index;
  }
  for (const [identity, session] of index) {
    if (session.hasActiveRun === true) continue;
    if (session.status === "queued" || session.status === "running") continue;
    const runId = session.lastRunId ?? session.link.schedulerRunId;
    if (!runId) {
      index.set(identity, unknown(session, "no scheduler run id is recorded"));
      continue;
    }
    try {
      const run = await waitForRun.call(runtime?.subagent, { runId, timeoutMs: 1 });
      const status = run.status;
      const lastRun = terminalRunOutcome(runId, run);
      if (status === "queued" || status === "running") {
        index.set(identity, { ...session, status, hasActiveRun: true });
      } else if (status === "ok" || status === "error" || status === "timeout" || status === "completed") {
        index.set(identity, {
          ...session,
          status,
          hasActiveRun: false,
          ...(lastRun ? { lastRun } : {}),
        });
      } else if (status === "pending") {
        index.set(identity, unknown({
          ...session,
          status,
        }, "the scheduler run is pending observation"));
      } else {
        index.set(identity, unknown(session, "the scheduler run returned no status"));
      }
    } catch (error) {
      const message = error instanceof Error && error.message ? error.message : "";
      // A cancelled observation (connection abort or restart drain) says
      // nothing about the run itself: keep the state unknown and retryable.
      const reason = /observation cancelled/i.test(message)
        ? "run observation was cancelled; state is unknown and will be retried"
        : message || "the scheduler run could not be read";
      index.set(identity, unknown(session, reason));
    }
  }
  return index;
}
