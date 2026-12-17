/**
 * Verification of a worktree a ticket records in its metadata.
 *
 * A ticket may name an isolated checkout with `worktree` (absolute path) and an
 * optional `worktreeBranch`. Start runs the session there instead of the agent
 * default, so the path is not trusted on its own: it must exist, be the top of
 * a git worktree, and share the git common directory of the ticket's configured
 * workspace. A path that fails any of those checks is reported with a reason
 * and never silently accepted.
 *
 * The module reads no ticket metadata; the caller validates the recorded strings
 * first (`decode.ts`) and passes the workspace root this store belongs to.
 */

import { execFile } from "node:child_process";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, resolve as resolvePath } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Why a recorded worktree cannot be used. */
export type WorktreeProblem =
  | "missing"
  | "not_a_directory"
  | "not_a_worktree"
  | "foreign_worktree"
  | "workspace_not_git"
  | "git_unavailable";

export interface WorktreeInspection {
  readonly ok: boolean;
  /** Reason when `ok` is false; absent when the path is usable. */
  readonly reason?: WorktreeProblem;
  /** Human-readable explanation, safe to show: it never contains git output. */
  readonly detail?: string;
  /** Branch recorded in ticket metadata, echoed after validation. */
  readonly branch?: string;
  /** Branch the worktree has checked out now, when git reports one. */
  readonly currentBranch?: string;
  /** Whether the checkout has tracked or untracked work not committed to Git. */
  readonly dirty?: boolean;
  /** Commits reachable from HEAD but not from the configured base ref. */
  readonly ahead?: number;
}

export interface WorktreeInput {
  /** Canonical root of the ticket's configured workspace. */
  readonly root: string;
  /** Absolute path recorded in the ticket metadata. */
  readonly path: string;
  /** `worktreeBranch` from the ticket metadata, when recorded. */
  readonly branch?: string;
  /** Ref used to classify commits in the recorded checkout as ahead. */
  readonly baseRef?: string;
}

/** Runs one git command and returns trimmed stdout. */
export type GitRunner = (args: readonly string[], cwd: string) => Promise<string>;

const GIT_TIMEOUT_MS = 5_000;

const defaultGit: GitRunner = async (args, cwd) => {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.trim();
};

/** Resolves the Git top level that owns a configured Beads workspace. */
export async function resolveWorktreeSourceRoot(
  root: string,
  git: GitRunner = defaultGit,
): Promise<string> {
  const canonicalRoot = realpathOrNull(root);
  if (!canonicalRoot) throw new Error("The workspace root cannot be resolved");
  const topLevel = await git(["rev-parse", "--show-toplevel"], canonicalRoot);
  const canonicalTopLevel = realpathOrNull(topLevel);
  if (!canonicalTopLevel) throw new Error("The workspace Git top level cannot be resolved");
  return canonicalTopLevel;
}

/** Validates a primary repository path for `factory.repo`; worktrees are refused. */
export async function validateRepositoryPath(
  path: string,
  git: GitRunner = defaultGit,
): Promise<string> {
  if (!isAbsolute(path) || resolvePath(path) !== path) {
    throw new Error("Repository path must be an absolute normalized path");
  }
  let stats;
  try {
    stats = statSync(path);
  } catch {
    throw new Error("Repository path does not exist");
  }
  if (!stats.isDirectory()) throw new Error("Repository path is not a directory");
  const canonical = realpathOrNull(path);
  if (!canonical || canonical !== path) throw new Error("Repository path must be the realpath");
  try {
    if (!statSync(resolvePath(path, ".git")).isDirectory()) {
      throw new Error("Repository path is not a primary checkout");
    }
  } catch {
    throw new Error("Repository path is not a primary checkout");
  }
  const top = await resolveWorktreeSourceRoot(path, git);
  if (top !== canonical) throw new Error("Repository path must be the Git top-level directory");
  return canonical;
}

function realpathOrNull(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function commonDir(value: string, cwd: string): string | null {
  if (!value) return null;
  const resolved = isAbsolute(value) ? value : resolvePath(cwd, value);
  return realpathOrNull(resolved);
}

/**
 * Inspects a recorded worktree. Never throws for a bad path: the caller decides
 * whether a failure is fatal (required isolation) or a reported fallback.
 */
export async function inspectWorktree(
  input: WorktreeInput,
  git: GitRunner = defaultGit,
): Promise<WorktreeInspection> {
  const branch = input.branch;
  if (!isAbsolute(input.path)) {
    return {
      ok: false,
      reason: "not_a_worktree",
      detail: "the recorded path is not absolute",
      ...(branch ? { branch } : {}),
    };
  }

  let stats;
  try {
    stats = statSync(input.path);
  } catch {
    return {
      ok: false,
      reason: "missing",
      detail: "the recorded path does not exist",
      ...(branch ? { branch } : {}),
    };
  }
  if (!stats.isDirectory()) {
    return {
      ok: false,
      reason: "not_a_directory",
      detail: "the recorded path is not a directory",
      ...(branch ? { branch } : {}),
    };
  }

  const top = realpathOrNull(input.path);
  if (!top) {
    return {
      ok: false,
      reason: "missing",
      detail: "the recorded path cannot be resolved",
      ...(branch ? { branch } : {}),
    };
  }

  const rootTop = realpathOrNull(input.root);
  if (!rootTop) {
    return {
      ok: false,
      reason: "workspace_not_git",
      detail: "the ticket's workspace root cannot be resolved",
      ...(branch ? { branch } : {}),
    };
  }

  let rootCommon: string | null;
  try {
    rootCommon = commonDir(await git(["rev-parse", "--git-common-dir"], rootTop), rootTop);
  } catch {
    return {
      ok: false,
      reason: "workspace_not_git",
      detail: "the ticket's workspace is not a git repository",
      ...(branch ? { branch } : {}),
    };
  }
  if (!rootCommon) {
    return {
      ok: false,
      reason: "workspace_not_git",
      detail: "the ticket's workspace has no git common directory",
      ...(branch ? { branch } : {}),
    };
  }

  let topLevel: string;
  try {
    topLevel = await git(["rev-parse", "--show-toplevel"], top);
  } catch {
    return {
      ok: false,
      reason: "not_a_worktree",
      detail: "the recorded path is not inside a git worktree",
      ...(branch ? { branch } : {}),
    };
  }
  if (realpathOrNull(topLevel) !== top) {
    return {
      ok: false,
      reason: "not_a_worktree",
      detail: "the recorded path is not the top of its git worktree",
      ...(branch ? { branch } : {}),
    };
  }

  let worktreeCommon: string | null;
  try {
    worktreeCommon = commonDir(await git(["rev-parse", "--git-common-dir"], top), top);
  } catch {
    return {
      ok: false,
      reason: "not_a_worktree",
      detail: "the recorded path has no git common directory",
      ...(branch ? { branch } : {}),
    };
  }
  if (worktreeCommon !== rootCommon) {
    return {
      ok: false,
      reason: "foreign_worktree",
      detail: "the recorded path belongs to a different git repository",
      ...(branch ? { branch } : {}),
    };
  }

  let currentBranch: string | undefined;
  try {
    const observed = await git(["rev-parse", "--abbrev-ref", "HEAD"], top);
    if (observed && observed !== "HEAD") currentBranch = observed;
  } catch {
    // A detached or unreadable HEAD does not make the checkout unusable.
  }

  let dirty = false;
  try {
    dirty = (await git(["status", "--porcelain"], top)).length > 0;
  } catch {
    return {
      ok: false,
      reason: "git_unavailable",
      detail: "the recorded worktree status could not be read",
      ...(branch ? { branch } : {}),
      ...(currentBranch ? { currentBranch } : {}),
    };
  }

  let ahead = 0;
  if (input.baseRef) {
    try {
      const value = await git(["rev-list", "--count", `${input.baseRef}..HEAD`, "--"], top);
      const parsed = Number.parseInt(value, 10);
      if (!Number.isSafeInteger(parsed) || parsed < 0) throw new Error("invalid rev-list count");
      ahead = parsed;
    } catch {
      return {
        ok: false,
        reason: "git_unavailable",
        detail: `commits beyond base ref "${input.baseRef}" could not be read`,
        ...(branch ? { branch } : {}),
        ...(currentBranch ? { currentBranch } : {}),
        dirty,
      };
    }
  }

  return {
    ok: true,
    ...(branch ? { branch } : {}),
    ...(currentBranch ? { currentBranch } : {}),
    dirty,
    ...(input.baseRef ? { ahead } : {}),
  };
}

export { managedWorktreeName } from "../../shared/worktree-name.ts";

/** Outcome of the preflight for a managed worktree branch `openclaw/<name>`. */
export interface ManagedWorktreePreflight {
  readonly state: "none" | "removed" | "blocked";
  readonly branch: string;
  readonly path?: string;
  /** Why nothing was removed, when `state` is `blocked`. */
  readonly reason?: "dirty" | "unmerged" | "locked" | "source_checkout" | "unverifiable";
  readonly detail?: string;
}

export interface ManagedWorktreePreflightInput {
  /** Git top level of the source repository. */
  readonly root: string;
  /** Managed worktree name; the branch is `openclaw/<name>`. */
  readonly name: string;
  /** Ref the new worktree starts from; the source HEAD when absent. */
  readonly baseRef?: string;
}

const MANAGED_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/**
 * Clears a leftover `openclaw/<name>` branch and worktree that would make the
 * host refuse to create a managed worktree ("branch already exists").
 *
 * Only a leftover that is provably disposable is removed: a clean, unlocked
 * worktree (never the source checkout) whose branch tip is an ancestor of the
 * base ref. Anything else is reported as `blocked` and left untouched.
 */
export async function preflightManagedWorktree(
  input: ManagedWorktreePreflightInput,
  git: GitRunner = defaultGit,
): Promise<ManagedWorktreePreflight> {
  if (!MANAGED_NAME.test(input.name)) throw new Error("Invalid managed worktree name");
  const branch = `openclaw/${input.name}`;
  const ref = `refs/heads/${branch}`;
  const blocked = (
    reason: NonNullable<ManagedWorktreePreflight["reason"]>,
    detail: string,
    path?: string,
  ): ManagedWorktreePreflight => ({ state: "blocked", branch, reason, detail, ...(path ? { path } : {}) });

  try {
    await git(["rev-parse", "--verify", "--quiet", ref], input.root);
  } catch {
    return { state: "none", branch };
  }

  // Locate the worktree that has the branch checked out, if any.
  const listing = await git(["worktree", "list", "--porcelain"], input.root);
  let path: string | undefined;
  let locked = false;
  for (const block of listing.split(/\n\s*\n/)) {
    const lines = block.split("\n");
    if (lines.includes(`branch ${ref}`)) {
      path = lines.find((line) => line.startsWith("worktree "))?.slice("worktree ".length);
      locked = lines.some((line) => line === "locked" || line.startsWith("locked "));
      break;
    }
  }
  const sameDir = (a: string, b: string): boolean => (realpathOrNull(a) ?? a) === (realpathOrNull(b) ?? b);
  if (path && sameDir(path, input.root)) {
    return blocked("source_checkout", "the branch is checked out in the source repository", path);
  }
  if (locked) return blocked("locked", "the worktree is locked", path);

  const base = input.baseRef ?? "HEAD";
  try {
    await git(["merge-base", "--is-ancestor", ref, base], input.root);
  } catch {
    return blocked("unmerged", `the branch has commits that are not in ${base}`, path);
  }
  // `git branch -d` judges a branch against HEAD. Prove that condition before
  // removing its worktree so a custom base ref cannot leave the operation half
  // complete (worktree gone, branch retained).
  if (base !== "HEAD") {
    try {
      await git(["merge-base", "--is-ancestor", ref, "HEAD"], input.root);
    } catch {
      return blocked(
        "unmerged",
        "the branch is merged into the requested base but not the source repository's HEAD",
        path,
      );
    }
  }
  if (path && statOk(path)) {
    let status: string;
    try {
      status = await git(["status", "--porcelain"], path);
    } catch {
      return blocked("unverifiable", "the worktree status could not be read", path);
    }
    if (status) return blocked("dirty", "the worktree has uncommitted changes", path);
  }

  try {
    if (path) {
      // No --force: git itself refuses a dirty or locked checkout.
      await git(["worktree", "remove", path], input.root);
    } else {
      await git(["worktree", "prune"], input.root);
    }
    // The non-forcing delete repeats Git's own merged-branch protection.
    await git(["branch", "-d", branch], input.root);
  } catch (error) {
    return blocked(
      "unverifiable",
      `removal failed: ${error instanceof Error ? error.message.split("\n")[0] : "git error"}`,
      path,
    );
  }
  return { state: "removed", branch, ...(path ? { path } : {}) };
}

function statOk(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}
