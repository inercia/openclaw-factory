/** Safe, isolated Git workspace for a single integration recovery attempt. */
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { DeliveryRecovery } from "../../shared/contracts.ts";
import type { DeliveryEvidence } from "./delivery-evidence.ts";

const exec = promisify(execFile);

async function git(cwd: string, args: readonly string[]): Promise<string> {
  const result = await exec("git", [...args], {
    cwd, timeout: 30_000, maxBuffer: 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return result.stdout.trim();
}

export type RecoveryVerificationCode = "invalid_result" | "non_merge" | "source_mismatch" | "target_mismatch" | "worktree_dirty" | "target_moved";

export class RecoveryVerificationError extends Error {
  constructor(readonly code: RecoveryVerificationCode, message: string) { super(message); }
}

/** Verify an agent result without changing any ref or working tree. */
export async function verifyDeliveryRecovery(input: {
  readonly repository: string;
  readonly worktreesRoot: string;
  readonly ticketId: string;
  readonly recovery: DeliveryRecovery;
  readonly resultSha: string;
  readonly allowTargetResult?: boolean;
}): Promise<void> {
  const { recovery, resultSha } = input;
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(input.ticketId) ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(recovery.attemptId) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(resultSha) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(recovery.sourceSha) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(recovery.targetSha) ||
      !/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(recovery.targetBranch) ||
      recovery.targetBranch.includes("..")) {
    throw new RecoveryVerificationError("invalid_result", "Invalid recovery result identity");
  }
  const suffix = createHash("sha256").update(`${input.ticketId}\0${recovery.attemptId}`).digest("hex").slice(0, 20);
  const root = await realpath(input.repository);
  const worktree = join(await realpath(input.worktreesRoot), suffix);
  const branch = `openclaw/integrate-${suffix}`;
  if (recovery.integrationBranch !== branch || recovery.integrationWorktree !== worktree ||
      await realpath(worktree) !== worktree ||
      await git(worktree, ["branch", "--show-current"]) !== branch ||
      await realpath(resolve(worktree, await git(worktree, ["rev-parse", "--git-common-dir"]))) !==
        await realpath(resolve(root, await git(root, ["rev-parse", "--git-common-dir"])))) {
    throw new RecoveryVerificationError("invalid_result", "Recovery worktree identity does not match");
  }
  let commit: string;
  try { commit = await git(root, ["rev-parse", "--verify", `${resultSha}^{commit}`]); }
  catch { throw new RecoveryVerificationError("invalid_result", "Recovery commit does not exist"); }
  if (commit.toLowerCase() !== resultSha.toLowerCase() ||
      (await git(worktree, ["rev-parse", "HEAD"])).toLowerCase() !== commit.toLowerCase()) {
    throw new RecoveryVerificationError("invalid_result", "Result is not the recovery branch HEAD");
  }
  const parents = (await git(root, ["rev-list", "--parents", "-n", "1", commit])).split(" ").slice(1);
  if (parents.length < 2) throw new RecoveryVerificationError("non_merge", "Recovery result is not a merge commit");
  if (!parents.some((parent) => parent.toLowerCase() === recovery.sourceSha.toLowerCase())) {
    throw new RecoveryVerificationError("source_mismatch", "Merge parents do not include the source commit");
  }
  try { await git(root, ["merge-base", "--is-ancestor", recovery.targetSha, commit]); }
  catch { throw new RecoveryVerificationError("target_mismatch", "Original target is not an ancestor of the result"); }
  if (await git(worktree, ["status", "--porcelain", "--untracked-files=all", "--ignored"])) {
    throw new RecoveryVerificationError("worktree_dirty", "Recovery worktree has uncommitted changes");
  }
  const target = (await git(root, ["rev-parse", "--verify", `refs/heads/${recovery.targetBranch}^{commit}`])).toLowerCase();
  if (target !== recovery.targetSha.toLowerCase() && !(input.allowTargetResult && target === resultSha.toLowerCase())) {
    throw new RecoveryVerificationError("target_moved", "Target branch moved since the recovery was requested");
  }
}

/**
 * Fast-forward a verified recovery result. Caller must hold the shared
 * repository/target integration lock and persist the attempt before this effect.
 */
export async function advanceDeliveryRecovery(input: {
  readonly repository: string;
  readonly worktreesRoot: string;
  readonly ticketId: string;
  readonly recovery: DeliveryRecovery;
  readonly resultSha: string;
  readonly allowTargetResult?: boolean;
}): Promise<void> {
  await verifyDeliveryRecovery(input);
  const root = await realpath(input.repository);
  const ref = `refs/heads/${input.recovery.targetBranch}`;
  const listing = await git(root, ["worktree", "list", "--porcelain", "-z"]);
  const entries = listing.split("\0\0").map((entry) => entry.split("\0"));
  const matches = entries.filter((entry) => entry.includes(`branch ${ref}`));
  if (matches.length > 1) throw new Error("target_ambiguous: Multiple target worktrees");
  const targetPath = matches[0]?.find((item) => item.startsWith("worktree "))?.slice(9);
  if (matches.length && !targetPath) throw new Error("target_unavailable: Missing worktree path");
  const current = await git(root, ["rev-parse", "--verify", ref]);
  if (targetPath) {
    const target = await realpath(targetPath);
    const attemptKey = createHash("sha256")
      .update(`${input.ticketId}\0${input.recovery.attemptId}`).digest("hex");
    const backupRef = `refs/openclaw/integration-backup/${attemptKey}`;
    const restoredRef = `refs/openclaw/integration-restored/${attemptKey}`;
    const marker = `Factory integration backup ${attemptKey}`;
    const readRef = (name: string) => git(target, ["rev-parse", "--verify", "--quiet", name]).catch(() => "");
    const status = () => git(target, ["status", "--porcelain=v1", "--untracked-files=all"]);
    const assertTarget = async (sha: string) => {
      if (await git(target, ["symbolic-ref", "-q", "HEAD"]) !== ref ||
          await git(target, ["rev-parse", "HEAD"]) !== sha) {
        throw new Error("target_moved: Target worktree changed");
      }
    };
    await assertTarget(current);
    let backup = await readRef(backupRef);
    if (!backup) {
      // Reconcile interruption between Git creating the stash and pinning it.
      const entries = await git(target, ["stash", "list", "--format=%H%x09%gs"]);
      const matches = entries.split("\n").filter((entry) => entry.endsWith(`: ${marker}`));
      if (matches.length > 1) throw new Error("Multiple backups exist for this recovery attempt");
      backup = matches[0]?.split("\t")[0] ?? "";
      if (!backup && current === input.recovery.targetSha && await status()) {
        await assertTarget(current);
        if (await readRef("MERGE_HEAD") || await readRef("CHERRY_PICK_HEAD") || await readRef("REVERT_HEAD")) {
          throw new Error("Target has another Git operation in progress");
        }
        await git(target, ["stash", "push", "--include-untracked", "--message", marker]);
        const entry = await git(target, ["stash", "list", "--format=%H%x09%gs"]);
        backup = entry.split("\n").find((line) => line.endsWith(`: ${marker}`))?.split("\t")[0] ?? "";
        if (!backup) throw new Error(`Cannot identify the target backup: ${marker}`);
      }
      if (backup) {
        if (await git(target, ["rev-parse", `${backup}^1`]) !== input.recovery.targetSha) {
          throw new Error(`Target backup does not match the verified base: ${backup}`);
        }
        await git(target, ["update-ref", backupRef, backup, "0".repeat(backup.length)]);
      }
    }
    const restored = await readRef(restoredRef);
    if (restored && restored !== backup) throw new Error("Target backup restoration receipt does not match");
    if (current === input.resultSha && restored) return;
    if (await status()) {
      throw new Error(backup
        ? `Target has local changes; restoration cannot be verified. Backup retained at ${backupRef} (${backup})`
        : "Target acquired local changes after landing");
    }

    let landed = current === input.resultSha;
    try {
      if (!landed) {
        await assertTarget(input.recovery.targetSha);
        await git(target, ["merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", input.resultSha]);
        await assertTarget(input.resultSha);
        landed = true;
      }
      if (await git(target, ["write-tree"]) !== await git(target, ["rev-parse", `${input.resultSha}^{tree}`])) {
        throw new Error("target_verification_failed: Target index changed");
      }
    } finally {
      if (backup && !restored) {
        try {
          await assertTarget(landed ? input.resultSha : input.recovery.targetSha);
          if (await status()) throw new Error("Target has concurrent local changes");
          await git(target, ["stash", "apply", "--index", backup]);
          if (landed) await git(target, ["update-ref", restoredRef, backup, "0".repeat(backup.length)]);
        } catch (error) {
          throw new Error(`Could not restore target edits; backup retained at ${backupRef} (${backup})`, { cause: error });
        }
      }
    }
  } else if (current !== input.resultSha) {
    try {
      await git(root, ["update-ref", ref, input.resultSha, input.recovery.targetSha]);
    } catch {
      throw new RecoveryVerificationError("target_moved", "Target branch moved since verification");
    }
    if (await git(root, ["rev-parse", "--verify", ref]) !== input.resultSha) {
      throw new Error("target_verification_failed: Target ref changed after update");
    }
  }
}

/** The caller must serialize requests and persist the result with guarded writes. */
export async function createDeliveryRecovery(input: {
  readonly ticketId: string;
  readonly attemptId: string;
  readonly evidence: DeliveryEvidence;
  readonly worktreesRoot: string;
}): Promise<DeliveryRecovery> {
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(input.attemptId) ||
      !/^[A-Za-z0-9._-]{1,120}$/.test(input.ticketId)) {
    throw new Error("Invalid recovery attempt or ticket identifier");
  }
  const integration = input.evidence.integration;
  const targetSha = input.evidence.target.expectedBaseSha;
  const repository = input.evidence.repository.root;
  if (!integration || integration.mode !== "direct_merge" || integration.state !== "failed" ||
      (integration.failureCode !== "conflict" && integration.failureCode !== "dirty_target") || !repository || !targetSha ||
      integration.targetBranch !== input.evidence.target.branch) {
    throw new Error("Integration failure is not recoverable");
  }
  if (integration.recovery) {
    if (integration.recovery.attemptId === input.attemptId) return integration.recovery;
    throw new Error("A recovery attempt already exists");
  }
  // Treat evidence as untrusted even when the caller normally validates it.
  // Revision expressions and options are not accepted as commit identifiers.
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(targetSha) ||
      !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(integration.sourceSha)) {
    throw new Error("Invalid recovery commit identifier");
  }
  const root = await realpath(repository);
  if (await realpath(await git(root, ["rev-parse", "--show-toplevel"])) !== root) {
    throw new Error("Repository path is not a Git top level");
  }
  const resolvedTarget = await git(root, ["rev-parse", "--verify", `${targetSha}^{commit}`]);
  const targetTip = await git(root, ["rev-parse", "--verify", `refs/heads/${integration.targetBranch}^{commit}`]);
  if (resolvedTarget !== targetTip) throw new Error("Target branch changed since the failed integration");
  await git(root, ["rev-parse", "--verify", `${integration.sourceSha}^{commit}`]);
  const suffix = createHash("sha256").update(`${input.ticketId}\0${input.attemptId}`).digest("hex").slice(0, 20);
  const branch = `openclaw/integrate-${suffix}`;
  await mkdir(input.worktreesRoot, { recursive: true, mode: 0o700 });
  const base = await realpath(input.worktreesRoot);
  const worktree = join(base, suffix);
  // No force flags: existing refs or paths are never overwritten.
  await git(root, ["worktree", "add", "-b", branch, worktree, resolvedTarget]);
  return {
    state: "requested", attemptId: input.attemptId, requestedAt: new Date().toISOString(),
    sourceSha: integration.sourceSha, targetSha: resolvedTarget,
    targetBranch: integration.targetBranch, conflictPaths: integration.conflictPaths ?? [],
    integrationBranch: branch, integrationWorktree: worktree,
  };
}

/** Remove only a clean, explicitly identified recovery worktree and merged branch. */
export async function cleanupDeliveryRecovery(input: {
  readonly repository: string;
  readonly worktreesRoot: string;
  readonly ticketId: string;
  readonly recovery: DeliveryRecovery;
}): Promise<void> {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(input.ticketId) ||
      !/^[A-Za-z0-9_-]{1,80}$/.test(input.recovery.attemptId)) {
    throw new Error("Invalid recovery attempt or ticket identifier");
  }
  const suffix = createHash("sha256").update(`${input.ticketId}\0${input.recovery.attemptId}`).digest("hex").slice(0, 20);
  const branch = `openclaw/integrate-${suffix}`;
  const root = await realpath(input.repository);
  const base = await realpath(input.worktreesRoot);
  const worktree = join(base, suffix);
  if (input.recovery.integrationBranch !== branch || input.recovery.integrationWorktree !== worktree) {
    throw new Error("Recovery workspace identity does not match");
  }
  const present = await lstat(worktree).then(() => true, (error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return false;
    throw error;
  });
  const ref = `refs/heads/${branch}`;
  if (!present && !(await git(root, ["for-each-ref", "--format=%(refname)", ref]))) return;
  if (present && (await realpath(worktree) !== worktree ||
      await git(worktree, ["branch", "--show-current"]) !== branch ||
      await realpath(resolve(worktree, await git(worktree, ["rev-parse", "--git-common-dir"]))) !==
        await realpath(resolve(root, await git(root, ["rev-parse", "--git-common-dir"]))))) {
    throw new Error("Recovery workspace association does not match");
  }
  if (present && await git(worktree, ["status", "--porcelain", "--untracked-files=all", "--ignored"])) {
    throw new Error("Recovery workspace has uncommitted changes");
  }
  const target = `refs/heads/${input.recovery.targetBranch}`;
  const unmerged = await git(root, ["rev-list", "--max-count=1", ref, "--not", target, "--"]);
  if (unmerged) {
    throw new Error("Recovery workspace has commits not integrated into the target branch");
  }
  // Git refuses unmerged branches and dirty worktrees: never force cleanup.
  if (present) await git(root, ["worktree", "remove", worktree]);
  await git(root, ["branch", "-d", branch]);
}
