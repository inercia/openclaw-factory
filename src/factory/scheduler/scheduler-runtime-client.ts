import type { ExecutorClient } from "../../shared/scheduler-executor.ts";
import { managedCheckoutOfRow, ticketLinkOfRow, type LaunchRequest } from "../../shared/session-link.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import {
  parseWorktreeOwnerConflict,
  recoverStaleManagedWorktree,
  staleWorktreeRecoveryNote,
  type StaleWorktreeRecovery,
} from "../../shared/worktree-recovery.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { SchedulerRuntimeLike } from "./scheduler-host.ts";

interface SessionPatchRuntime {
  prepareSessionEntryPatch(params: {
    agentId: string;
    sessionKey: string;
    prepare: (entry: Record<string, unknown>) => Record<string, unknown> | null;
  }): Promise<unknown>;
  getSessionEntryAsync?(params: { agentId: string; sessionKey: string; readConsistency?: "latest" }): Promise<Record<string, unknown> | undefined>;
  listSessionEntries?(params?: { agentId?: string }): ReadonlyArray<{ sessionKey: string; entry?: unknown }>;
}

interface SubagentRuntime {
  run(params: {
    sessionKey: string;
    message: string;
    cwd?: string;
    idempotencyKey?: string;
    deliver: false;
  }): Promise<{ runId: string; sessionKey?: string }>;
  waitForRun(params: { runId: string; timeoutMs?: number }): Promise<{
    status?: string;
    error?: string;
    startedAt?: number;
    endedAt?: number;
    stopReason?: string;
    livenessState?: string;
    yielded?: boolean;
    pendingError?: boolean;
    timeoutPhase?: string;
    providerStarted?: boolean;
  }>;
}

interface WorktreesRuntime {
  resolveCheckoutRoot(params: { path: string }): Promise<string | undefined>;
  create(params: {
    repoRoot: string;
    name: string;
    baseRef?: string;
    ownerKind: "session";
    ownerId: string;
  }): Promise<{ id: string; path: string; branch: string }>;
  release(params: { path: string }): Promise<void>;
  removeIfLossless(params: { path: string; ownerKind: "session"; ownerId: string }): Promise<boolean>;
}

interface ManagedWorktreeInventoryEntry {
  readonly id: string;
  readonly path: string;
  readonly repoRoot?: string;
  readonly branch?: string;
  readonly ownerKind: string;
  readonly ownerId?: string;
  readonly removedAt?: number;
}

export interface SchedulerRuntimeClientDeps {
  readonly runtime: SchedulerRuntimeLike & {
    readonly config?: { readonly current?: () => unknown };
    readonly agent: { readonly session: SessionPatchRuntime };
    readonly subagent: SubagentRuntime;
    readonly worktrees: WorktreesRuntime;
  };
  readonly repository: Pick<FactoryRepository, "body" | "write">;
  readonly workspaceRoot: (workspaceId: string) => string;
  readonly readWorktreeInventory?: () => Promise<readonly ManagedWorktreeInventoryEntry[]>;
  readonly invalidate?: (workspaceId: string) => void;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function stringParam(params: unknown, key: string): string {
  const value = record(params)?.[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} must be a non-empty string`);
  return value;
}

function sessionKey(
  agentId: string,
  workspaceId: string,
  ticketId: string,
  role: "primary" | "reviewer" | "integrator" = "primary",
): string {
  const identity = Buffer.from(`${workspaceId}:${ticketId}`).toString("base64url").slice(0, 80);
  // The host stores session keys in lower case. The worktree owner id must be the
  // stored key: a mixed-case owner never matches its session and the Gateway then
  // treats the checkout as owned by a session that no longer exists.
  const roleSuffix = role === "primary" ? "" : `:${role}`;
  return `agent:${agentId}:factory:${identity}${roleSuffix}`.toLowerCase();
}

function runLink(request: LaunchRequest, sessionKey: string, runId?: string): Record<string, unknown> {
  return {
    ...request.link,
    ...(request.link.role ? { actor: deliveryActor(request.link.role, request.agentId, sessionKey) } : {}),
    ...(runId ? { schedulerRunId: runId } : {}),
  };
}

function assertSessionCanLink(entry: Record<string, unknown>, request: LaunchRequest, sessionKey: string): void {
  const extensions = record(entry.pluginExtensions);
  if (!extensions || !("factory" in extensions)) return;
  const factory = record(extensions.factory);
  if (!factory || !("ticket" in factory)) return;
  const link = record(factory.ticket);
  const expectedRole = request.link.role ?? "primary";
  const existingWorkspace = typeof link?.workspaceId === "string" ? link.workspaceId : undefined;
  const existingTicket = typeof link?.ticketId === "string" ? link.ticketId : undefined;
  const existingRole = typeof link?.role === "string" ? link.role : "primary";
  if (existingWorkspace === request.link.workspaceId && existingTicket === request.link.ticketId && existingRole === expectedRole) {
    return;
  }
  throw Object.assign(new Error(
    `The session create for ${request.link.workspaceId}/${request.link.ticketId} returned ${sessionKey}, ` +
    "which already carries a different or unreadable Factory ticket link; no link was overwritten",
  ), {
    code: "SESSION_LINK_CONFLICT",
    sessionKey,
  });
}

function samePath(left: string, right: string): boolean {
  const trim = (value: string) => value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  return trim(left) === trim(right);
}

function ticketLinkOfSessionEntry(entry: Record<string, unknown>) {
  const pluginExtensions = Object.entries(record(entry.pluginExtensions) ?? {}).flatMap(([pluginId, value]) =>
    Object.entries(record(value) ?? {}).map(([namespace, extension]) => ({ pluginId, namespace, value: extension })));
  return ticketLinkOfRow({ ...entry, pluginExtensions });
}

function ticketIdentity(entry: Record<string, unknown>, fallback: string): string {
  const ticket = record(record(record(entry.pluginExtensions)?.factory)?.ticket);
  const workspaceId = typeof ticket?.workspaceId === "string" ? ticket.workspaceId : undefined;
  const ticketId = typeof ticket?.ticketId === "string" ? ticket.ticketId : undefined;
  return workspaceId && ticketId ? `${workspaceId}/${ticketId}` : fallback;
}

function assertSessionCheckoutCanLink(
  entry: Record<string, unknown>,
  launch: LaunchRequest,
  expectedPath: string,
  expectedBranch?: string,
): void {
  const checkout = managedCheckoutOfRow(entry);
  if (!checkout) {
    if (entry.worktree === undefined) return;
    throw Object.assign(new Error(
      `The retained session for ${launch.link.workspaceId}/${launch.link.ticketId} has unreadable managed checkout metadata; ` +
      "Factory did not rebind it",
    ), { code: "SESSION_WORKTREE_UNVERIFIED" });
  }
  if (samePath(checkout.path, expectedPath) &&
      (!checkout.branch || !expectedBranch || checkout.branch === expectedBranch)) {
    return;
  }
  throw Object.assign(new Error(
    `The retained session for ${launch.link.workspaceId}/${launch.link.ticketId} is already bound to managed checkout ` +
    `${checkout.path}; Factory did not rebind it to ${expectedPath}`,
  ), {
    code: "SESSION_WORKTREE_CHANGED",
  });
}

async function verifiedManagedOwner(
  readInventory: SchedulerRuntimeClientDeps["readWorktreeInventory"],
  input: { readonly path: string; readonly sessionKey: string; readonly ticket: string },
): Promise<void> {
  if (!readInventory) return;
  let inventory: readonly ManagedWorktreeInventoryEntry[];
  try {
    inventory = await readInventory();
  } catch (error) {
    throw Object.assign(new Error(
      `Factory could not verify the managed worktree owner for ${input.ticket}; no prompt or link was changed`,
    ), {
      code: "SESSION_WORKTREE_UNVERIFIED",
      cause: error,
    });
  }
  const matches = inventory.filter((entry) => samePath(entry.path, input.path) && entry.removedAt === undefined);
  if (matches.length !== 1) {
    throw Object.assign(new Error(
      `Factory could not find one active registry entry for ${input.ticket} at ${input.path}; ` +
      "preserve the session and checkout and run `openclaw worktrees list --json` before repairing the link",
    ), {
      code: "SESSION_WORKTREE_UNVERIFIED",
    });
  }
  const owner = matches[0]!;
  if (owner.ownerKind !== "session" || owner.ownerId?.toLowerCase() !== input.sessionKey.toLowerCase()) {
    throw Object.assign(new Error(
      `Factory cannot prompt ${input.ticket}: managed worktree ${input.path} is owned by ` +
      `${owner.ownerKind} ${owner.ownerId ?? "with no recorded id"}, not session ${input.sessionKey}. ` +
      "No prompt was sent and no ownership was rewritten. Preserve both records, reconcile the original ticket, " +
      "then follow the documented replacement procedure; do not patch the owner fields directly.",
    ), {
      code: "SESSION_WORKTREE_OWNER_CHANGED",
      ownerKind: owner.ownerKind,
      ownerId: owner.ownerId,
      sessionKey: input.sessionKey,
    });
  }
}

/** Public-runtime transport used only by the Gateway-owned scheduler. */
export function createSchedulerRuntimeClient(deps: SchedulerRuntimeClientDeps): ExecutorClient & {
  launchLinkedSession(request: LaunchRequest): Promise<{ readonly sessionKey: string }>;
  reconcileParentSession(params: {
    readonly agentId: string;
    readonly sessionKey: string;
    readonly parentSessionKey: string;
  }): Promise<void>;
} {
  const runtime = deps.runtime;
  const sessions = runtime.agent.session;
  const request = async <T = unknown>(method: string, params?: unknown): Promise<T> => {
    switch (method) {
      case "sessions.list": {
        const requestedAgent = record(params)?.agentId;
        const agentId = typeof requestedAgent === "string" ? requestedAgent : undefined;
        const rows = sessions.listSessionEntries?.(agentId ? { agentId } : {}) ?? [];
        const all = rows.map(({ sessionKey, entry }) => {
          const value = record(entry);
          const extensions = record(value?.pluginExtensions);
          const ticket = record(record(extensions?.factory)?.ticket);
          return {
            key: sessionKey,
            ...(typeof value?.parentSessionKey === "string" && value.parentSessionKey
              ? { parentSessionKey: value.parentSessionKey }
              : {}),
            ...(typeof value?.spawnedBy === "string" && value.spawnedBy
              ? { spawnedBy: value.spawnedBy }
              : {}),
            ...(typeof value?.completionOwnerSessionKey === "string" && value.completionOwnerSessionKey
              ? { completionOwnerSessionKey: value.completionOwnerSessionKey }
              : {}),
            ...(typeof value?.sessionId === "string" ? { sessionId: value.sessionId } : {}),
            ...(typeof value?.lastRunId === "string" && value.lastRunId
              ? { lastRunId: value.lastRunId }
              : {}),
            ...(typeof value?.label === "string" ? { label: value.label } : {}),
            ...(typeof value?.archivedAt === "number" ? { archived: true } : { archived: false }),
            ...(typeof value?.updatedAt === "number" ? { updatedAt: value.updatedAt } : {}),
            ...(typeof value?.spawnedCwd === "string" ? { spawnedCwd: value.spawnedCwd } : {}),
            ...(typeof value?.sessionRoot === "string" ? { sessionRoot: value.sessionRoot } : {}),
            ...(record(value?.worktree) ? { worktree: record(value?.worktree) } : {}),
            pluginExtensions: ticket ? [{ pluginId: "factory", namespace: "ticket", value: ticket }] : [],
          };
        });
        return { sessions: all, hasMore: false } as T;
      }
      case "worktrees.list": {
        if (deps.readWorktreeInventory) return { worktrees: await deps.readWorktreeInventory() } as T;
        // Test and limited-host runtimes may not expose the registry command.
        // Keep their session-row projection coherent without weakening the
        // production path, which always supplies the authoritative inventory.
        const rows = sessions.listSessionEntries?.({}) ?? [];
        return {
          worktrees: rows.flatMap(({ sessionKey, entry }) => {
            const checkout = managedCheckoutOfRow(entry);
            return checkout ? [{
              id: `session:${sessionKey}`,
              path: checkout.path,
              branch: checkout.branch,
              ownerKind: "session",
              ownerId: sessionKey,
            }] : [];
          }),
        } as T;
      }
      case "factory.write.issue.scheduler": {
        const workspaceId = stringParam(params, "workspaceId");
        const rawToken = record(params)?.token;
        if (typeof rawToken !== "string") throw new Error("token must be a string");
        const result = await deps.repository.write(workspaceId, {
          kind: "scheduler",
          id: stringParam(params, "issueId"),
          token: rawToken,
        });
        if (!result.ok) throw result.error;
        deps.invalidate?.(workspaceId);
        return { ok: true } as T;
      }
      case "sessions.pluginPatch": {
        const key = stringParam(params, "key");
        const agentId = stringParam(params, "agentId");
        const value = record(params)?.value;
        if (!value) throw new Error("value is required");
        await sessions.prepareSessionEntryPatch({
          agentId,
          sessionKey: key,
          prepare: (entry) => {
            const current = record(entry.pluginExtensions) ?? {};
            const factory = record(current.factory) ?? {};
            return { pluginExtensions: { ...current, factory: { ...factory, ticket: value } } };
          },
        });
        return { ok: true } as T;
      }
      case "sessions.patch": {
        const key = stringParam(params, "key");
        const expectedSessionId = stringParam(params, "expectedSessionId");
        const expectedLifecycleRevision = record(params)?.expectedLifecycleRevision;
        const archived = record(params)?.archived === true;
        const category = record(params)?.category;
        await sessions.prepareSessionEntryPatch({
          agentId: key.split(":")[1] ?? "main",
          sessionKey: key,
          prepare: (entry) => entry.sessionId === expectedSessionId && (
            typeof expectedLifecycleRevision !== "string" ||
            entry.lifecycleRevision === expectedLifecycleRevision
          )
            ? {
                ...(archived ? { archivedAt: Date.now() } : { archivedAt: undefined }),
                ...(typeof category === "string" && category ? { category } : {}),
              }
            : null,
        });
        return { ok: true } as T;
      }
      case "sessions.describe": {
        const key = stringParam(params, "key");
        const agentId = key.split(":")[1] ?? "main";
        const entry = await sessions.getSessionEntryAsync?.({ agentId, sessionKey: key, readConsistency: "latest" });
        if (!entry) throw Object.assign(new Error("Session not found"), { code: "NOT_FOUND" });
        const link = record(record(entry.pluginExtensions)?.factory)?.ticket;
        const latestRunId = entry.lastRunId;
        const linkedRunId = record(link)?.schedulerRunId;
        const runId = typeof latestRunId === "string" && latestRunId
          ? latestRunId
          : typeof linkedRunId === "string" && linkedRunId
            ? linkedRunId
            : undefined;
        let hasActiveRun: boolean | undefined;
        let lastRun: {
          runId: string;
          status: "ok" | "error" | "timeout" | "pending";
          error?: string;
          startedAt?: string;
          endedAt?: string;
          stopReason?: string;
          livenessState?: string;
          yielded?: boolean;
          pendingError?: boolean;
          timeoutPhase?: string;
          providerStarted?: boolean;
        } | undefined;
        if (typeof runId === "string" && runId) {
          try {
            const run = await runtime.subagent.waitForRun({ runId, timeoutMs: 1 });
            hasActiveRun = run.status === "running" || run.status === "queued"
              ? true
              : run.status === "pending" || !run.status
                ? undefined
                : false;
            if (run.status === "ok" || run.status === "error" || run.status === "timeout" || run.status === "pending") {
              lastRun = {
                runId,
                status: run.status,
                ...(typeof run.error === "string" ? { error: run.error.slice(0, 500) } : {}),
                ...(typeof run.startedAt === "number" ? { startedAt: new Date(run.startedAt).toISOString() } : {}),
                ...(typeof run.endedAt === "number" ? { endedAt: new Date(run.endedAt).toISOString() } : {}),
                ...(typeof run.stopReason === "string" ? { stopReason: run.stopReason } : {}),
                ...(typeof run.livenessState === "string" ? { livenessState: run.livenessState } : {}),
                ...(typeof run.yielded === "boolean" ? { yielded: run.yielded } : {}),
                ...(typeof run.pendingError === "boolean" ? { pendingError: run.pendingError } : {}),
                ...(typeof run.timeoutPhase === "string" ? { timeoutPhase: run.timeoutPhase } : {}),
                ...(typeof run.providerStarted === "boolean" ? { providerStarted: run.providerStarted } : {}),
              };
            }
          } catch { /* Unknown remains unknown; the archive guard will retry. */ }
        }
        return {
          session: {
            key,
            ...entry,
            archived: typeof entry.archivedAt === "number",
            ...(hasActiveRun === undefined ? {} : { hasActiveRun }),
            ...(lastRun ? { lastRun } : {}),
          },
        } as T;
      }
      case "sessions.send": {
        const key = stringParam(params, "key");
        const agentId = key.split(":")[1] ?? "main";
        const message = stringParam(params, "message");
        const idempotencyKey = record(params)?.idempotencyKey;
        const entry = await sessions.getSessionEntryAsync?.({
          agentId,
          sessionKey: key,
          readConsistency: "latest",
        });
        if (entry) {
          const checkout = managedCheckoutOfRow(entry);
          if (checkout) {
            await verifiedManagedOwner(deps.readWorktreeInventory, {
              path: checkout.path,
              sessionKey: key,
              ticket: ticketIdentity(entry, key),
            });
          }
        }
        const result = await runtime.subagent.run({
          sessionKey: key,
          message,
          deliver: false,
          ...(typeof idempotencyKey === "string" ? { idempotencyKey } : {}),
        });
        if (result.sessionKey && result.sessionKey !== key) {
          throw Object.assign(new Error(
            `Factory requested a prompt for ${ticketIdentity(entry ?? {}, key)} in session ${key}, ` +
            `but the host accepted it under ${result.sessionKey}; the foreign session was not linked or patched`,
          ), {
            code: "SESSION_KEY_COLLISION",
            sessionKey: result.sessionKey,
            expectedSessionKey: key,
          });
        }
        await sessions.prepareSessionEntryPatch({
          agentId,
          sessionKey: key,
          prepare: (entry) => {
            const ticket = record(record(entry.pluginExtensions)?.factory)?.ticket;
            if (!ticket) return null;
            const link = { ...ticket, schedulerRunId: result.runId };
            const all = record(entry.pluginExtensions) ?? {};
            return { pluginExtensions: { ...all, factory: { ...(record(all.factory) ?? {}), ticket: link } } };
          },
        });
        return { runId: result.runId } as T;
      }
      case "factory.viewer.issues.read": {
        const { show } = await deps.repository.body(stringParam(params, "workspaceId"), stringParam(params, "issueId"));
        if (!show.ok) throw show.error;
        const issue = Array.isArray(show.value) ? show.value[0] : undefined;
        return { issue: record(issue) } as T;
      }
      default:
        throw new Error(`Unsupported scheduler runtime request: ${method}`);
    }
  };

  /**
   * Gives up a checkout this launch created when no session can own it. Only the
   * lossless removal is available to a plugin, and it refuses a checkout whose
   * base commits are not on a remote, so a refusal is reported instead of hidden.
   */
  const discardCreatedWorktree = async (
    created: { id: string; path: string },
    key: string,
  ): Promise<{ id: string; path: string; ownerId: string } | undefined> => {
    let removed = false;
    try {
      await runtime.worktrees.release({ path: created.path });
      removed = await runtime.worktrees.removeIfLossless({
        path: created.path,
        ownerKind: "session",
        ownerId: key,
      });
    } catch { /* The retained checkout is reported below. */ }
    return removed ? undefined : { id: created.id, path: created.path, ownerId: key };
  };

  const retainedNote = (retained: { path: string } | undefined): string =>
    retained
      ? ` The managed worktree ${retained.path} could not be removed automatically and stays reserved for this ticket's session key; the next launch reuses it.`
      : "";

  /**
   * The UI Start recovery, reused by the scheduler. Adoption is not available to
   * a different session, so a clean checkout already contained in its base ref
   * is released through Gateway methods (snapshot kept) and created once more.
   */
  const recoverStaleWorktreeForScheduler = async (
    launch: LaunchRequest,
    error: unknown,
  ): Promise<StaleWorktreeRecovery | undefined> => {
    if (!launch.worktree) return undefined;
    const conflict = parseWorktreeOwnerConflict(error, launch.worktree.name);
    if (!conflict || conflict.ownerKind !== "session") return undefined;
    const request = runtime.gateway?.request;
    if (!request) return undefined;
    return recoverStaleManagedWorktree({
      client: {
        request: async <T = unknown>(method: string, params?: unknown): Promise<T> =>
          (await request(method, params as Record<string, unknown>)) as T,
      },
      workspaceId: launch.link.workspaceId,
      name: conflict.worktreeName,
      ownerId: conflict.ownerId,
      ...(launch.worktree.baseRef ? { baseRef: launch.worktree.baseRef } : {}),
    });
  };

  const reconcileParentSession = async (params: {
    readonly agentId: string;
    readonly sessionKey: string;
    readonly parentSessionKey: string;
  }): Promise<void> => {
    if (!sessions.getSessionEntryAsync) {
      throw new Error("The retained role session parent could not be re-resolved");
    }
    for (let attempt = 0; attempt < 8; attempt += 1) {
      await sessions.prepareSessionEntryPatch({
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        prepare: () => ({
          parentSessionKey: params.parentSessionKey,
          spawnedBy: params.parentSessionKey,
          completionOwnerSessionKey: params.parentSessionKey,
        }),
      });
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      const current = await sessions.getSessionEntryAsync({
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        readConsistency: "latest",
      });
      if (current?.parentSessionKey === params.parentSessionKey &&
          current.spawnedBy === params.parentSessionKey &&
          current.completionOwnerSessionKey === params.parentSessionKey) {
        return;
      }
    }
    throw new Error("The retained role session parent topology could not be persisted before prompt dispatch");
  };

  const reconcileManagedSession = async (params: {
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
  }): Promise<{ readonly worktreePath: string; readonly worktreeBranch?: string }> => {
    if (!sessions.getSessionEntryAsync || !deps.readWorktreeInventory) {
      throw Object.assign(new Error("The retained managed session binding could not be repaired by this host"), {
        code: "SESSION_WORKTREE_REPAIR_UNAVAILABLE",
      });
    }
    const inventory = await deps.readWorktreeInventory();
    const matches = inventory.filter((entry) => samePath(entry.path, params.expectedWorktreePath) && entry.removedAt === undefined);
    if (matches.length !== 1) {
      throw Object.assign(new Error(
        `Factory could not prove one live registry checkout at ${params.expectedWorktreePath} for ${params.ticketId}`,
      ), { code: "SESSION_WORKTREE_UNVERIFIED", sessionKey: params.sessionKey });
    }
    const entry = matches[0]!;
    if (entry.ownerKind !== "session" || entry.ownerId?.toLowerCase() !== params.sessionKey.toLowerCase()) {
      throw Object.assign(new Error(
        `Factory cannot repair ${params.ticketId}: its recorded checkout is owned by ` +
        `${entry.ownerKind} ${entry.ownerId ?? "with no recorded id"}, not session ${params.sessionKey}`,
      ), {
        code: "SESSION_WORKTREE_OWNER_CHANGED",
        sessionKey: params.sessionKey,
        ownerKind: entry.ownerKind,
        ownerId: entry.ownerId,
      });
    }
    if (params.expectedWorktreeBranch && entry.branch && entry.branch !== params.expectedWorktreeBranch) {
      throw Object.assign(new Error(
        `Factory cannot repair ${params.ticketId}: recorded branch ${params.expectedWorktreeBranch} differs from registry branch ${entry.branch}`,
      ), { code: "SESSION_WORKTREE_CHANGED", sessionKey: params.sessionKey });
    }
    const branch = entry.branch ?? params.expectedWorktreeBranch;
    if (!branch) {
      throw Object.assign(new Error(`Factory cannot repair ${params.ticketId}: the registry checkout branch is unavailable`), {
        code: "SESSION_WORKTREE_UNVERIFIED",
        sessionKey: params.sessionKey,
      });
    }
    const repoRoot = entry.repoRoot ?? await runtime.worktrees.resolveCheckoutRoot({ path: entry.path });
    if (!repoRoot) {
      throw Object.assign(new Error(`Factory cannot repair ${params.ticketId}: the checkout repository could not be resolved`), {
        code: "SESSION_WORKTREE_UNVERIFIED",
        sessionKey: params.sessionKey,
      });
    }
    if (params.expectedRepositoryRoot && !samePath(repoRoot, params.expectedRepositoryRoot)) {
      throw Object.assign(new Error(
        `Factory cannot repair ${params.ticketId}: registry repository ${repoRoot} differs from recorded repository ${params.expectedRepositoryRoot}`,
      ), { code: "SESSION_WORKTREE_CHANGED", sessionKey: params.sessionKey });
    }
    const current = await sessions.getSessionEntryAsync({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      readConsistency: "latest",
    });
    const currentLink = current ? ticketLinkOfSessionEntry(current) : undefined;
    const currentCheckout = current ? managedCheckoutOfRow(current) : undefined;
    const linkIsTarget = currentLink?.workspaceId === params.workspaceId &&
      currentLink.ticketId === params.ticketId && (currentLink.role ?? "primary") === "primary";
    const foreignCheckoutStillOwned = Boolean(currentCheckout && inventory.some((row) =>
      row.removedAt === undefined && samePath(row.path, currentCheckout.path) &&
      row.ownerKind === "session" && row.ownerId?.toLowerCase() === params.sessionKey.toLowerCase(),
    ));
    const expectedForeignLink = Boolean(
      params.expectedCurrentWorkspaceId && params.expectedCurrentTicketId && currentLink &&
      currentLink.workspaceId === params.expectedCurrentWorkspaceId &&
      currentLink.ticketId === params.expectedCurrentTicketId &&
      (currentLink.role ?? "primary") === "primary" && !linkIsTarget,
    );
    const linkIsProvenForeign = Boolean(
      (params.allowForeignTicketLink || expectedForeignLink) && currentLink &&
      (currentLink.role ?? "primary") === "primary" && !linkIsTarget &&
      !foreignCheckoutStillOwned,
    );
    if (!current || !currentLink || (!linkIsTarget && !linkIsProvenForeign) ||
        (params.expectedSessionId && current.sessionId !== params.expectedSessionId)) {
      throw Object.assign(new Error(
        `Factory cannot repair ${params.ticketId}: session ${params.sessionKey} does not have a proven invalid foreign binding`,
      ), { code: "SESSION_WORKTREE_UNVERIFIED", sessionKey: params.sessionKey });
    }
    const foreignBinding = !linkIsTarget && linkIsProvenForeign
      ? { workspaceId: currentLink.workspaceId, ticketId: currentLink.ticketId }
      : undefined;
    await sessions.prepareSessionEntryPatch({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      prepare: (current) => {
        const link = ticketLinkOfSessionEntry(current);
        const expectedLink = foreignBinding ?? (params.expectedCurrentWorkspaceId && params.expectedCurrentTicketId
          ? { workspaceId: params.expectedCurrentWorkspaceId, ticketId: params.expectedCurrentTicketId }
          : { workspaceId: params.workspaceId, ticketId: params.ticketId });
        if (!link || link.workspaceId !== expectedLink.workspaceId || link.ticketId !== expectedLink.ticketId ||
            (link.role ?? "primary") !== "primary" ||
            (params.expectedSessionId && current.sessionId !== params.expectedSessionId)) {
          return null;
        }
        const extensions = record(current.pluginExtensions) ?? {};
        const factory = record(extensions.factory) ?? {};
        const currentTicket = record(factory.ticket) ?? {};
        return {
          archivedAt: undefined,
          archivedBy: undefined,
          archiveReason: undefined,
          spawnedCwd: entry.path,
          sessionRoot: entry.path,
          pluginExtensions: {
            ...extensions,
            factory: {
              ...factory,
              ticket: {
                ...currentTicket,
                workspaceId: params.workspaceId,
                ticketId: params.ticketId,
                role: "primary",
              },
            },
          },
          worktree: {
            id: entry.id,
            branch,
            repoRoot,
            canonicalWorkspaceDir: repoRoot,
          },
        };
      },
    });
    const observed = await sessions.getSessionEntryAsync({
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      readConsistency: "latest",
    });
    const checkout = observed ? managedCheckoutOfRow(observed) : undefined;
    const observedLink = observed ? ticketLinkOfSessionEntry(observed) : undefined;
    if (!observed || !checkout || !samePath(checkout.path, entry.path) || checkout.repositoryRoot !== repoRoot ||
        checkout.branch !== branch || (params.expectedSessionId && observed.sessionId !== params.expectedSessionId) ||
        observedLink?.workspaceId !== params.workspaceId || observedLink.ticketId !== params.ticketId ||
        (observedLink.role ?? "primary") !== "primary") {
      throw Object.assign(new Error(
        `Factory could not verify the repaired managed session binding for ${params.ticketId}`,
      ), { code: "SESSION_WORKTREE_UNVERIFIED", sessionKey: params.sessionKey });
    }
    return { worktreePath: entry.path, worktreeBranch: branch };
  };

  const launchLinkedSession = async (launch: LaunchRequest): Promise<{ sessionKey: string }> => {
    if (launch.link.schedulerMode === "no-checkout" &&
        (launch.worktree || launch.link.repository)) {
      throw Object.assign(
        new Error("A no-checkout launch cannot request a worktree or repository"),
        { stage: "create", code: "NO_CHECKOUT_WORKSPACE_INVALID" },
      );
    }
    const key = sessionKey(
      launch.agentId,
      launch.link.workspaceId,
      launch.link.ticketId,
      launch.link.role ?? "primary",
    );
    let workdir = launch.workdir;
    let created: { id: string; path: string; branch: string } | undefined;
    let root: string | undefined;
    let recoveryNote: string | undefined;
    let exactSessionExisted = false;
    if (sessions.getSessionEntryAsync) {
      let existing: Record<string, unknown> | undefined;
      try {
        existing = await sessions.getSessionEntryAsync({
          agentId: launch.agentId,
          sessionKey: key,
          readConsistency: "latest",
        });
      } catch (error) {
        throw Object.assign(new Error(error instanceof Error ? error.message : "session lookup failed"), {
          stage: "create",
          code: "SESSION_LOOKUP_FAILED",
          cause: error,
        });
      }
      if (existing) {
        exactSessionExisted = true;
        assertSessionCanLink(existing, launch, key);
      }
    }
    if (launch.worktree) {
      const worktree = launch.worktree;
      root = await runtime.worktrees.resolveCheckoutRoot({ path: workdir ?? deps.workspaceRoot(launch.link.workspaceId) });
      if (!root) throw Object.assign(new Error("Managed worktree source repository unavailable"), { stage: "create" });
      const repository = root;
      const createWorktree = () => runtime.worktrees.create({
        repoRoot: repository,
        name: worktree.name,
        ...(worktree.baseRef ? { baseRef: worktree.baseRef } : {}),
        ownerKind: "session",
        ownerId: key,
      });
      try {
        created = await createWorktree();
      } catch (error) {
        // Same recovery as Start: a name reserved by a deleted session is
        // verified and released through Gateway methods, then created once more.
        const recovery = await recoverStaleWorktreeForScheduler(launch, error);
        if (recovery?.outcome === "recovered") {
          try {
            created = await createWorktree();
            recoveryNote = staleWorktreeRecoveryNote(recovery);
          } catch (retryError) {
            const retryConflict = parseWorktreeOwnerConflict(retryError, worktree.name);
            const failure = retryConflict ? error : retryError;
            throw Object.assign(new Error(failure instanceof Error ? failure.message : "worktree creation failed"), { stage: "create", cause: failure });
          }
        } else {
          const reason = recovery?.outcome === "refused"
            ? ` Recovery was not attempted: ${recovery.reason}.`
            : "";
          throw Object.assign(
            new Error((error instanceof Error ? error.message : "worktree creation failed") + reason),
            { stage: "create", cause: error },
          );
        }
      }
      workdir = created.path;
      await verifiedManagedOwner(deps.readWorktreeInventory, {
        path: created.path,
        sessionKey: key,
        ticket: `${launch.link.workspaceId}/${launch.link.ticketId}`,
      });
      if (sessions.getSessionEntryAsync) {
        const retained = await sessions.getSessionEntryAsync({
          agentId: launch.agentId,
          sessionKey: key,
          readConsistency: "latest",
        });
        if (retained) assertSessionCheckoutCanLink(retained, launch, created.path, created.branch);
      }
    }
    if (recoveryNote) {
      console.info(`[factory] scheduler ${launch.link.ticketId}: ${recoveryNote}`);
      try {
        await deps.repository.write(launch.link.workspaceId, {
          kind: "comment",
          id: launch.link.ticketId,
          text: `PROGRESS: TEXT: ${recoveryNote} The scheduler retried once and created its session.`,
        });
      } catch {
        // Keep the accepted launch; only the audit line is missing.
      }
    }
    let resolvedParentSessionKey: string | undefined;
    if (launch.parentSessionKey) {
      if (!sessions.getSessionEntryAsync) {
        throw Object.assign(new Error("The implementation session could not be re-resolved before child creation"), {
          stage: "create",
          code: "PARENT_SESSION_UNKNOWN",
        });
      }
      let parent: Record<string, unknown> | undefined;
      try {
        parent = await sessions.getSessionEntryAsync({
          agentId: launch.parentSessionKey.split(":")[1] ?? "main",
          sessionKey: launch.parentSessionKey,
          readConsistency: "latest",
        });
      } catch (error) {
        throw Object.assign(new Error("The implementation session could not be re-resolved before child creation"), {
          stage: "create",
          code: "PARENT_SESSION_UNKNOWN",
          cause: error,
        });
      }
      if (parent && typeof parent.archivedAt !== "number") {
        resolvedParentSessionKey = launch.parentSessionKey;
      }
    }
    let run;
    try {
      // `subagent.run` creates or wakes a regular default-harness session. A plugin
      // cannot seed the session row itself: the host requires a runtime owner there.
      run = await runtime.subagent.run({
        sessionKey: key,
        message: typeof launch.message === "function" ? launch.message(key) : launch.message,
        deliver: false,
        ...(workdir ? { cwd: workdir } : {}),
        ...(launch.idempotencyKey ? { idempotencyKey: `${launch.idempotencyKey}:start` } : {}),
      });
    } catch (error) {
      let existing: Record<string, unknown> | undefined;
      let lookupFailed = false;
      try {
        existing = await sessions.getSessionEntryAsync?.({
          agentId: launch.agentId,
          sessionKey: key,
          readConsistency: "latest",
        });
      } catch { lookupFailed = true; }
      // A session that exists owns the checkout; keep both as one recoverable unit.
      // When no session exists, nothing can resume the checkout, so discard it.
      const retained = created && !existing && !lookupFailed
        ? await discardCreatedWorktree(created, key)
        : undefined;
      const reason = error instanceof Error ? error.message : "subagent run failed";
      throw Object.assign(new Error(reason + retainedNote(retained)), {
        stage: "create", sessionKey: key, cause: error,
        ...(retained ? { retainedWorktree: retained } : {}),
      });
    }
    const acceptedKey = run.sessionKey ?? key;
    if (acceptedKey !== key) {
      const retained = created && !exactSessionExisted
        ? await discardCreatedWorktree(created, key)
        : undefined;
      throw Object.assign(new Error(
        `The session start for ${launch.link.workspaceId}/${launch.link.ticketId} requested ${key} but the host returned ` +
        `${acceptedKey}. Factory refused to link the foreign session or rewrite either worktree owner.` + retainedNote(retained),
      ), {
        stage: "link",
        code: "SESSION_KEY_COLLISION",
        sessionKey: acceptedKey,
        expectedSessionKey: key,
        ...(retained ? { retainedWorktree: retained } : {}),
      });
    }
    const patchCreatedSession = async (): Promise<void> => {
      await sessions.prepareSessionEntryPatch({
        agentId: launch.agentId,
        sessionKey: acceptedKey,
        prepare: (entry) => {
          assertSessionCanLink(entry, launch, acceptedKey);
          if (created) assertSessionCheckoutCanLink(entry, launch, created.path, created.branch);
          return {
            label: launch.label,
            displayName: launch.label,
            ...(launch.group ? { category: launch.group } : {}),
            ...(workdir ? { spawnedCwd: workdir } : {}),
            ...(resolvedParentSessionKey ? {
              spawnedBy: resolvedParentSessionKey,
              parentSessionKey: resolvedParentSessionKey,
              completionOwnerSessionKey: resolvedParentSessionKey,
            } : {}),
            ...(created && root ? {
              sessionRoot: created.path,
              worktree: {
                id: created.id,
                branch: created.branch,
                repoRoot: root,
                canonicalWorkspaceDir: root,
              },
            } : {}),
            pluginExtensions: {
              ...(record(entry.pluginExtensions) ?? {}),
              factory: { ticket: runLink(launch, acceptedKey, run.runId) },
            },
          };
        },
      });
    };
    try {
      await launch.validateCreatedSessionKey?.(acceptedKey);
      await patchCreatedSession();
      if (resolvedParentSessionKey && sessions.getSessionEntryAsync) {
        // The agent method accepts the run before all session-entry publication
        // work is necessarily visible. Re-read and repair the exact topology
        // before reporting a created role session, otherwise a run update can
        // leave a newly linked delivery role top-level and orphaned.
        for (let attempt = 0; attempt < 8; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          const current = await sessions.getSessionEntryAsync({
            agentId: launch.agentId,
            sessionKey: acceptedKey,
            readConsistency: "latest",
          });
          if (current?.parentSessionKey === resolvedParentSessionKey &&
              current.spawnedBy === resolvedParentSessionKey &&
              current.completionOwnerSessionKey === resolvedParentSessionKey) {
            break;
          }
          await patchCreatedSession();
          if (attempt === 7) {
            throw new Error(`The ${launch.link.role ?? "primary"} session parent topology could not be persisted before prompt dispatch`);
          }
        }
      }
    } catch (error) {
      // The run was accepted and the session exists; retain both and report the exact key.
      const code = typeof (error as { code?: unknown })?.code === "string"
        ? (error as { code: string }).code
        : undefined;
      throw Object.assign(new Error(error instanceof Error ? error.message : "session link failed"), {
        stage: "link", sessionKey: acceptedKey, cause: error,
        ...(code ? { code } : {}),
      });
    }
    return { sessionKey: acceptedKey };
  };

  return Object.assign({ request }, { launchLinkedSession, reconcileManagedSession, reconcileParentSession });
}
