/**
 * Cleanup after a verified integration (ob-3i5.110.31).
 *
 * The store policy `custom.delivery.cleanup.after_integration` decides whether
 * the retained primary session and its managed worktree are released once a
 * ticket is verifiably done. `manual` (the default) keeps them. `automatic`
 * releases them only when every guard below still holds at effect time:
 *
 * - the policy is initialized, still `automatic` and at the revision the caller
 *   observed;
 * - the ticket is `closed`, keeps its assignee and its delivery evidence
 *   revision;
 * - the refreshed completion decision is ready for the current target;
 * - exactly one linked primary session exists, idle, and can be fenced; and
 * - exactly one managed worktree matches the recorded checkout, is clean, on
 *   its recorded branch and contained in the target.
 *
 * Anything else is skipped or reported as a conflict. This module never retries
 * a changed value, never deletes a session without a lifecycle fence and never
 * touches a checkout outside the managed-worktree inventory.
 */

import {
  readLinkedSessionScan,
  type SessionLinkClient,
} from "../../shared/session-link.ts";
import {
  evaluateDeliveryCompletion,
  type DeliveryCompletionDecision,
  type DeliveryEvidence,
} from "./delivery-evidence.ts";
import type { DeliveryReadiness } from "./delivery-record-state.ts";
import type { DeliveryPolicyState } from "./delivery-policy.ts";
import {
  guardedSessionDelete,
  probeGuardedSessionDelete,
  sessionDeleteFence,
  sessionDeleteMessage,
  type GuardedSessionDeleteClient,
} from "../sessions/guarded-session-delete.ts";

export type CleanupGatewayRequest = (
  method: string,
  params?: unknown,
  options?: { readonly scopes?: readonly string[] },
) => Promise<unknown>;

export interface PostIntegrationTicketSnapshot {
  readonly status: string;
  readonly assignee?: string;
  readonly metadata?: unknown;
}

export interface ManagedWorktreeRecord {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly branch: string;
  readonly baseRef?: string;
  readonly ownerKind?: string;
  readonly ownerId?: string;
  readonly removedAt?: number;
}

export interface WorktreeInspection {
  readonly ok: boolean;
  readonly detail?: string;
  readonly currentBranch?: string;
  readonly dirty?: boolean;
  readonly ahead?: number;
}

export interface PostIntegrationCleanupInput {
  readonly workspaceId: string;
  readonly issueId: string;
  readonly expected: {
    readonly assignee: string;
    readonly evidenceRevision: string;
    readonly policyRevision: string;
    readonly targetBranch: string;
  };
  readonly evidence: DeliveryEvidence;
  readonly readiness?: DeliveryReadiness;
  /** Current provider state when the exact binding is observed by the host. */
  readonly pullRequestState?: "open" | "closed" | "merged";
  /** Trusted Gateway request; absent means the host cannot clean up safely. */
  readonly request?: CleanupGatewayRequest;
  readonly readPolicy: () => Promise<
    | { readonly ok: true; readonly state: DeliveryPolicyState }
    | { readonly ok: false; readonly message: string }
  >;
  readonly readTicket: () => Promise<PostIntegrationTicketSnapshot | undefined>;
  readonly readEvidenceRevision: (ticket: PostIntegrationTicketSnapshot) => string;
  readonly readWorktrees?: () => Promise<readonly ManagedWorktreeRecord[] | undefined>;
  readonly inspectWorktree?: (input: {
    readonly path: string;
    readonly branch: string;
    readonly baseRef: string;
  }) => Promise<WorktreeInspection>;
  readonly removeWorktree?: (id: string) => Promise<{ readonly removed: boolean }>;
}

export type CleanupAction = "deleted" | "removed" | "skipped" | "conflict" | "failed";

export interface CleanupActionReport {
  readonly target: "session" | "worktree" | "cleanup";
  readonly action: CleanupAction;
  readonly key?: string;
  readonly path?: string;
  readonly reason?: string;
}

export interface PostIntegrationCleanupReport {
  readonly state: "cleaned" | "partial" | "skipped" | "conflict";
  readonly reason?: string;
  readonly actions: readonly CleanupActionReport[];
  readonly counts: {
    readonly deleted: number;
    readonly removed: number;
    readonly skipped: number;
    readonly failed: number;
    readonly conflicts: number;
  };
}

function report(
  kind: CleanupActionReport["target"],
  action: CleanupAction,
  extra: { key?: string; path?: string; reason?: string } = {},
): CleanupActionReport {
  return { target: kind, action, ...extra };
}

function summarize(
  actions: readonly CleanupActionReport[],
  reason?: string,
): PostIntegrationCleanupReport {
  const counts = {
    deleted: actions.filter((action) => action.action === "deleted").length,
    removed: actions.filter((action) => action.action === "removed").length,
    skipped: actions.filter((action) => action.action === "skipped").length,
    failed: actions.filter((action) => action.action === "failed").length,
    conflicts: actions.filter((action) => action.action === "conflict").length,
  };
  const state = counts.conflicts > 0
    ? "conflict"
    : counts.failed > 0
      ? "partial"
      : counts.deleted + counts.removed > 0
        ? "cleaned"
        : "skipped";
  return { state, ...(reason ? { reason } : {}), actions, counts };
}

function worktreeRecord(value: unknown): ManagedWorktreeRecord | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return undefined;
  if (typeof row.name !== "string" || !row.name) return undefined;
  if (typeof row.path !== "string" || !row.path) return undefined;
  if (typeof row.branch !== "string" || !row.branch) return undefined;
  return {
    id: row.id,
    name: row.name,
    path: row.path,
    branch: row.branch,
    ...(typeof row.baseRef === "string" && row.baseRef ? { baseRef: row.baseRef } : {}),
    ...(typeof row.ownerKind === "string" ? { ownerKind: row.ownerKind } : {}),
    ...(typeof row.ownerId === "string" ? { ownerId: row.ownerId } : {}),
    ...(typeof row.removedAt === "number" ? { removedAt: row.removedAt } : {}),
  };
}

async function listWorktrees(
  request: CleanupGatewayRequest,
): Promise<readonly ManagedWorktreeRecord[] | undefined> {
  try {
    const payload = await request("worktrees.list", {}, { scopes: ["operator.read"] });
    if (typeof payload !== "object" || payload === null) return undefined;
    const rows = (payload as Record<string, unknown>).worktrees;
    if (!Array.isArray(rows)) return undefined;
    return rows.flatMap((row) => {
      const parsed = worktreeRecord(row);
      return parsed ? [parsed] : [];
    });
  } catch {
    return undefined;
  }
}

function completionOf(
  policyState: DeliveryPolicyState,
  evidence: DeliveryEvidence,
  readiness: DeliveryReadiness | undefined,
): DeliveryCompletionDecision {
  return evaluateDeliveryCompletion({
    policyState,
    kind: "code",
    evidence,
    ...(readiness ? { readiness } : {}),
  });
}

/**
 * Runs one bounded cleanup attempt for one ticket. Every dependency is
 * injected so the decision matrix is testable without a Gateway or a store.
 */
export async function runPostIntegrationCleanup(
  input: PostIntegrationCleanupInput,
): Promise<PostIntegrationCleanupReport> {
  const { expected, workspaceId, issueId } = input;
  const actions: CleanupActionReport[] = [];

  const pullRequestState = input.pullRequestState ?? input.evidence.integration?.pullRequest?.state;
  if (input.evidence.publication && pullRequestState !== "merged") {
    const reason = pullRequestState === "open"
      ? "the bound pull request is OPEN; implementation and publication worktrees must be retained"
      : "the bound pull request is not authoritatively MERGED; implementation and publication worktrees must be retained";
    return summarize([
      report("cleanup", "skipped", { reason }),
      report("session", "skipped", { reason }),
      report("worktree", "skipped", { path: input.evidence.worktree?.path, reason }),
      report("worktree", "skipped", { path: input.evidence.publication.workspace.path, reason }),
    ], reason);
  }

  const policy = await input.readPolicy();
  if (!policy.ok) return summarize([report("cleanup", "skipped", { reason: policy.message })], policy.message);
  if (policy.state.status !== "initialized") {
    const reason = `delivery policy is ${policy.state.status}`;
    return summarize([report("cleanup", "skipped", { reason })], reason);
  }
  if (policy.state.policy.cleanup.afterIntegration !== "automatic") {
    const reason = "cleanup.after_integration is manual";
    return summarize([report("cleanup", "skipped", { reason })], reason);
  }
  if (policy.state.revision !== expected.policyRevision) {
    const reason = "the delivery policy changed since the integration";
    return summarize([report("cleanup", "conflict", { reason })], reason);
  }

  const ticket = await input.readTicket();
  if (!ticket) return summarize([report("cleanup", "skipped", { reason: "ticket is unreadable" })], "ticket is unreadable");
  if (ticket.status !== "closed" || ticket.assignee !== expected.assignee ||
      input.readEvidenceRevision(ticket) !== expected.evidenceRevision) {
    const reason = "ticket status, assignee or delivery evidence changed";
    return summarize([report("cleanup", "conflict", { reason })], reason);
  }

  const completion = completionOf(policy.state, input.evidence, input.readiness);
  if (!completion.ready) {
    const reason = `verified completion is not ready: ${completion.blockers.join(", ")}`;
    return summarize([report("cleanup", "skipped", { reason })], reason);
  }
  if (!input.request) {
    const reason = "the host has no trusted Gateway request capability";
    return summarize([report("cleanup", "skipped", { reason })], reason);
  }
  const request = input.request;
  const client: SessionLinkClient & GuardedSessionDeleteClient = {
    request: async <T = unknown>(method: string, params?: unknown, options?: { scopes?: string[] }) =>
      await request(method, params, options?.scopes ? { scopes: [...options.scopes] } : undefined) as T,
  };

  // --- sessions -----------------------------------------------------------
  const probe = await probeGuardedSessionDelete(client);
  if (probe) {
    actions.push(report("session", "skipped", { reason: probe }));
  } else {
    const scan = await readLinkedSessionScan(client).catch(() => undefined);
    if (!scan) {
      actions.push(report("session", "skipped", { reason: "linked sessions are unreadable" }));
    } else {
      const rows = scan.linked.filter(
        (row) => row.link.workspaceId === workspaceId && row.link.ticketId === issueId,
      );
      const primary = rows.filter((row) => (row.link.role ?? "primary") === "primary");
      const primaryKey = input.evidence.primarySession?.session.sessionKey;
      if (scan.unknownRows.length > 0) {
        actions.push(report("session", "skipped", { reason: "a session row could not be classified" }));
      } else if (primary.length === 0) {
        actions.push(report("session", "skipped", { reason: "no linked primary session" }));
      } else if (primary.length > 1 || (primaryKey !== undefined && primary[0]!.key !== primaryKey)) {
        actions.push(report("session", "skipped", { reason: "the primary session link is ambiguous" }));
      } else {
        const row = primary[0]!;
        const guards = sessionDeleteFence(row);
        if (!guards) {
          actions.push(report("session", "skipped", { key: row.key, reason: "the session has no complete lifecycle fence" }));
        } else if (row.hasActiveRun !== false || row.status === "queued" || row.status === "running") {
          actions.push(report("session", "skipped", { key: row.key, reason: "the session has an active run" }));
        } else {
          // Re-scan immediately before the effect: a changed row is a conflict.
          const live = await readLinkedSessionScan(client).catch(() => undefined);
          const matches = live?.linked.filter((entry) => entry.key === row.key) ?? [];
          const current = matches[0];
          if (!live || live.unknownRows.length > 0 || matches.length !== 1 || !current ||
              current.sessionId !== guards.expectedSessionId ||
              current.lifecycleRevision !== guards.expectedLifecycleRevision ||
              current.updatedAt !== guards.expectedSessionUpdatedAt ||
              current.hasActiveRun !== false || current.link.ticketId !== issueId ||
              current.link.workspaceId !== workspaceId) {
            actions.push(report("session", "conflict", { key: row.key, reason: "the session changed before cleanup" }));
          } else {
            try {
              const deleted = await guardedSessionDelete(client, row.key, guards) as
                { deleted?: boolean } | undefined;
              if (deleted?.deleted === true) {
                actions.push(report("session", "deleted", { key: row.key }));
              } else {
                actions.push(report("session", "conflict", { key: row.key, reason: "the session delete was not confirmed" }));
              }
            } catch (error) {
              const message = sessionDeleteMessage(error);
              const conflict = /changed before deletion|is still active/.test(message);
              actions.push(report("session", conflict ? "conflict" : "failed", { key: row.key, reason: message }));
            }
          }
        }
      }
    }
  }

  // --- worktree -----------------------------------------------------------
  const worktree = input.evidence.worktree;
  const primarySessionKey = input.evidence.primarySession?.session.sessionKey;
  const sessionReleased = actions.some((action) => action.action === "deleted");
  if (!worktree) {
    actions.push(report("worktree", "skipped", { reason: "no retained worktree is recorded" }));
  } else if (!sessionReleased) {
    actions.push(report("worktree", "skipped", { path: worktree.path, reason: "the primary session was not released" }));
  } else {
    const records = input.readWorktrees ? await input.readWorktrees() : await listWorktrees(request);
    if (!records) {
      actions.push(report("worktree", "skipped", { path: worktree.path, reason: "the worktree inventory is unreadable" }));
    } else {
      const matches = records.filter(
        (record) => record.path === worktree.path && record.removedAt === undefined,
      );
      if (matches.length === 0) {
        actions.push(report("worktree", "skipped", { path: worktree.path, reason: "no live managed worktree matches the recorded checkout" }));
      } else if (matches.length > 1) {
        actions.push(report("worktree", "skipped", { path: worktree.path, reason: "more than one managed worktree matches the recorded checkout" }));
      } else {
        const record = matches[0]!;
        if (record.ownerKind !== "session" || !primarySessionKey ||
            record.ownerId?.toLowerCase() !== primarySessionKey.toLowerCase()) {
          actions.push(report("worktree", "conflict", {
            path: worktree.path,
            reason: "the worktree registry owner differs from the retained primary session",
          }));
        } else if (record.branch !== worktree.branch) {
          actions.push(report("worktree", "conflict", { path: worktree.path, reason: "the recorded branch changed" }));
        } else {
          const inspect = input.inspectWorktree ??
            (async (value: { path: string; branch: string; baseRef: string }) =>
              await request("factory.viewer.worktrees.inspect", {
                workspaceId,
                worktree: value.path,
                branch: value.branch,
                baseRef: value.baseRef,
              }, { scopes: ["operator.read"] }) as WorktreeInspection);
          let inspection: WorktreeInspection | undefined;
          try {
            inspection = await inspect({ path: record.path, branch: record.branch, baseRef: expected.targetBranch });
          } catch (error) {
            inspection = { ok: false, detail: sessionDeleteMessage(error) };
          }
          if (!inspection?.ok) {
            actions.push(report("worktree", "skipped", { path: record.path, reason: inspection?.detail ?? "the checkout is unreadable" }));
          } else if (inspection.dirty !== false) {
            actions.push(report("worktree", "skipped", { path: record.path, reason: "the checkout has uncommitted changes" }));
          } else if (inspection.currentBranch !== record.branch) {
            actions.push(report("worktree", "skipped", { path: record.path, reason: "the checkout is on another branch" }));
          } else if (inspection.ahead !== 0) {
            actions.push(report("worktree", "skipped", { path: record.path, reason: "the checkout has commits outside the target" }));
          } else {
            const remove = input.removeWorktree ??
              (async (id: string) =>
                await request("worktrees.remove", { id }, { scopes: ["operator.admin"] }) as
                  { removed: boolean });
            try {
              const result = await remove(record.id);
              actions.push(result?.removed === true
                ? report("worktree", "removed", { path: record.path })
                : report("worktree", "conflict", { path: record.path, reason: "the worktree removal was not confirmed" }));
            } catch (error) {
              actions.push(report("worktree", "failed", { path: record.path, reason: sessionDeleteMessage(error) }));
            }
          }
        }
      }
    }
  }

  return summarize(actions);
}
