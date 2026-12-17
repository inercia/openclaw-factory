/**
 * Which working directory a Start uses for one ticket (ob-3i5.79).
 *
 * The choice is exclusive and follows one documented order:
 *
 *   managed worktree (ticket intent, auto or required) -> ticket worktree
 *     -> ticket directory -> agent default
 *
 * A ticket that declares `worktreeMode: "managed"` chooses the managed checkout
 * even when the global policy is off. Absent intent inherits the policy, so a
 * global `required` remains a floor for factory that say nothing. Managed
 * intent outranks a legacy recorded path: a missing, invalid or clean legacy
 * checkout is ignored, while a dirty or ahead checkout refuses the launch.
 * A ticket's `worktreeBaseRef`/`worktreeName` override the global values when
 * a managed checkout is requested.
 *
 * A managed checkout carries both `cwd` (the source repository) and
 * `worktree`. A recorded worktree that fails verification is reported with its
 * path and reason; it never becomes a silent plain-directory session when the
 * operator required isolation, unless the ticket asked for a managed checkout.
 */

import { managedWorktreeName } from "./worktree-name.ts";
import { requestsManagedWorktree } from "./worktree-intent.ts";
import {
  classifyTicketExecution,
  type TicketExecutionClassification,
  type TicketExecutionRow,
} from "./ticket-execution-mode.ts";

export { managedWorktreeName };

export type WorktreeMode = "off" | "auto" | "required";

export interface SessionWorkspacePolicy {
  readonly mode: WorktreeMode;
  readonly baseRef?: string;
  /** Prefix for managed names; the ticket id is appended. */
  readonly name?: string;
}

/**
 * Reads the policy the Gateway advertises, without trusting its shape: an
 * unknown mode is off, and an option is kept only when it is usable. Every
 * launch path shares this parser so they cannot disagree about the policy.
 */
export function normalizeSessionWorkspacePolicy(value: unknown): SessionWorkspacePolicy {
  if (value === "auto" || value === "required") {
    return { mode: value };
  }
  if (typeof value !== "object" || value === null) {
    return { mode: "off" };
  }
  const record = value as Record<string, unknown>;
  const mode =
    record.mode === "auto" || record.mode === "required" ? record.mode : "off";
  return {
    mode,
    ...(typeof record.baseRef === "string" && record.baseRef ? { baseRef: record.baseRef } : {}),
    ...(typeof record.name === "string" && record.name ? { name: record.name } : {}),
  };
}

export interface SessionWorkspaceRow extends TicketExecutionRow {
  /** Per-ticket base ref for the managed checkout; overrides the policy. */
  readonly worktreeBaseRef?: string;
  /** Per-ticket name prefix for the managed checkout; overrides the policy. */
  readonly worktreeName?: string;
  readonly workdir?: string;
}

export interface WorktreeInspectionResult {
  readonly ok: boolean;
  readonly reason?: string;
  readonly detail?: string;
  /** Branch recorded in ticket metadata, echoed by the verifier. */
  readonly branch?: string;
  /** Branch the checkout has now, when readable. */
  readonly currentBranch?: string;
  /** Whether the checkout contains uncommitted tracked or untracked changes. */
  readonly dirty?: boolean;
  /** Number of commits from the configured base ref to HEAD. */
  readonly ahead?: number;
}

export type SessionWorkspaceKind =
  | "no-checkout"
  | "ticket-worktree"
  | "managed-worktree"
  | "ticket-directory"
  | "agent-default";

export interface ManagedWorktreeRequest {
  readonly baseRef?: string;
  readonly name: string;
}

export interface SessionWorkspace {
  readonly kind: SessionWorkspaceKind;
  /** Directory to pass as `cwd`; for managed worktrees this is the source repo. */
  readonly cwd?: string;
  /** Managed worktree request, always paired with the source repository `cwd`. */
  readonly worktree?: ManagedWorktreeRequest;
  /** Branch involved in this choice, recorded or expected. */
  readonly branch?: string;
  /**
   * Branch the checkout actually has, when the verifier read it. Guidance may
   * repeat this; an expected branch is never presented as observed.
   */
  readonly observedBranch?: string;
  /** Non-fatal problem to report (the session still starts somewhere). */
  readonly warning?: string;
}

export interface ResolveSessionWorkspaceInput {
  readonly row: SessionWorkspaceRow;
  /** Live classification supplied by a caller that already resolved it. */
  readonly classification?: TicketExecutionClassification;
  readonly ticketId: string;
  readonly policy: SessionWorkspacePolicy;
  readonly inspect: (
    path: string,
    branch?: string,
    baseRef?: string,
  ) => Promise<WorktreeInspectionResult>;
  /** Server-side Git top level of the configured workspace. */
  readonly sourceRoot?: () => Promise<string>;
  /**
   * Clears a disposable leftover `openclaw/<name>` branch and worktree before
   * the host creates the managed checkout. It never removes dirty or unmerged
   * work; those come back as `blocked` and Start fails with guidance.
   */
  readonly preflight?: (request: {
    readonly name: string;
    readonly baseRef?: string;
  }) => Promise<ManagedWorktreePreflightResult>;
  /** Strict primary-checkout resolution for a scheduler exclusive-direct episode. */
  readonly exclusiveDirect?: boolean;
}

export interface ManagedWorktreePreflightResult {
  readonly state: "none" | "removed" | "blocked";
  readonly branch: string;
  readonly path?: string;
  readonly reason?: string;
  readonly detail?: string;
}

/** Message naming the branch, the worktree and the safe next actions. */
export function leftoverWorktreeError(result: ManagedWorktreePreflightResult): Error {
  const where = result.path ? ` (worktree ${result.path})` : "";
  return Object.assign(
    new Error(
      `A previous session left branch "${result.branch}"${where} behind and it cannot be removed automatically: ${result.detail ?? "it is not safe to delete"}. Nothing was deleted and no session was started. Either reuse it by merging the base branch into it and recording it as the ticket worktree, or review and clean it up manually (git worktree remove / git branch -d), then Start again.`,
    ),
    {
      code: "WORKTREE_LEFTOVER",
      branch: result.branch,
      ...(result.path ? { worktreePath: result.path } : {}),
      ...(result.reason ? { reason: result.reason } : {}),
    },
  );
}

/**
 * Resolves the workspace plan. Pure except for its injected server checks, so
 * precedence is testable without a gateway.
 */
export async function resolveSessionWorkspace(
  input: ResolveSessionWorkspaceInput,
): Promise<SessionWorkspace> {
  const { row, policy } = input;
  const warnings: string[] = [];
  const classification = input.classification ?? (
    row.repository !== undefined || row.integrationOverride !== undefined ||
    row.integrationChoiceError !== undefined || row.requirementError !== undefined ||
    row.hasCodeEvidence !== undefined
      ? classifyTicketExecution(row, { worktreePolicy: policy.mode })
      : undefined
  );
  if (classification && !classification.ok) {
    throw Object.assign(new Error(classification.detail), { code: classification.reason });
  }
  if (classification?.ok && classification.mode === "no-checkout") {
    return {
      kind: "no-checkout",
      ...(row.workdir ? { cwd: row.workdir } : {}),
    };
  }
  const managedIntent = row.worktreeMode === "managed";
  const managedRequested = requestsManagedWorktree(row.worktreeMode, policy.mode);
  const baseRef = row.worktreeBaseRef ?? policy.baseRef;
  const withWarnings = <T extends SessionWorkspace>(plan: T): T =>
    warnings.length > 0 ? { ...plan, warning: warnings.join(" ") } : plan;

  if (input.exclusiveDirect) {
    if (row.worktreeMode !== "none" || !row.repository) {
      throw Object.assign(
        new Error("An exclusive-direct launch requires explicit worktreeMode none and a repository."),
        { code: "DIRECT_REPOSITORY_REQUIRED" },
      );
    }
    if (!input.sourceRoot) {
      throw Object.assign(
        new Error("The configured primary repository could not be resolved; no direct session was created."),
        { code: "DIRECT_REPOSITORY_UNVERIFIABLE" },
      );
    }
    const primaryRoot = await input.sourceRoot();
    if (primaryRoot !== row.repository) {
      throw Object.assign(
        new Error(
          `The ticket repository "${row.repository}" does not match the configured primary checkout "${primaryRoot}". No direct session was created.`,
        ),
        { code: "DIRECT_REPOSITORY_MISMATCH" },
      );
    }
    const inspection: WorktreeInspectionResult = await input.inspect(row.repository).catch((error: unknown) => ({
      ok: false,
      reason: "unverifiable",
      detail: error instanceof Error ? error.message : "the repository could not be verified",
    }));
    if (!inspection.ok) {
      throw Object.assign(
        new Error(
          `The configured primary repository "${row.repository}" is unavailable for exclusive use: ${inspection.detail ?? inspection.reason ?? "verification failed"}. No session was created.`,
        ),
        { code: "DIRECT_REPOSITORY_UNVERIFIABLE" },
      );
    }
    if (inspection.dirty) {
      throw Object.assign(
        new Error(
          `The configured primary repository "${row.repository}" has uncommitted changes. Preserve that work; no exclusive session was created.`,
        ),
        { code: "DIRECT_REPOSITORY_DIRTY" },
      );
    }
    return {
      kind: "ticket-directory",
      cwd: row.repository,
      ...(inspection.currentBranch ? { observedBranch: inspection.currentBranch } : {}),
    };
  }

  if (row.worktree) {
    const inspection: WorktreeInspectionResult = await input
      .inspect(row.worktree, row.worktreeBranch, baseRef)
      .catch((error: unknown) => ({
        ok: false,
        reason: "unverifiable",
        detail: error instanceof Error ? error.message : "the path could not be verified",
      }));
    if (managedRequested) {
      if (inspection.ok && (inspection.dirty || (inspection.ahead ?? 0) > 0)) {
        const branch = inspection.currentBranch ?? inspection.branch;
        const facts = [
          inspection.dirty ? "uncommitted changes" : "",
          (inspection.ahead ?? 0) > 0
            ? `${inspection.ahead} commit${inspection.ahead === 1 ? "" : "s"} beyond the managed base`
            : "",
        ].filter(Boolean).join(" and ");
        throw Object.assign(
          new Error(
            `The ticket records worktree "${row.worktree}"${branch ? ` (branch "${branch}")` : ""} with ${facts}. Integrate or discard that work before starting; no session was created.`,
          ),
          { code: "WORKTREE_UNSAFE" },
        );
      }
      if (inspection.ok) {
        warnings.push(
          `The ticket's recorded worktree "${row.worktree}" is clean and has no commits beyond the base; it is stale and ignored because a managed checkout was requested.`,
        );
      } else {
        const detail = inspection.detail ?? "the recorded path is not a usable git worktree";
        const staleReasons = new Set([
          "missing",
          "not_a_directory",
          "not_a_worktree",
          "foreign_worktree",
        ]);
        if (!inspection.reason || !staleReasons.has(inspection.reason)) {
          throw Object.assign(
            new Error(
              `The ticket records worktree "${row.worktree}" but ${detail}. Its safety could not be verified, so no session was created.`,
            ),
            { code: "WORKTREE_UNVERIFIABLE" },
          );
        }
        warnings.push(
          `The ticket's recorded worktree "${row.worktree}" is stale (${detail}) and ignored because a managed checkout was requested.`,
        );
      }
    } else if (inspection.ok) {
      const branch = inspection.branch ?? inspection.currentBranch;
      if (inspection.branch && inspection.currentBranch && inspection.branch !== inspection.currentBranch) {
        warnings.push(
          `The ticket records branch "${inspection.branch}", but the worktree has "${inspection.currentBranch}" checked out.`,
        );
      }
      return withWarnings({
        kind: "ticket-worktree",
        cwd: row.worktree,
        ...(branch ? { branch } : {}),
        ...(inspection.currentBranch ? { observedBranch: inspection.currentBranch } : {}),
      });
    }
    if (!managedRequested) {
      const detail = inspection.detail ?? "the recorded path is not a usable git worktree";
      warnings.push(
        `The ticket records worktree "${row.worktree}" but ${detail}; Start fell back to another workspace.`,
      );
    }
  }

  if (managedRequested) {
    if (managedIntent && !row.repository) {
      throw Object.assign(
        new Error("This ticket needs a repository before a managed checkout can be created."),
        { code: "REPOSITORY_REQUIRED" },
      );
    }
    if (!input.sourceRoot) {
      throw Object.assign(new Error("The managed worktree source repository could not be resolved."), {
        code: "WORKTREE_SOURCE_INVALID",
      });
    }
    const cwd = await input.sourceRoot();
    if (!cwd) {
      throw Object.assign(new Error("The managed worktree source repository could not be resolved."), {
        code: "WORKTREE_SOURCE_INVALID",
      });
    }
    const name = managedWorktreeName(input.ticketId, row.worktreeName ?? policy.name);
    if (input.preflight) {
      const cleared = await input.preflight({ name, ...(baseRef ? { baseRef } : {}) });
      if (cleared.state === "blocked") throw leftoverWorktreeError(cleared);
      if (cleared.state === "removed") {
        warnings.push(
          `Removed leftover clean branch "${cleared.branch}"${cleared.path ? ` and worktree ${cleared.path}` : ""} from a previous session.`,
        );
      }
    }
    return withWarnings({
      kind: "managed-worktree",
      cwd,
      worktree: {
        ...(baseRef ? { baseRef } : {}),
        name,
      },
      branch: `openclaw/${name}`,
    });
  }

  if (row.repository) {
    return withWarnings({ kind: "ticket-directory", cwd: row.repository });
  }

  if (row.workdir) {
    return withWarnings({
      kind: "ticket-directory",
      cwd: row.workdir,
    });
  }

  return withWarnings({ kind: "agent-default" });
}

/** One line an operator can find in the Start log. */
export function sessionWorkspaceLogLine(ticketId: string, workspace: SessionWorkspace): string {
  switch (workspace.kind) {
    case "no-checkout":
      return workspace.cwd
        ? `no-checkout (workdir ${workspace.cwd})`
        : "no-checkout (agent default)";
    case "ticket-worktree":
      return `ticket worktree ${workspace.cwd}${workspace.branch ? ` (branch ${workspace.branch})` : ""}`;
    case "managed-worktree":
      return `managed worktree ${workspace.worktree?.name ?? ""}${workspace.branch ? ` (branch ${workspace.branch})` : ""}`;
    case "ticket-directory":
      return `ticket directory ${workspace.cwd}`;
    default:
      return "agent default workspace";
  }
}
