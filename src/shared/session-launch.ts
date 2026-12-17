/**
 * Shared ticket-session API: reuse an idle live session, restore an archived
 * session, or create and link a session after authoritative exact resolution.
 * Explicit recovery may replace one named invalid primary and records that
 * prior identity on the new link; automatic callers remain fail-closed.
 * Callers supply the prompt and optional creation preparation, not policy.
 */

import {
  FACTORY_TICKET_NAMESPACE,
  FACTORY_TICKET_PLUGIN_ID,
  FACTORY_TICKET_SCHEMA_VERSION,
  launchLinkedSession,
  linkedRunState,
  readLinkedSessionScan,
  type TicketSessionLink,
  type TicketSessionRole,
  type LinkedSession,
  type SessionLinkClient,
} from "./session-link.ts";
import { decideOrder, type DispatchBudget } from "./dispatch-decision.ts";
import {
  formatPromptComment,
  isPromptDescriptor,
  type PromptDescriptor,
  type OrderKind,
  type OrderRecord,
} from "./order-record.ts";

import {
  parseWorktreeOwnerConflict,
  recoverStaleManagedWorktree,
  type StaleWorktreeRecovery,
} from "./worktree-recovery.ts";
import { readArchiveSession } from "./session-archive-guard.ts";

/** Labels longer than this are rejected by the Gateway, so suffixes must fit. */
export const SESSION_LABEL_LIMIT = 120;
export const SESSION_ACTIVE_MESSAGE =
  "The agent is still responding in this ticket’s session.";
/**
 * Role suffixes keep one ticket's sessions distinguishable in the sidebar and
 * let a launch spot an unlinked row that may already belong to its role.
 */
const ROLE_LABEL_SUFFIX: Readonly<Record<Exclude<TicketSessionRole, "primary">, string>> = {
  reviewer: " · review",
  integrator: " · integrate",
};

function ticketSessionLabel(ticketId: string, title: string, role: TicketSessionRole): string {
  const suffix = role === "primary" ? "" : ROLE_LABEL_SUFFIX[role];
  return (ticketId + " · " + title).slice(0, SESSION_LABEL_LIMIT - suffix.length) + suffix;
}

/** Whether a ticket label was produced for this role, not another one. */
function labelNamesRole(label: string, role: TicketSessionRole): boolean {
  const named = label.endsWith(ROLE_LABEL_SUFFIX.reviewer)
    ? "reviewer"
    : label.endsWith(ROLE_LABEL_SUFFIX.integrator)
      ? "integrator"
      : "primary";
  return named === role;
}

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    return String((error as { message?: unknown }).message ?? "");
  }
  return String(error ?? "");
}

/** The Gateway rejects a create whose label is already held, archived or not. */
export function isLabelInUse(error: unknown): boolean {
  return /label already in use/i.test(errorMessage(error));
}

function managedWorktreeConflict(
  error: unknown,
  name: string | undefined,
  sessionKeys: ReadonlySet<string>,
  listingIncomplete = false,
): Error | undefined {
  const parsed = parseWorktreeOwnerConflict(error, name);
  if (!parsed) return undefined;
  const { worktreeName: worktree, ownerKind, ownerId } = parsed;
  // The host stores session keys in lower case; an owner id recorded with other
  // casing still names that session.
  const ownerMissing = !listingIncomplete && ownerKind === "session" &&
    !sessionKeys.has(ownerId) &&
    ![...sessionKeys].some((key) => key.toLowerCase() === ownerId.toLowerCase());
  const explanation = ownerKind !== "session"
    ? `the Gateway still records ${ownerKind} owner ${ownerId}`
    : listingIncomplete
      ? `its owning session ${ownerId} could not be verified`
      : ownerMissing
      ? `its owning session ${ownerId} no longer exists`
      : `its owning session ${ownerId} still exists`;
  return coded(
    `Factory cannot start this managed checkout because worktree "${worktree}" is still reserved in the Gateway by another owner: ${explanation}. ` +
      (ownerMissing
        ? "Run `openclaw worktrees list --json`, verify that no unsaved work is retained, and use the read-only snapshot/target checks before an operator can remove the stale reservation with `openclaw worktrees retire-snapshot`."
        : ownerKind === "session"
          ? "Resume or reconcile that session before Start."
          : "Inspect and reconcile that reservation before Start.") +
      " No new session was created.",
    "WORKTREE_OWNER_CONFLICT",
    { worktreeName: worktree, ownerKind, ownerId, ownerMissing, cause: error },
  );
}

function coded(message: string, code: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(message), { code, ...extra });
}

function samePath(left: string, right: string): boolean {
  const trim = (value: string) => value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  return trim(left) === trim(right);
}

async function verifyLinkedManagedOwner(
  client: SessionLinkClient,
  session: LinkedSession,
  ticket: string,
): Promise<void> {
  if (session.worktreeUnverified) {
    throw coded(
      `Factory cannot verify the managed checkout recorded by session ${session.key} for ${ticket}; no prompt or restoration was attempted`,
      "SESSION_WORKTREE_UNVERIFIED",
      { sessionKey: session.key },
    );
  }
  if (!session.worktreePath) return;
  let payload: unknown;
  try {
    payload = await client.request("worktrees.list", {});
  } catch (cause) {
    throw coded(
      `Factory could not verify the managed worktree owner for ${ticket}; the session was not prompted or changed`,
      "SESSION_WORKTREE_UNVERIFIED",
      { sessionKey: session.key, cause },
    );
  }
  const rows = typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
    Array.isArray((payload as { worktrees?: unknown }).worktrees)
    ? (payload as { worktrees: readonly unknown[] }).worktrees
    : undefined;
  if (!rows) {
    throw coded(
      `Factory could not read the managed worktree registry for ${ticket}; the session was not prompted or changed`,
      "SESSION_WORKTREE_UNVERIFIED",
      { sessionKey: session.key },
    );
  }
  const matches = rows.filter((row): row is Record<string, unknown> => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const entry = row as Record<string, unknown>;
    return typeof entry.path === "string" && samePath(entry.path, session.worktreePath!) && entry.removedAt === undefined;
  });
  if (matches.length !== 1) {
    throw coded(
      `Factory could not find one active registry entry for ${ticket} at ${session.worktreePath}; preserve the link and ` +
      "checkout, inspect `openclaw worktrees list --json`, and follow the documented recovery procedure",
      "SESSION_WORKTREE_UNVERIFIED",
      { sessionKey: session.key },
    );
  }
  const ownerKind = matches[0]!.ownerKind;
  const ownerId = matches[0]!.ownerId;
  if (ownerKind !== "session" || typeof ownerId !== "string" || ownerId.toLowerCase() !== session.key.toLowerCase()) {
    throw coded(
      `Factory cannot prompt ${ticket}: managed worktree ${session.worktreePath} is owned by ` +
      `${typeof ownerKind === "string" ? ownerKind : "an unknown owner"} ` +
      `${typeof ownerId === "string" ? ownerId : "with no recorded id"}, not session ${session.key}. ` +
      "No prompt, session restore or ownership rewrite was attempted. Preserve both records and reconcile the original " +
      "ticket before following the documented replacement procedure.",
      "SESSION_WORKTREE_OWNER_CHANGED",
      { sessionKey: session.key, ownerKind, ownerId },
    );
  }
}

export type TicketSessionResolution = {
  readonly sessionKey: string;
  readonly resolution: "resumed" | "restored" | "created";
  /** Present only when this call released a stale managed worktree first. */
  readonly worktreeRecovery?: Extract<StaleWorktreeRecovery, { outcome: "recovered" }>;
};

/**
 * Repeated clicks must not send twice or restore twice. The maps belong to the
 * caller's transport so two pages do not share one process-wide guess.
 */
export interface TicketSessionGuard {
  readonly inflight: Map<string, Promise<TicketSessionResolution>>;
  readonly recent: Map<string, { readonly at: number; readonly key: string }>;
  readonly windowMs: number;
  readonly now: () => number;
}

export interface DispatchOrderContext {
  readonly status: string;
  readonly kind: OrderKind;
  /** Required: callers must state what they send; the class is never inferred. */
  readonly prompt: PromptDescriptor;
  readonly episode: string;
  readonly orders: readonly OrderRecord[];
  readonly budget: DispatchBudget;
  readonly now: number;
  /** Public, accepted-send audit record only; never internal protocol state. */
  readonly recordPrompt: (text: string) => Promise<void>;
  readonly cache: (order: {
    readonly id: string;
    readonly kind: OrderKind;
    readonly phase: string;
    readonly episode: string;
    readonly sessionKey: string;
    readonly state: "pending" | "sent" | "failed";
    readonly at: string;
    readonly prompt: PromptDescriptor;
    readonly acceptedAt?: string;
    readonly reason?: string;
  }) => Promise<void>;
}

export interface TicketSessionLaunchRequest {
  readonly client: SessionLinkClient;
  readonly agentId: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly title: string;
  /** Prompt for a session that already has history (live or restored). */
  readonly resumeMessage: string;
  /**
   * Prompt for a session created by this call. A function is evaluated only
   * when a session is really created, after `prepareCreate` resolved the
   * workspace, so the prompt can describe the checkout the host will use.
   */
  readonly createMessage: string | ((sessionKey: string) => string);
  /** Link fields other than the identity, which this module fills in. */
  readonly link: Omit<TicketSessionLink, "schemaVersion" | "workspaceId" | "ticketId">;
  readonly workdir?: string;
  readonly worktree?: { readonly baseRef?: string; readonly name: string };
  readonly group?: string;
  /** Exact implementation-session lineage facts used for a new delivery role. */
  readonly parentSession?: {
    readonly expectedSessionKey: string;
    readonly state: "present" | "confirmed_absent";
  };
  readonly idempotencyKey?: string;
  /** Manual Start may create despite an inconclusive listing. */
  readonly allowInconclusiveStart?: boolean;
  /** Refuse a concurrent rebind before resuming an exact durable role link. */
  readonly expectedSessionKey?: string;
  /** Explicit manual recovery may replace only this exact invalid link. */
  readonly replaceSessionKey?: string;
  /** Explicit recovery may create a replacement if exact restoration is refused. */
  readonly replaceOnRestoreFailure?: boolean;
  /**
   * Run state the caller already verified for this session key. Required when
   * the client cannot derive it from the listing (the public plugin runtime).
   */
  readonly runStateOf?: (sessionKey: string) => boolean | undefined;
  /**
   * Runs only when the decision is to create, before any session request. The
   * Start path uses it to inspect the workspace and claim the ticket in that
   * order, so a refused workspace never leaves the ticket in progress.
   */
  readonly prepareCreate?: () => Promise<PreparedCreate>;
  /** Reuse a session a previous attempt already created but could not link. */
  readonly createSessionKey?: string;
  readonly guard?: TicketSessionGuard;
  /** Records a diagnostic when duplicate links were converged. */
  readonly onLinksConverged?: (event: {
    readonly winner: string;
    readonly losers: readonly string[];
    readonly message: string;
  }) => Promise<void> | void;
  /**
   * Host-side claim for this ticket identity around resolve+create. Losers of a
   * live claim wait and re-scan; the claim is released in a finally block.
   */
  readonly claim?: TicketSessionClaim;
  /** Separates Start, unblock and prompt-action clicks for the same ticket. */
  readonly guardKey?: string;
  /**
   * Create and link only. The scheduled agent sends the prompt with its
   * attributed session-messaging tool; agent-exec CLI sends are refused.
   */
  readonly deferPrompt?: boolean;
  /** Durable two-phase order facts for every manual prompt on this path. */
  readonly reconcileUncertainSend?: boolean;
  readonly dispatch?: DispatchOrderContext | (() => Promise<DispatchOrderContext>);
}

/** Workspace and grouping facts that only the create path needs. */
export interface PreparedCreate {
  readonly workdir?: string;
  readonly worktree?: { readonly baseRef?: string; readonly name: string };
  readonly group?: string;
}

function linkMatches(session: LinkedSession, workspaceId: string, ticketId: string): boolean {
  return session.link.workspaceId === workspaceId && session.link.ticketId === ticketId;
}

/**
 * Resolves the ticket link to a usable session, restoring an archived one, and
 * creates only when nothing is linked. Repeated calls collapse into one.
 */
export function resolveTicketSession(
  request: TicketSessionLaunchRequest,
): Promise<TicketSessionResolution> {
  const guard = request.guard;
  if (!guard) return execute(request);
  const identity = guardIdentity(request);
  const pending = guard.inflight.get(identity);
  if (pending) return pending;
  const run = execute(request);
  guard.inflight.set(identity, run);
  const cleanup = () => {
    if (guard.inflight.get(identity) === run) guard.inflight.delete(identity);
  };
  void run.then(cleanup, cleanup);
  return run;
}

export type IntegrationSessionLaunchRequest = Omit<
  TicketSessionLaunchRequest,
  "link" | "parentSession"
> & {
  readonly retainedPrimarySessionKey: string;
  readonly link: Omit<
    TicketSessionLaunchRequest["link"],
    "role"
  >;
};

/**
 * The only create/resume entry point for delivery integration. The retained
 * implementation session is re-resolved from the complete host index before
 * creation, so unreadable or conflicting lineage never becomes an orphan
 * integrator. A complete index may still prove confirmed deletion and create
 * a deliberate top-level replacement through `resolveParentSessionKey`.
 */
export function resolveIntegrationSession(
  request: IntegrationSessionLaunchRequest,
): Promise<TicketSessionResolution> {
  if (!request.retainedPrimarySessionKey.trim()) {
    return Promise.reject(coded(
      "The exact retained primary implementation session is required before integration",
      "PARENT_SESSION_REQUIRED",
    ));
  }
  const { retainedPrimarySessionKey, link, ...rest } = request;
  return resolveTicketSession({
    ...rest,
    link: { ...link, role: "integrator" },
    parentSession: {
      expectedSessionKey: retainedPrimarySessionKey,
      // The resolver verifies the current state; this is only the retained
      // evidence identity and is never treated as a pre-scan truth.
      state: "present",
    },
    reconcileUncertainSend: true,
  });
}

/**
 * Serializes resolve+create for one ticket identity on the host. `run` waits
 * (bounded) for a live claim, then runs the work, and always releases.
 */
export interface TicketSessionClaim {
  run<T>(identity: string, work: () => Promise<T>): Promise<T>;
}

function execute(request: TicketSessionLaunchRequest): Promise<TicketSessionResolution> {
  return request.claim
    ? request.claim.run(ticketLinkIdentityOf(request), () => executeClaimed(request))
    : executeClaimed(request);
}

async function executeClaimed(request: TicketSessionLaunchRequest): Promise<TicketSessionResolution> {
  const { client, workspaceId, ticketId } = request;
  const scan = await readLinkedSessionScan(client, {
    // Cross-agent parents need the complete index. A same-agent role can use the
    // narrower scan without mistaking another agent's link for its parent.
    agentId: request.parentSession &&
      request.parentSession.expectedSessionKey.match(/^agent:([^:]+):/)?.[1]?.toLowerCase() !==
        request.agentId.toLowerCase()
      ? undefined
      : request.agentId,
    allowIncomplete: request.allowInconclusiveStart,
    ...(request.runStateOf ? { runStateOf: request.runStateOf } : {}),
  }).catch((cause: unknown) => {
    throw unreadableLink(cause);
  });
  const role = request.link.role ?? "primary";
  let linkedRows = scan.linked.filter(
    (row) => linkMatches(row, workspaceId, ticketId) && (row.link.role ?? "primary") === role,
  );
  // A readable duplicate set converges on one deterministic winner. A listing
  // that is partial or has opaque rows may hide a better winner: refuse then.
  if (linkedRows.length > 1) {
    if (scan.incomplete || scan.unknownRows.length) {
      throw coded(
        "More than one session is linked to this ticket and the listing is incomplete. Resolve the duplicate links before continuing.",
        "AMBIGUOUS_LINK",
      );
    }
    linkedRows = [await convergeLinks(request, linkedRows)];
  }
  if (request.replaceSessionKey && linkedRows.length === 1 &&
      linkedRows[0]?.key === request.replaceSessionKey) {
    linkedRows = [];
  }
  if (request.expectedSessionKey && linkedRows.some((row) => row.key !== request.expectedSessionKey)) {
    throw coded(
      "The durable ticket session changed after planning. Re-read the phase and choose the exact current link explicitly.",
      "SESSION_LINK_CHANGED",
    );
  }
  const liveLinked = linkedRows.filter((row) => row.archived !== true);

  const live = liveLinked[0];
  if (request.expectedSessionKey && !linkedRows.some((row) => row.key === request.expectedSessionKey)) {
    throw coded(
      "The expected ticket session is missing. No replacement session was created.",
      "SESSION_LINK_CHANGED",
    );
  }
  // Reconcile the retained parent even when the role session already exists.
  // A live primary changed since dispatch is never allowed to authorize reuse of
  // a session linked to the prior implementation lineage.
  const parentSessionKey = await resolveParentSessionKey(request, scan);
  if (live) await verifyLinkedManagedOwner(request.client, live, `${request.workspaceId}/${request.ticketId}`);
  if (live && parentSessionKey && live.parentSessionKey && live.parentSessionKey !== parentSessionKey) {
    throw coded(
      `The retained ${role} session is not nested under the exact primary implementation session. Reconcile its parent before dispatch.`,
      "PARENT_SESSION_CHANGED",
    );
  }
  if (live && parentSessionKey && !live.parentSessionKey && linkedRunState(live) === "quiet") {
    if (!request.client.reconcileParentSession) {
      throw coded(
        `The retained ${role} session is not nested under the exact primary implementation session. Reconcile its parent before dispatch.`,
        "PARENT_SESSION_MISSING",
      );
    }
    await request.client.reconcileParentSession({
      agentId: request.agentId,
      sessionKey: live.key,
      parentSessionKey,
    });
  }
  if (live) {
    await sendToLinkedSession(request, live, "live");
    return { sessionKey: live.key, resolution: "resumed" };
  }

  // Archived links still exist and still hold their labels. Restoring keeps the
  // conversation history and removes the need for a new label altogether.
  if (linkedRows.length) {
    const archived = linkedRows[0];
    if (!archived) {
      throw coded("The archived session link could not be read", "SESSION_RESTORE_FAILED");
    }
    if (!archived.sessionId) {
      throw coded(
        "The archived session linked to this ticket has no observed session id, so it cannot be restored safely. Refresh the board and try again; no new session was created.",
        "SESSION_RESTORE_FAILED",
        { sessionKey: archived.key, reason: "missing-session-id" },
      );
    }
    await verifyLinkedManagedOwner(request.client, archived, `${request.workspaceId}/${request.ticketId}`);
    if (parentSessionKey && archived.parentSessionKey && archived.parentSessionKey !== parentSessionKey) {
      throw coded(
        `The retained archived ${role} session is not nested under the exact primary implementation session. Reconcile its parent before restoration.`,
        "PARENT_SESSION_CHANGED",
      );
    }
    if (parentSessionKey && !archived.parentSessionKey) {
      if (!request.client.reconcileParentSession) {
        throw coded(
          `The retained archived ${role} session is not nested under the exact primary implementation session. Reconcile its parent before restoration.`,
          "PARENT_SESSION_MISSING",
        );
      }
      await request.client.reconcileParentSession({
        agentId: request.agentId,
        sessionKey: archived.key,
        parentSessionKey,
      });
    }
    let restorationError: unknown;
    try {
      await client.request("sessions.patch", {
        key: archived.key,
        expectedSessionId: archived.sessionId,
        archived: false,
        ...(request.group ? { category: request.group } : {}),
      });
    } catch (cause) {
      restorationError = cause;
    }
    const restored = await verifyRestoredSession(request.client, archived);
    if (!restored) {
      if (!request.replaceOnRestoreFailure) {
        throw coded(
          `The archived session linked to this ticket could not be restored: ${errorMessage(restorationError) || "the live session did not converge before the restore fence"}. No new session was created.`,
          "SESSION_RESTORE_FAILED",
          { sessionKey: archived.key, cause: restorationError },
        );
      }
      // The exact archived row remains untouched. A successful create is
      // converged against it below; a failed create leaves the old evidence.
      linkedRows = [];
    } else {
      await sendToLinkedSession(request, archived, "restored");
      return { sessionKey: archived.key, resolution: "restored" };
    }
  }

  if (hasBlockingUnknownRows(request, scan) && !request.allowInconclusiveStart) throw unreadableLink();
  if (request.expectedSessionKey && !request.replaceOnRestoreFailure) {
    throw coded(
      "The expected ticket session is missing. No replacement session was created.",
      "SESSION_LINK_CHANGED",
    );
  }
  if (!request.agentId) {
    throw coded("Assign the ticket first: " + ticketId + " has no assignee now", "UNASSIGNED");
  }
  // Live unlinked rows may be between create and link, even after a title change.
  if (!request.createSessionKey &&
      [...scan.unsettledLabels].some((label) =>
        label.startsWith(ticketId + " · ") && labelNamesRole(label, role),
      )) {
    throw labelConflict();
  }
  // Archived unlinked rows and links for other factory only reserve their labels.
  // Choose from the scan, never retry a create-time collision with a new label.
  const base = ticketSessionLabel(ticketId, request.title, role);
  let label = base;
  for (let index = 2; !scan.incomplete && !scan.unknownRows.length && scan.labels.has(label); index += 1) {
    const suffix = ` (${index})`;
    label = base.slice(0, SESSION_LABEL_LIMIT - suffix.length) + suffix;
  }
  const prepared = await request.prepareCreate?.();
  try {
    return await convergeAfterCreate(request, await create(request, prepared, label, parentSessionKey, scan));
  } catch (cause) {
    if (isLabelInUse(cause)) throw labelConflict();
    const conflict = managedWorktreeConflict(
      cause,
      prepared?.worktree?.name ?? request.worktree?.name,
      scan.sessionKeys,
      Boolean(scan.incomplete),
    );
    if (conflict) {
      const recovered = scan.incomplete
        ? undefined
        : await recoverStaleWorktreeAndRetry(request, prepared, label, conflict, parentSessionKey, scan);
      if (recovered) return recovered;
    }
    throw conflict ?? cause;
  }
}

function ticketLinkIdentityOf(request: TicketSessionLaunchRequest): string {
  return `${request.workspaceId}#${request.ticketId}#${request.link.role ?? "primary"}`;
}

/** Newest launch first; the session key is the final deterministic tie-break. */
function compareWinner(a: LinkedSession, b: LinkedSession): number {
  const started = (row: LinkedSession) => Date.parse(row.link.startedAt) || 0;
  return (
    started(b) - started(a) ||
    (b.updatedAt ?? 0) - (a.updatedAt ?? 0) ||
    (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  );
}

/**
 * Chooses the winner of a readable duplicate set: live links before archived
 * ones, the delivery-evidence session when it is among them, otherwise the most
 * recent. Exported for tests of the deterministic order.
 */
export function chooseWinningLink(
  rows: readonly LinkedSession[],
  preferredKey?: string,
): LinkedSession {
  const live = rows.filter((row) => row.archived !== true);
  const pool = live.length ? live : rows;
  const preferred = preferredKey ? pool.find((row) => row.key === preferredKey) : undefined;
  return preferred ?? [...pool].sort(compareWinner)[0]!;
}

/**
 * Unlinks and archives every loser of a duplicate set, keeping transcripts and
 * never prompting them. The winner is returned. Failures leave the loser as is
 * and are reported through the diagnostic; the winner still resolves.
 */
async function convergeLinks(
  request: TicketSessionLaunchRequest,
  rows: readonly LinkedSession[],
): Promise<LinkedSession> {
  const winner = chooseWinningLink(rows, request.expectedSessionKey);
  const losers = rows.filter((row) => row.key !== winner.key);
  const failures: string[] = [];
  for (const loser of losers) {
    try {
      await request.client.request("sessions.pluginPatch", {
        key: loser.key,
        ...(request.agentId ? { agentId: request.agentId } : {}),
        pluginId: FACTORY_TICKET_PLUGIN_ID,
        namespace: FACTORY_TICKET_NAMESPACE,
        unset: true,
      });
      if (loser.archived !== true && loser.sessionId) {
        await request.client.request("sessions.patch", {
          key: loser.key,
          expectedSessionId: loser.sessionId,
          archived: true,
        });
      }
    } catch (cause) {
      failures.push(`${loser.key}: ${errorMessage(cause) || "unknown error"}`);
    }
  }
  const message =
    `Duplicate ticket session links for ${ticketLinkIdentityOf(request)} converged: kept ${winner.key}; ` +
    `unlinked and archived ${losers.map((row) => row.key).join(", ")}` +
    (failures.length ? `; failures: ${failures.join("; ")}` : "");
  try {
    await request.onLinksConverged?.({ winner: winner.key, losers: losers.map((row) => row.key), message });
  } catch (error) {
    console.warn("[factory] Link convergence diagnostic could not be recorded", error);
  }
  console.warn("[factory] " + message);
  return winner;
}

/**
 * A lost create race can leave two live links. Re-read once after a create and
 * converge on the deterministic winner; an unreadable listing keeps the created
 * session, because no winner can be proven.
 */
async function convergeAfterCreate(
  request: TicketSessionLaunchRequest,
  created: TicketSessionResolution,
): Promise<TicketSessionResolution> {
  try {
    const scan = await readLinkedSessionScan(request.client, {
      agentId: request.agentId,
      ...(request.runStateOf ? { runStateOf: request.runStateOf } : {}),
    });
    if (scan.incomplete || scan.unknownRows.length) return created;
    const role = request.link.role ?? "primary";
    const rows = scan.linked.filter(
      (row) =>
        linkMatches(row, request.workspaceId, request.ticketId) &&
        (row.link.role ?? "primary") === role &&
        row.archived !== true,
    );
    if (rows.length < 2) return created;
    const winner = await convergeLinks(request, rows);
    return winner.key === created.sessionKey ? created : { ...created, sessionKey: winner.key };
  } catch (error) {
    console.warn("[factory] Post-create link convergence skipped", error);
    return created;
  }
}

/**
 * A worktree name held by a deleted session is verified and released, then the
 * create is retried exactly once. Any refusal keeps the original conflict and
 * adds the inspected reason; a second conflict also surfaces that original
 * error, never a new recovery attempt.
 */
async function recoverStaleWorktreeAndRetry(
  request: TicketSessionLaunchRequest,
  prepared: PreparedCreate | undefined,
  label: string,
  conflict: Error,
  parentSessionKey?: string,
  scan?: Awaited<ReturnType<typeof readLinkedSessionScan>>,
): Promise<TicketSessionResolution | undefined> {
  const facts = conflict as Error & {
    worktreeName?: string;
    ownerKind?: string;
    ownerId?: string;
    ownerMissing?: boolean;
  };
  if (
    facts.ownerKind !== "session" ||
    facts.ownerMissing !== true ||
    !facts.worktreeName ||
    !facts.ownerId
  ) {
    return undefined;
  }
  const worktree = prepared?.worktree ?? request.worktree;
  const recovery = await recoverStaleManagedWorktree({
    client: {
      request: async <T = unknown>(method: string, params?: unknown): Promise<T> =>
        (await request.client.request(method, params)) as T,
    },
    workspaceId: request.workspaceId,
    name: facts.worktreeName,
    ownerId: facts.ownerId,
    ...(worktree?.baseRef ? { baseRef: worktree.baseRef } : {}),
  });
  if (recovery.outcome !== "recovered") {
    throw Object.assign(conflict, {
      recoveryReason: recovery.reason,
      message: `${conflict.message} Recovery was not attempted: ${recovery.reason}.`,
    });
  }
  try {
    const retried = await create(request, prepared, label, parentSessionKey, scan);
    return { ...retried, worktreeRecovery: recovery };
  } catch (retryCause) {
    if (isLabelInUse(retryCause)) throw labelConflict();
    if (parseWorktreeOwnerConflict(retryCause, facts.worktreeName)) throw conflict;
    throw retryCause;
  }
}

async function verifyRestoredSession(
  client: SessionLinkClient,
  session: LinkedSession,
): Promise<boolean> {
  for (const waitMs of [0, 20, 60, 120]) {
    if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
    const direct = await readArchiveSession({
      request: async <T = unknown>(method: string, params?: unknown): Promise<T> =>
        (await client.request(method, params)) as T,
    }, session.key);
    if (direct.status === "missing") return false;
    if (direct.status === "found" && direct.session.archived === false &&
        direct.session.sessionId === session.sessionId) {
      return true;
    }
    try {
      const scan = await readLinkedSessionScan(client);
      const row = scan.linked.find((candidate) => candidate.key === session.key);
      if (row?.archived === false && row.sessionId === session.sessionId) return true;
    } catch {
      // A bounded direct read is the authority; an incomplete fallback is not.
    }
  }
  return false;
}

function unreadableLink(cause?: unknown): Error {
  return coded(
    "The session link could not be verified. Refresh the board and reconcile existing sessions before retrying.",
    "LINK_UNKNOWN",
    { cause },
  );
}

function labelConflict(): Error {
  return coded(
    "A session already uses this ticket's label. Reconcile that session before retrying.",
    "SESSION_LABEL_CONFLICT",
  );
}

/**
 * Sends the wake-up to a session that already exists. A live session may be
 * active or in an unknown state and is then refused; a session restored in this
 * call was fenced by the archive, so only a repeat guard applies.
 */
async function sendToLinkedSession(
  request: TicketSessionLaunchRequest,
  session: LinkedSession,
  mode: "live" | "restored",
): Promise<void> {
  if (request.deferPrompt) return;
  const { client } = request;
  await verifyLinkedManagedOwner(client, session, `${request.workspaceId}/${request.ticketId}`);
  const identity = guardIdentity(request);
  if (mode === "live") {
    const state = linkedRunState(session);
    if (state === "active") {
      throw coded(
        SESSION_ACTIVE_MESSAGE,
        "SESSION_ACTIVE",
      );
    }
    if (state === "unknown") {
      throw coded(
        "The linked session's run state is unavailable. Refresh the board before retrying; no prompt was sent.",
        "SESSION_STATE_UNKNOWN",
      );
    }
    if (request.group && session.sessionId) {
      await client.request("sessions.patch", {
        key: session.key,
        expectedSessionId: session.sessionId,
        archived: false,
        category: request.group,
      });
    }
  }
  const guard = request.guard;
  const previous = guard?.recent.get(identity);
  // Guarded actions avoid a second prompt while the listing catches up.
  if (
    previous?.key === session.key &&
    nowOf(guard) - previous.at < (guard?.windowMs ?? 0)
  ) {
    throw coded(
      "A wake-up was just sent to this session. Wait for it to respond before sending another.",
      "RESUME_RECENT",
    );
  }
  try {
    await sendPrompt(request, session.key, request.resumeMessage, async (message, orderId) => {
      return client.request("sessions.send", {
        key: session.key,
        message,
        idempotencyKey: `factory-order:${orderId}`,
      });
    });
  } catch (cause) {
    const code = (cause as { code?: unknown } | undefined)?.code;
    if (
      code === "ORDER_RECONCILIATION_REQUIRED" ||
      code === "ORDER_LEDGER_UNAVAILABLE" ||
      code === "ORDER_INTENT_WRITE_FAILED" ||
      code === "DISPATCH_BUDGET_EXHAUSTED" ||
      code === "SESSION_ACTIVE" ||
      code === "SESSION_STATE_UNKNOWN"
    ) {
      if (code === "ORDER_RECONCILIATION_REQUIRED") {
        Object.assign(cause as object, { stage: "send", sessionKey: session.key });
      }
      throw cause;
    }
    throw coded(
      `The wake-up could not be sent to the linked session: ${errorMessage(cause)}. Reuse that session when retrying; no replacement was created.`,
      "MESSAGE_FAILED",
      { stage: "send", sessionKey: session.key, cause },
    );
  }
  guard?.recent.set(identity, { at: nowOf(guard), key: session.key });
}

async function sendPrompt(
  request: TicketSessionLaunchRequest,
  sessionKey: string,
  originalMessage: string,
  send: (message: string, orderId: string) => Promise<unknown>,
): Promise<void> {
  const dispatch = typeof request.dispatch === "function"
    ? await request.dispatch()
    : request.dispatch;
  if (!dispatch) {
    try {
      await send(originalMessage, request.idempotencyKey ?? `legacy-${Date.now()}`);
    } catch (error) {
      const code = (error as { code?: unknown } | undefined)?.code;
      if (request.reconcileUncertainSend && code !== "SEND_REJECTED") {
        throw coded(
          "The Gateway did not confirm dispatch. Reconcile the original prompt before retrying.",
          "ORDER_RECONCILIATION_REQUIRED",
          { cause: error },
        );
      }
      throw error;
    }
    return;
  }
  const decision = decideOrder({
    status: dispatch.status,
    kind: dispatch.kind,
    episode: dispatch.episode,
    linkState: "live",
    sessionKey,
    runState: "quiet",
    orders: dispatch.orders,
    budget: dispatch.budget,
    now: dispatch.now,
    ticketId: request.ticketId,
    title: request.title,
    nudgePrompt: originalMessage,
  });
  if (decision.action === "refuse") throw coded(decision.reason, decision.code);
  if (decision.action === "reconcile") {
    throw coded(decision.reason, "ORDER_RECONCILIATION_REQUIRED", {
      pendingOrderId: decision.pendingOrderId,
    });
  }
  if (decision.action === "escalate") {
    throw coded(decision.reason, "DISPATCH_BUDGET_EXHAUSTED");
  }

  if (!isPromptDescriptor(dispatch.prompt)) {
    throw coded("The prompt descriptor is invalid; no prompt was sent", "ORDER_PROMPT_DESCRIPTOR_INVALID");
  }
  const id = dispatchOrderId(dispatch, sessionKey);
  const at = new Date(dispatch.now).toISOString();
  try {
    await dispatch.cache({
      id,
      kind: dispatch.kind,
      phase: dispatch.status,
      episode: dispatch.episode,
      sessionKey,
      state: "pending",
      at,
      prompt: dispatch.prompt,
    });
  } catch (error) {
    throw coded(
      "The dispatch intent could not be recorded; no prompt was sent",
      "ORDER_INTENT_WRITE_FAILED",
      { cause: error },
    );
  }
  let deduplicated = false;
  try {
    const accepted = await send(decision.action === "nudge" ? decision.message : originalMessage, id);
    deduplicated = typeof accepted === "object" && accepted !== null &&
      (accepted as { deduplicated?: unknown }).deduplicated === true;
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    if (request.reconcileUncertainSend && code !== "SEND_REJECTED") {
      throw coded(
        "The Gateway did not confirm dispatch. Reconcile the original prompt before retrying.",
        "ORDER_RECONCILIATION_REQUIRED",
        { pendingOrderId: id, cause: error },
      );
    }
    try {
      const failedAt = new Date(dispatch.now).toISOString();
      await dispatch.cache({
        id,
        kind: dispatch.kind,
        phase: dispatch.status,
        episode: dispatch.episode,
        sessionKey,
        state: "failed",
        at: failedAt,
        prompt: dispatch.prompt,
        reason: failureReason(error),
      });
    } catch (outcomeError) {
      console.warn("[factory] Dispatch failed outcome could not be recorded", outcomeError);
    }
    throw error;
  }
  try {
    if (!deduplicated) {
      const promptRecord = formatPromptComment(dispatch.prompt);
      if (!promptRecord) throw new TypeError("Invalid public prompt record");
      await dispatch.recordPrompt(promptRecord);
    }
    await dispatch.cache({
      id,
      kind: dispatch.kind,
      phase: dispatch.status,
      episode: dispatch.episode,
      sessionKey,
      state: "sent",
      at,
      prompt: dispatch.prompt,
      acceptedAt: at,
    });
  } catch (error) {
    console.warn("[factory] Dispatch outcome could not be recorded", error);
  }
}

const DISPATCH_ID_WINDOW_MS = 15_000;

function fnv1a64(input: string): string {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(input)) {
    hash ^= BigInt(byte);
    hash = BigInt.asUintN(64, hash * 0x100000001b3n);
  }
  return hash.toString(16).padStart(16, "0");
}

/**
 * Stable UUID-shaped identity for concurrent tabs in one send-guard window.
 * The same order therefore also produces the same Gateway idempotency key.
 */
export function dispatchOrderId(
  dispatch: Pick<DispatchOrderContext, "kind" | "episode" | "now">,
  sessionKey: string,
): string {
  const hash = fnv1a64([
    dispatch.kind,
    dispatch.episode,
    sessionKey,
    Math.floor(dispatch.now / DISPATCH_ID_WINDOW_MS),
  ].join("\0"));
  return `00000000-${hash.slice(0, 4)}-4000-8000-${hash.slice(4, 16)}`;
}

function failureReason(error: unknown): string {
  const value = error as { code?: unknown } | undefined;
  const code = typeof value?.code === "string" && value.code ? value.code : "send_failed";
  return code.toLowerCase().replace(/[^a-z0-9_.-]+/g, "_").slice(0, 64) || "send_failed";
}

function nowOf(guard: TicketSessionGuard | undefined): number {
  return guard?.now() ?? Date.now();
}

function guardIdentity(request: TicketSessionLaunchRequest): string {
  return request.guardKey ?? `${request.workspaceId}#${request.ticketId}#${request.link.role ?? "primary"}`;
}

async function create(
  request: TicketSessionLaunchRequest,
  prepared: PreparedCreate | undefined,
  label: string,
  parentSessionKey?: string,
  scan?: Awaited<ReturnType<typeof readLinkedSessionScan>>,
): Promise<TicketSessionResolution> {
  const workdir = prepared?.workdir ?? request.workdir;
  const worktree = prepared?.worktree ?? request.worktree;
  const group = prepared?.group ?? request.group;
  // Resolved here, not by the caller: the workspace plan exists only after
  // `prepareCreate`, which runs immediately before this function.
  try {
    const launched = await launchLinkedSession(request.client, {
      agentId: request.agentId,
      label,
      message: request.createMessage,
      ...(request.createSessionKey ? { sessionKey: request.createSessionKey } : {}),
      link: {
        schemaVersion: FACTORY_TICKET_SCHEMA_VERSION,
        workspaceId: request.workspaceId,
        ticketId: request.ticketId,
        ...request.link,
      },
      ...(workdir ? { workdir } : {}),
      ...(worktree ? { worktree } : {}),
      ...(group ? { group } : {}),
      ...(parentSessionKey ? { parentSessionKey } : {}),
      ...(request.idempotencyKey
        ? { idempotencyKey: `${request.idempotencyKey}` }
        : {}),
      ...(scan ? {
        validateCreatedSessionKey: async (sessionKey: string) => {
          const role = request.link.role ?? "primary";
          const existing = scan.linked.find((row) => row.key === sessionKey);
          if (existing && (
            existing.link.workspaceId !== request.workspaceId ||
            existing.link.ticketId !== request.ticketId ||
            (existing.link.role ?? "primary") !== role
          )) {
            throw Object.assign(new Error(
              `The session create for ${request.workspaceId}/${request.ticketId} returned ${sessionKey}, ` +
              `which is already linked to ${existing.link.workspaceId}/${existing.link.ticketId}; ` +
              "reconcile the retained links before retrying",
            ), {
              code: "SESSION_LINK_CONFLICT",
              sessionKey,
            });
          }
          const unreadable = scan.unknownRows.find((row) => row.key === sessionKey);
          if (unreadable) {
            throw Object.assign(new Error(
              `The session create for ${request.workspaceId}/${request.ticketId} returned ${sessionKey}, ` +
              "whose Factory ticket link is unreadable; no link was overwritten",
            ), {
              code: "SESSION_LINK_CONFLICT",
              sessionKey,
            });
          }
        },
      } : {}),
      ...(request.deferPrompt ? { deferPrompt: true } : {}),
      ...(request.dispatch
        ? {
            sendPrompt: async (prompt: {
              readonly sessionKey: string;
              readonly agentId: string;
              readonly message: string;
              readonly idempotencyKey?: string;
            }) => {
              await sendPrompt(
                request,
                prompt.sessionKey,
                prompt.message,
                async (message, orderId) => {
                  return request.client.request("chat.send", {
                    ...prompt,
                    message,
                    idempotencyKey: `factory-order:${orderId}`,
                    deliver: false,
                  });
                },
              );
            },
          }
        : {}),
    });
    return { sessionKey: launched.sessionKey, resolution: "created" };
  } catch (error) {
    // Only a failure after the create owns a session that can be finished
    // later; the caller must not confuse it with a resume of an existing one.
    if (error instanceof Error) Object.assign(error, { launchCreated: true });
    throw error;
  }
}

async function resolveParentSessionKey(
  request: TicketSessionLaunchRequest,
  scan: Awaited<ReturnType<typeof readLinkedSessionScan>>,
): Promise<string | undefined> {
  const parent = request.parentSession;
  if (!parent) return undefined;
  const role = request.link.role ?? "primary";
  if (role !== "reviewer" && role !== "integrator") {
    throw coded(
      "Only a dedicated delivery role session may be created as an implementation child",
      "PARENT_SESSION_INVALID",
    );
  }
  if (scan.incomplete || hasBlockingUnknownRows(request, scan)) throw unreadableLink();
  const rows = scan.linked.filter((row) =>
    linkMatches(row, request.workspaceId, request.ticketId) &&
    (row.link.role ?? "primary") === "primary",
  );
  if (rows.length > 1) {
    throw coded(
      `More than one primary implementation session is linked to this ticket. Reconcile the links before creating the ${role}.`,
      "AMBIGUOUS_PARENT_SESSION",
    );
  }
  const current = rows[0];
  if (current) {
    if (current.key !== parent.expectedSessionKey) {
      throw coded(
        `The live primary implementation session conflicts with delivery evidence. Reconcile the exact session before ${role} dispatch.`,
        "PARENT_SESSION_CHANGED",
      );
    }
    if (current.archived === true) {
      await restoreParentSession(request, current, role);
    }
    return current.key;
  }
  if (scan.sessionKeys.has(parent.expectedSessionKey)) {
    throw coded(
      `The recorded primary implementation session still exists but its ticket link is unreadable or conflicting. Reconcile it before ${role} dispatch.`,
      "PARENT_SESSION_CHANGED",
    );
  }
  if (parent.state === "present" && role === "integrator") {
    throw coded(
      `The exact primary implementation session ${parent.expectedSessionKey} is missing. Reconcile the retained link before ${role} dispatch; no role session was created.`,
      "PARENT_SESSION_MISSING",
    );
  }
  // A complete re-scan may prove a parent deleted since planning; in that case
  // the delivery role is deliberately created as a top-level session.
  return undefined;
}

async function restoreParentSession(
  request: TicketSessionLaunchRequest,
  parent: LinkedSession,
  role: "reviewer" | "integrator",
): Promise<void> {
  if (!parent.sessionId) {
    throw coded(
      `The archived primary implementation session ${parent.key} has no observed session id. Refresh the exact retained link before ${role} dispatch; no role session was created.`,
      "SESSION_RESTORE_FAILED",
      { sessionKey: parent.key, reason: "missing-session-id" },
    );
  }
  if (request.workdir && parent.worktreePath !== request.workdir) {
    throw coded(
      parent.worktreePath
        ? `The archived primary implementation session uses ${parent.worktreePath}, but the verified delivery worktree is ${request.workdir}. Reconcile the retained checkout before ${role} dispatch.`
        : `The archived primary implementation session does not expose a verifiable checkout. Refresh its exact link before ${role} dispatch.`,
      "PARENT_SESSION_CHANGED",
      { sessionKey: parent.key },
    );
  }

  let restoreError: unknown;
  try {
    await request.client.request("sessions.patch", {
      key: parent.key,
      expectedSessionId: parent.sessionId,
      archived: false,
      ...(parent.lifecycleRevision
        ? { expectedLifecycleRevision: parent.lifecycleRevision }
        : {}),
      ...(request.group ? { category: request.group } : {}),
    });
  } catch (error) {
    // A lost response can still mean the fenced restore succeeded. Re-scan the
    // exact parent once and prove it before creating a child.
    restoreError = error;
  }

  let restoredScan: Awaited<ReturnType<typeof readLinkedSessionScan>> | undefined;
  try {
    restoredScan = await readLinkedSessionScan(request.client);
  } catch {
    // The guarded rollback below restores the original archived state when a
    // successful patch cannot be verified.
  }
  const restoredRows = restoredScan?.linked.filter((row) =>
    linkMatches(row, request.workspaceId, request.ticketId) &&
    (row.link.role ?? "primary") === "primary",
  ) ?? [];
  const restored = restoredRows.length === 1 ? restoredRows[0] : undefined;
  const verified = restored?.key === parent.key &&
    restored.sessionId === parent.sessionId &&
    restored.archived !== true &&
    (!request.workdir || restored.worktreePath === request.workdir);

  if (verified) return;

  try {
    await request.client.request("sessions.patch", {
      key: parent.key,
      expectedSessionId: parent.sessionId,
      archived: true,
      ...(parent.lifecycleRevision
        ? { expectedLifecycleRevision: parent.lifecycleRevision }
        : {}),
    });
  } catch { /* The original restore error remains the actionable result. */ }
  const detail = restoreError
    ? errorMessage(restoreError) || "unknown restore error"
    : "the restored session identity or checkout could not be verified";
  throw coded(
    `The archived primary implementation session ${parent.key} could not be restored safely: ${detail}. No ${role} session was created.`,
    "SESSION_RESTORE_FAILED",
    { sessionKey: parent.key, cause: restoreError },
  );
}

function hasBlockingUnknownRows(
  request: TicketSessionLaunchRequest,
  scan: Awaited<ReturnType<typeof readLinkedSessionScan>>,
): boolean {
  if (!scan.unknownRows.length) return false;
  if (!request.parentSession) return true;
  const ticketLabel = `${request.ticketId} · `;
  return scan.unknownRows.some((row) =>
    !row.label || row.label.startsWith(ticketLabel),
  );
}
