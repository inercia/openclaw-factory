import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { advanceDeliveryRecovery, cleanupDeliveryRecovery, createDeliveryRecovery, verifyDeliveryRecovery } from "./delivery-recovery.ts";
import type { DeliveryEvidence } from "./delivery-evidence.ts";

const paths: string[] = [];
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });

it("creates an isolated recovery worktree without changing the target branch", async () => {
  const base = mkdtempSync(join(tmpdir(), "factory-recovery-"));
  paths.push(base);
  const root = join(base, "repo");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-b", "main", root]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(root, "file"), "base\n");
  git("add", "file");
  git("commit", "-m", "base");
  const sha = git("rev-parse", "HEAD");
  const evidence: DeliveryEvidence = {
    schemaVersion: 1, repository: { id: "local:test", root },
    target: { branch: "main", expectedBaseSha: sha }, roleSessions: [],
    integration: { mode: "direct_merge", state: "failed", failureCode: "conflict", targetBranch: "main", sourceSha: sha, conflictPaths: ["file"] },
  };
  const recovery = await createDeliveryRecovery({ ticketId: "test-1", attemptId: "attempt-1", evidence, worktreesRoot: join(base, "worktrees") });
  expect(git("rev-parse", "refs/heads/main")).toBe(sha);
  expect(git("rev-parse", `refs/heads/${recovery.integrationBranch}`)).toBe(sha);
  const recorded = { ...evidence, integration: { ...evidence.integration!, recovery } };
  const retry = await createDeliveryRecovery({ ticketId: "test-1", attemptId: "attempt-1", evidence: recorded, worktreesRoot: join(base, "worktrees") });
  expect(retry).toEqual(recovery);
  await expect(createDeliveryRecovery({ ticketId: "test-1", attemptId: "other", evidence: recorded, worktreesRoot: join(base, "worktrees") })).rejects.toThrow("already exists");
  expect(execFileSync("git", ["-C", recovery.integrationWorktree!, "branch", "--show-current"], { encoding: "utf8" }).trim()).toBe(recovery.integrationBranch);
  await expect(createDeliveryRecovery({ ticketId: "test-1", attemptId: "attempt-3", evidence: { ...evidence, target: { ...evidence.target, expectedBaseSha: "--help" } }, worktreesRoot: join(base, "worktrees") })).rejects.toThrow("Invalid recovery commit identifier");
  const cleanup = { repository: root, worktreesRoot: join(base, "worktrees"), ticketId: "test-1", recovery };
  await expect(verifyDeliveryRecovery({ ...cleanup, resultSha: "0".repeat(40) })).rejects.toMatchObject({ code: "invalid_result" });
  await expect(verifyDeliveryRecovery({ ...cleanup, resultSha: sha })).rejects.toMatchObject({ code: "non_merge" });
  writeFileSync(join(recovery.integrationWorktree!, "untracked"), "keep me");
  await expect(cleanupDeliveryRecovery(cleanup)).rejects.toThrow("uncommitted changes");
  rmSync(join(recovery.integrationWorktree!, "untracked"));
  writeFileSync(join(root, ".git", "info", "exclude"), "ignored\n");
  writeFileSync(join(recovery.integrationWorktree!, "ignored"), "keep me too");
  await expect(cleanupDeliveryRecovery(cleanup)).rejects.toThrow("uncommitted changes");
  rmSync(join(recovery.integrationWorktree!, "ignored"));
  await expect(cleanupDeliveryRecovery({ ...cleanup, ticketId: "other-ticket" })).rejects.toThrow("identity does not match");
  const recoveryGit = (...args: string[]) =>
    execFileSync("git", ["-C", recovery.integrationWorktree!, ...args], { encoding: "utf8" }).trim();
  recoveryGit("commit", "--allow-empty", "-m", "Recovered");
  const recoveredSha = recoveryGit("rev-parse", "HEAD");
  await expect(cleanupDeliveryRecovery(cleanup)).rejects.toThrow("not integrated");
  expect(recoveryGit("rev-parse", "HEAD")).toBe(recoveredSha);
  recoveryGit("reset", "--hard", sha);
  await cleanupDeliveryRecovery(cleanup);
  expect(git("rev-parse", "refs/heads/main")).toBe(sha);
});

it.each(["normal", "restore-conflict", "after-stash", "after-landing"])("verifies a conflict resolution and preserves target changes (%s)", async (scenario) => {
  const base = mkdtempSync(join(tmpdir(), "factory-recovery-merge-"));
  paths.push(base);
  const root = join(base, "repo");
  execFileSync("git", ["init", "-b", "main", root]);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.invalid");
  writeFileSync(join(root, "file"), "base\n");
  git("add", "file");
  git("commit", "-m", "base");
  git("checkout", "-b", "source");
  writeFileSync(join(root, "file"), "source\n");
  git("commit", "-am", "source");
  const sourceSha = git("rev-parse", "HEAD");
  git("checkout", "main");
  writeFileSync(join(root, "file"), "target\n");
  git("commit", "-am", "target");
  const targetSha = git("rev-parse", "HEAD");
  const evidence: DeliveryEvidence = {
    schemaVersion: 1, repository: { id: "local:test", root },
    target: { branch: "main", expectedBaseSha: targetSha }, roleSessions: [],
    integration: { mode: "direct_merge", state: "failed", failureCode: "conflict", targetBranch: "main", sourceSha, conflictPaths: ["file"] },
  };
  const worktreesRoot = join(base, "worktrees");
  const recovery = await createDeliveryRecovery({ ticketId: "test-2", attemptId: "attempt-1", evidence, worktreesRoot });
  const worktree = recovery.integrationWorktree!;
  const workGit = (...args: string[]) => execFileSync("git", args, { cwd: worktree, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  expect(() => workGit("merge", "--no-ff", sourceSha)).toThrow();
  writeFileSync(join(worktree, "file"), "resolved\n");
  workGit("add", "file");
  workGit("commit", "-m", "Resolve");
  const resultSha = workGit("rev-parse", "HEAD");
  const input = { repository: root, worktreesRoot, ticketId: "test-2", recovery, resultSha };
  await expect(verifyDeliveryRecovery(input)).resolves.toBeUndefined();
  writeFileSync(join(worktree, "untracked"), "dirty");
  await expect(verifyDeliveryRecovery(input)).rejects.toMatchObject({ code: "worktree_dirty" });
  rmSync(join(worktree, "untracked"));
  git("commit", "--allow-empty", "-m", "advance");
  await expect(verifyDeliveryRecovery(input)).rejects.toMatchObject({ code: "target_moved" });
  git("reset", "--hard", targetSha);
  if (scenario === "restore-conflict") {
    writeFileSync(join(root, "file"), "target edits that conflict with restoration\n");
    await expect(advanceDeliveryRecovery(input)).rejects.toThrow("backup retained at refs/openclaw/integration-backup/");
    const backup = git("for-each-ref", "--format=%(refname)", "refs/openclaw/integration-backup");
    expect(git("show", `${backup}:file`)).toBe("target edits that conflict with restoration");
    expect(git("rev-parse", "main")).toBe(resultSha);
    await expect(advanceDeliveryRecovery({ ...input, allowTargetResult: true })).rejects.toThrow("Backup retained");
    expect(git("for-each-ref", "--format=%(refname)", "refs/openclaw/integration-backup")).toBe(backup);
    return;
  }
  writeFileSync(join(root, "local"), "staged content\n");
  git("add", "local");
  writeFileSync(join(root, "local"), "unstaged content\n");
  writeFileSync(join(root, "untracked"), "untracked content\n");
  if (scenario === "after-stash" || scenario === "after-landing") {
    const key = createHash("sha256").update(`${input.ticketId}\0${recovery.attemptId}`).digest("hex");
    git("stash", "push", "--include-untracked", "--message", `Factory integration backup ${key}`);
    if (scenario === "after-landing") git("merge", "--ff-only", resultSha);
  }
  await advanceDeliveryRecovery({ ...input, allowTargetResult: scenario === "after-landing" });
  expect(git("rev-parse", "HEAD")).toBe(resultSha);
  expect(git("show", ":local")).toBe("staged content");
  expect(readFileSync(join(root, "local"), "utf8")).toBe("unstaged content\n");
  expect(readFileSync(join(root, "untracked"), "utf8")).toBe("untracked content\n");
  expect(readFileSync(join(root, "file"), "utf8")).toBe("resolved\n");
  expect(git("status", "--porcelain")).toBe("AM local\n?? untracked");
  await expect(advanceDeliveryRecovery(input)).rejects.toMatchObject({ code: "target_moved" });
  await expect(advanceDeliveryRecovery({ ...input, allowTargetResult: true })).resolves.toBeUndefined();
  git("reset", "--hard", resultSha);
  rmSync(join(root, "untracked"));
  git("checkout", "--detach", targetSha);
  git("branch", "-f", "main", targetSha);
  await advanceDeliveryRecovery(input);
  expect(git("rev-parse", "refs/heads/main")).toBe(resultSha);
  expect(git("rev-parse", "HEAD")).toBe(targetSha);
});
