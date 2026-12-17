import { execFile, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { GitDeliveryEvidenceHost } from "./delivery-evidence-writer.ts";

const execFileAsync = promisify(execFile);
const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A primary checkout on `main` plus a `feature` worktree with one no-op option. */
function fixture(commitAFeature: boolean): { root: string; worktree: string } {
  const base = mkdtempSync(join(tmpdir(), "beads-evidence-"));
  paths.push(base);
  const remote = join(base, "remote.git");
  const root = join(base, "checkout");
  const worktree = join(base, "feature-worktree");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "-b", "main", root]);
  git(root, "config", "user.name", "Beads Test");
  git(root, "config", "user.email", "beads@example.invalid");
  git(root, "remote", "add", "origin", remote);
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "base");
  git(root, "worktree", "add", "-b", "feature", worktree);
  if (commitAFeature) {
    writeFileSync(join(worktree, "feature.txt"), "feature\n");
    git(worktree, "add", "feature.txt");
    git(worktree, "commit", "-m", "feature");
  }
  return { root, worktree };
}

describe("Git delivery evidence host", () => {
  it("refuses a source checkout from another repository", async () => {
    const files = new Map<string, string>([
      ["root:rev-parse --show-toplevel", "/repo"],
      ["work:rev-parse --show-toplevel", "/work"],
      ["root:rev-parse --git-common-dir", "/repo/.git"],
      ["work:rev-parse --git-common-dir", "/other/.git"],
    ]);
    const host = new GitDeliveryEvidenceHost(async (_command, args, cwd) => {
      const key = `${cwd === "/repo" ? "root" : "work"}:${args.join(" ")}`;
      const value = files.get(key);
      if (!value) throw new Error("unexpected command");
      return value;
    });
    await expect(host.inspect({ repositoryRoot: "/repo", worktreePath: "/work", targetBranch: "main" }))
      .rejects.toThrow();
  });

  it("rejects non-hex comment revisions before invoking Git", async () => {
    const host = new GitDeliveryEvidenceHost(async () => "unused");
    await expect(host.resolveCommit({ repositoryRoot: "/repo", revision: "main" }))
      .rejects.toThrow("invalid");
  });

  it("inspects the session checkout and counts its commits ahead of the target", async () => {
    const { root, worktree } = fixture(true);
    const host = new GitDeliveryEvidenceHost(async (command, args, cwd) =>
      (await execFileAsync(command, [...args], { cwd })).stdout.trim());
    const inspection = await host.inspect({
      repositoryRoot: root,
      worktreePath: worktree,
      targetBranch: "main",
      expectedSourceBranch: "feature",
    });
    expect(inspection.sourceBranch).toBe("feature");
    expect(inspection.worktreePath).toBe(worktree);
    expect(inspection.commitsAhead).toBe(1);
    expect(inspection.sourceSha).not.toBe(inspection.targetSha);
  });

  it("refuses a checkout whose branch does not match the session link", async () => {
    const { root, worktree } = fixture(true);
    const host = new GitDeliveryEvidenceHost(async (command, args, cwd) =>
      (await execFileAsync(command, [...args], { cwd })).stdout.trim());
    await expect(host.inspect({
      repositoryRoot: root,
      worktreePath: worktree,
      targetBranch: "main",
      expectedSourceBranch: "openclaw/ob-3i5.200",
    })).rejects.toThrow(/does not match the session branch/);
  });

  it("reports nothing ahead when the source is at the target tip", async () => {
    const { root, worktree } = fixture(false);
    const host = new GitDeliveryEvidenceHost(async (command, args, cwd) =>
      (await execFileAsync(command, [...args], { cwd })).stdout.trim());
    const inspection = await host.inspect({
      repositoryRoot: root,
      worktreePath: worktree,
      targetBranch: "main",
      expectedSourceBranch: "feature",
    });
    expect(inspection.commitsAhead).toBe(0);
    expect(inspection.sourceSha).toBe(inspection.targetSha);
  });
});
