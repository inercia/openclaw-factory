/**
 * Validation for the worktree fields of the ticket editor.
 *
 * The form refuses an unusable checkout before any write is sent: the path
 * shape is checked locally, and the same verifier the Start path uses answers
 * whether the directory exists and is a git worktree root. The write surface
 * repeats the shape checks, so a caller cannot skip them.
 */

export interface WorktreeDraftClient {
  request(method: string, params?: unknown): Promise<unknown>;
}

/** A translatable problem; the editor renders it with `t(key, values)`. */
export interface WorktreeDraftIssue {
  readonly key: string;
  readonly values?: Readonly<Record<string, string>>;
}

const MAX_WORKTREE_PATH = 4096;
const WORKTREE_BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

/** Shape checks only; the asynchronous check needs the Gateway. */
export function validateWorktreeDraft(
  path: string,
  branch: string,
): WorktreeDraftIssue | null {
  const worktree = path.trim();
  const worktreeBranch = branch.trim();
  if (!worktree) {
    return worktreeBranch ? { key: "factory.worktreeBranchNeedsPath" } : null;
  }
  if (!worktree.startsWith("/")) {
    return { key: "factory.worktreeNotAbsolute" };
  }
  if (worktree.length > MAX_WORKTREE_PATH) {
    return { key: "factory.worktreeTooLong" };
  }
  if (/[\u0000-\u001f\u007f]/.test(worktree)) {
    return { key: "factory.worktreeControlChars" };
  }
  if (
    worktreeBranch &&
    (!WORKTREE_BRANCH.test(worktreeBranch) ||
      worktreeBranch.includes("..") ||
      worktreeBranch.startsWith("/") ||
      worktreeBranch.endsWith("/") ||
      worktreeBranch.endsWith(".lock"))
  ) {
    return { key: "factory.worktreeBranchInvalid" };
  }
  return null;
}

/**
 * Runs the Gateway's worktree verifier for a non-empty path. A transport error
 * is reported, never treated as valid: the editor must not record a checkout it
 * could not verify.
 */
export async function inspectWorktreeDraft(
  client: WorktreeDraftClient,
  workspaceId: string,
  path: string,
  branch: string,
): Promise<WorktreeDraftIssue | null> {
  try {
    const payload = (await client.request("factory.viewer.worktrees.inspect", {
      workspaceId,
      worktree: path.trim(),
      ...(branch.trim() ? { branch: branch.trim() } : {}),
    })) as { ok?: unknown; detail?: unknown } | undefined;
    if (payload?.ok === true) return null;
    return {
      key: "factory.worktreeInvalid",
      values: {
        path: path.trim(),
        detail:
          typeof payload?.detail === "string" && payload.detail
            ? payload.detail
            : "the recorded path is not a usable git worktree",
      },
    };
  } catch {
    return {
      key: "factory.worktreeUnverifiable",
      values: { path: path.trim() },
    };
  }
}

/** The worktree fields are only checked when the draft actually changes them. */
export function worktreeDraftChanged(patch: Record<string, unknown>): boolean {
  return patch.worktree !== undefined || patch.worktreeBranch !== undefined;
}
