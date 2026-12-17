import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { inspectWorktreeRetirement } from "./worktree-retirement.ts";

const roots: string[] = [];

function git(root: string, args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: root, encoding: "utf8" }).trim();
}

function repository(): { root: string; snapshot: string; target: string; base: string } {
  const root = mkdtempSync(join(tmpdir(), "factory-retirement-"));
  roots.push(root);
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "user.name", "Test"]);
  writeFileSync(join(root, "tracked.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "base"]);
  const base = git(root, ["rev-parse", "HEAD"]);
  git(root, ["checkout", "-b", "snapshot"]);
  git(root, ["commit", "--allow-empty", "-m", "empty snapshot"]);
  const snapshot = git(root, ["rev-parse", "HEAD"]);
  return { root, snapshot, target: "main", base };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("inspectWorktreeRetirement", () => {
  it("prints exact retirement arguments for an empty snapshot retained by the target", async () => {
    const { root, snapshot, target } = repository();
    git(root, ["update-ref", "refs/openclaw/snapshots/fixture", snapshot]);
    const result = await inspectWorktreeRetirement({
      root,
      targetRef: target,
      worktree: {
        id: "snapshot-id",
        name: "ob-a",
        repoRoot: root,
        branch: "openclaw/ob-a",
        baseRef: target,
        ownerKind: "session",
        ownerId: "agent:gone:session",
        snapshotRef: "refs/openclaw/snapshots/fixture",
        removedAt: 1234,
      },
    });
    expect(result.redundant).toBe(true);
    expect(result.command).toBe(
      `'openclaw' 'worktrees' 'retire-snapshot' 'snapshot-id' ` +
      `'--expected-ref' 'refs/openclaw/snapshots/fixture' ` +
      `'--expected-oid' '${snapshot}' '--removed-at' '1234' ` +
      `'--retained-ref' 'main' '--retained-oid' '${git(root, ["rev-parse", target])}'`,
    );
  });

  it("refuses a snapshot that changes its parent tree", async () => {
    const { root, target } = repository();
    writeFileSync(join(root, "tracked.txt"), "changed\n");
    git(root, ["commit", "-am", "non-empty snapshot"]);
    const snapshot = git(root, ["rev-parse", "HEAD"]);
    git(root, ["update-ref", "refs/openclaw/snapshots/fixture", snapshot]);
    const result = await inspectWorktreeRetirement({
      root,
      targetRef: target,
      worktree: {
        id: "snapshot-id", name: "ob-a", repoRoot: root, branch: "openclaw/ob-a",
        ownerKind: "session", snapshotRef: "refs/openclaw/snapshots/fixture", removedAt: 1234,
      },
    });
    expect(result).toMatchObject({ redundant: false, reason: "the snapshot changes its parent tree" });
    expect(result.command).toBeUndefined();
  });

  it("refuses an empty snapshot whose parent is not in the target", async () => {
    const { root, target } = repository();
    git(root, ["checkout", target]);
    writeFileSync(join(root, "other.txt"), "target advanced separately\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "target advanced"]);
    git(root, ["checkout", "--orphan", "unrelated"]);
    git(root, ["rm", "-rf", "."]);
    writeFileSync(join(root, "other.txt"), "unrelated\n");
    git(root, ["add", "."]);
    git(root, ["commit", "-m", "unrelated root"]);
    git(root, ["commit", "--allow-empty", "-m", "empty snapshot"]);
    const snapshot = git(root, ["rev-parse", "HEAD"]);
    git(root, ["update-ref", "refs/openclaw/snapshots/fixture", snapshot]);
    const result = await inspectWorktreeRetirement({
      root,
      targetRef: target,
      worktree: {
        id: "snapshot-id", name: "ob-a", repoRoot: root, branch: "openclaw/ob-a",
        ownerKind: "session", snapshotRef: "refs/openclaw/snapshots/fixture", removedAt: 1234,
      },
    });
    expect(result.redundant).toBe(false);
    expect(result.reason).toContain("not an ancestor");
  });
});
