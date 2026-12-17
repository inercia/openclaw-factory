import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  inspectWorktree,
  managedWorktreeName,
  preflightManagedWorktree,
  resolveWorktreeSourceRoot,
  validateRepositoryPath,
} from "./worktree.ts";

const scratch: string[] = [];
const previousGitCeiling = process.env.GIT_CEILING_DIRECTORIES;

beforeEach(() => {
  // Some managed workspaces place TMPDIR below the active checkout. Keep every
  // scratch directory from discovering that checkout as an ancestor repository.
  process.env.GIT_CEILING_DIRECTORIES = tmpdir();
});

function tempDir(name: string): string {
  const root = mkdtempSync(join(tmpdir(), `factory-worktree-${name}-`));
  scratch.push(root);
  return root;
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
    {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        // Test scratch roots can be placed below the checkout by TMPDIR. Stop
        // Git discovery there so an empty fixture cannot inherit the checkout's
        // repository while initialized fixtures still use their own .git.
        GIT_CEILING_DIRECTORIES: tmpdir(),
      },
    },
  ).trim();
}

function repo(name: string): string {
  const root = tempDir(name);
  git(root, ["init", "-q"]);
  writeFileSync(join(root, "README.md"), "# fixture\n");
  git(root, ["add", "README.md"]);
  git(root, ["commit", "-q", "-m", "initial"]);
  return root;
}

afterEach(() => {
  for (const root of scratch.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
  if (previousGitCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
  else process.env.GIT_CEILING_DIRECTORIES = previousGitCeiling;
});

describe("inspectWorktree", () => {
  it("accepts a linked worktree of the same repository and reports its branch", async () => {
    const root = repo("same");
    const path = join(tempDir("checkout"), "work");
    git(root, ["worktree", "add", "-q", "-b", "ticket/test", path]);

    const result = await inspectWorktree({ root, path, branch: "ticket/test" });

    expect(result).toMatchObject({
      ok: true,
      branch: "ticket/test",
      currentBranch: "ticket/test",
      dirty: false,
    });
    expect(result.reason).toBeUndefined();
  });

  it("reports uncommitted changes in a recorded worktree", async () => {
    const root = repo("dirty");
    const path = join(tempDir("checkout-dirty"), "work");
    git(root, ["worktree", "add", "-q", "-b", "ticket/dirty", path]);
    writeFileSync(join(path, "draft.txt"), "unsaved\n");

    const baseRef = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const result = await inspectWorktree({ root, path, baseRef });

    expect(result).toMatchObject({ ok: true, dirty: true, ahead: 0 });
  });

  it("reports commits beyond the requested base ref", async () => {
    const root = repo("ahead");
    const path = join(tempDir("checkout-ahead"), "work");
    git(root, ["worktree", "add", "-q", "-b", "ticket/ahead", path]);
    writeFileSync(join(path, "change.txt"), "committed\n");
    git(path, ["add", "change.txt"]);
    git(path, ["commit", "-q", "-m", "ahead"]);

    const baseRef = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
    const result = await inspectWorktree({ root, path, baseRef });

    expect(result).toMatchObject({ ok: true, dirty: false, ahead: 1 });
  });

  it("never checks out or changes the recorded branch", async () => {
    const root = repo("branch");
    const path = join(tempDir("checkout"), "work");
    git(root, ["worktree", "add", "-q", "-b", "ticket/test", path]);
    git(path, ["checkout", "-q", "-b", "other"]);

    const result = await inspectWorktree({ root, path, branch: "ticket/test" });

    expect(result.ok).toBe(true);
    expect(result.branch).toBe("ticket/test");
    expect(result.currentBranch).toBe("other");
    // The checkout kept the branch git already had.
    expect(git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("other");
  });

  it("reports a missing path", async () => {
    const root = repo("missing");
    const result = await inspectWorktree({ root, path: join(root, "gone") });
    expect(result).toMatchObject({ ok: false, reason: "missing" });
  });

  it("reports a path that is not the top of a worktree", async () => {
    const root = repo("nested");
    mkdirSync(join(root, "sub"), { recursive: true });
    const result = await inspectWorktree({ root, path: join(root, "sub") });
    expect(result).toMatchObject({ ok: false, reason: "not_a_worktree" });
  });

  it("reports a worktree of a different repository", async () => {
    const root = repo("ours");
    const other = repo("other");
    const path = join(tempDir("foreign"), "work");
    git(other, ["worktree", "add", "-q", "-b", "ticket/other", path]);

    const result = await inspectWorktree({ root, path });
    expect(result).toMatchObject({ ok: false, reason: "foreign_worktree" });
  });

  it("reports a workspace that is not a git repository", async () => {
    const root = tempDir("not-git");
    const path = repo("standalone");
    const result = await inspectWorktree({ root, path });
    expect(result).toMatchObject({ ok: false, reason: "workspace_not_git" });
  });
});

describe("resolveWorktreeSourceRoot", () => {
  it("returns the Git top level for a nested workspace root", async () => {
    const root = repo("source");
    mkdirSync(join(root, "nested"), { recursive: true });
    expect(await resolveWorktreeSourceRoot(join(root, "nested"))).toBe(root);
  });

  it("rejects a workspace outside Git", async () => {
    await expect(resolveWorktreeSourceRoot(tempDir("plain"))).rejects.toThrow();
  });
});

describe("managedWorktreeName", () => {
  it("turns a ticket id into a protocol-safe name", () => {
    expect(managedWorktreeName("ob-3i5.79")).toBe("ob-3i5-79");
    expect(managedWorktreeName("ob-3i5.79", "ticket")).toBe("ticket-ob-3i5-79");
    expect(managedWorktreeName("Ünicode ticket!")).toMatch(/^[a-z0-9][a-z0-9-]{0,63}$/);
  });

  it("keeps the name within the 64-character limit", () => {
    const name = managedWorktreeName("a".repeat(80), "prefix");
    expect(name.length).toBeLessThanOrEqual(64);
    expect(name).toMatch(/^[a-z0-9][a-z0-9-]*$/);
  });
});

describe("preflightManagedWorktree", () => {
  const branchExists = (root: string, branch: string): boolean => {
    try {
      git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);
      return true;
    } catch {
      return false;
    }
  };

  it("reports none when no leftover branch exists", async () => {
    const root = repo("none");
    expect(await preflightManagedWorktree({ root, name: "ob-1" })).toEqual({
      state: "none",
      branch: "openclaw/ob-1",
    });
  });

  it("removes a clean merged leftover worktree and branch", async () => {
    const root = repo("clean");
    const path = join(tempDir("checkout"), "ob-1");
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);

    const result = await preflightManagedWorktree({ root, name: "ob-1" });

    expect(result).toMatchObject({ state: "removed", branch: "openclaw/ob-1" });
    expect(branchExists(root, "openclaw/ob-1")).toBe(false);
    expect(git(root, ["worktree", "list"])).not.toContain("ob-1");
  });

  it("removes a merged leftover branch whose worktree directory is gone", async () => {
    const root = repo("gone");
    const path = join(tempDir("checkout"), "ob-1");
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);
    rmSync(path, { recursive: true, force: true });

    const result = await preflightManagedWorktree({ root, name: "ob-1" });

    expect(result.state).toBe("removed");
    expect(branchExists(root, "openclaw/ob-1")).toBe(false);
  });

  it("removes a leftover branch with no worktree", async () => {
    const root = repo("branch-only");
    git(root, ["branch", "openclaw/ob-1"]);
    expect((await preflightManagedWorktree({ root, name: "ob-1" })).state).toBe("removed");
    expect(branchExists(root, "openclaw/ob-1")).toBe(false);
  });

  it("uses only non-forcing Git commands when removing a leftover", async () => {
    const root = repo("non-forcing");
    const path = join(tempDir("checkout-non-forcing"), "ob-1");
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);
    const commands: string[][] = [];

    const result = await preflightManagedWorktree(
      { root, name: "ob-1" },
      async (args, cwd) => {
        commands.push([...args]);
        return git(cwd, [...args]);
      },
    );

    expect(result.state).toBe("removed");
    expect(commands).toContainEqual(["worktree", "remove", path]);
    expect(commands).toContainEqual(["branch", "-d", "openclaw/ob-1"]);
    expect(commands.flat()).not.toContain("--force");
    expect(commands.flat()).not.toContain("-D");
  });

  it("keeps a dirty worktree and its branch", async () => {
    const root = repo("dirty");
    const path = join(tempDir("checkout"), "ob-1");
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);
    writeFileSync(join(path, "wip.txt"), "work\n");

    const result = await preflightManagedWorktree({ root, name: "ob-1" });

    expect(result).toMatchObject({ state: "blocked", reason: "dirty", path: expect.stringContaining("ob-1") });
    expect(branchExists(root, "openclaw/ob-1")).toBe(true);
    expect(git(path, ["status", "--porcelain"])).toContain("wip.txt");
  });

  it("keeps a branch with commits that are not in the base", async () => {
    const root = repo("unmerged");
    const path = join(tempDir("checkout"), "ob-1");
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);
    writeFileSync(join(path, "feature.txt"), "x\n");
    git(path, ["add", "feature.txt"]);
    git(path, ["commit", "-q", "-m", "feature"]);

    const result = await preflightManagedWorktree({ root, name: "ob-1" });

    expect(result).toMatchObject({ state: "blocked", reason: "unmerged" });
    expect(branchExists(root, "openclaw/ob-1")).toBe(true);
    expect(git(root, ["worktree", "list"])).toContain("ob-1");
  });

  it("does not partially remove a branch that is merged only into a custom base", async () => {
    const root = repo("custom-base");
    const path = join(tempDir("checkout-custom-base"), "ob-1");
    git(root, ["branch", "release"]);
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);
    git(root, ["commit", "--allow-empty", "-q", "-m", "source ahead"]);
    git(path, ["commit", "--allow-empty", "-q", "-m", "release advance"]);
    git(root, ["branch", "-f", "release", "openclaw/ob-1"]);

    const result = await preflightManagedWorktree({ root, name: "ob-1", baseRef: "release" });

    expect(result).toMatchObject({ state: "blocked", reason: "unmerged", path });
    expect(branchExists(root, "openclaw/ob-1")).toBe(true);
    expect(git(root, ["worktree", "list"])).toContain(path);
  });

  it("keeps a locked worktree", async () => {
    const root = repo("locked");
    const path = join(tempDir("checkout"), "ob-1");
    git(root, ["worktree", "add", "-q", "-b", "openclaw/ob-1", path]);
    git(root, ["worktree", "lock", path]);

    const result = await preflightManagedWorktree({ root, name: "ob-1" });

    expect(result).toMatchObject({ state: "blocked", reason: "locked" });
    expect(branchExists(root, "openclaw/ob-1")).toBe(true);
    git(root, ["worktree", "unlock", path]);
  });

  it("never removes the branch checked out in the source repository", async () => {
    const root = repo("source");
    git(root, ["checkout", "-q", "-b", "openclaw/ob-1"]);
    const result = await preflightManagedWorktree({ root, name: "ob-1" });
    expect(result).toMatchObject({ state: "blocked", reason: "source_checkout" });
    expect(branchExists(root, "openclaw/ob-1")).toBe(true);
  });

  it("rejects names that are not managed worktree names", async () => {
    const root = repo("name");
    await expect(preflightManagedWorktree({ root, name: "../x" })).rejects.toThrow();
  });
});

describe("validateRepositoryPath", () => {
  it("accepts only a real primary-checkout top level", async () => {
    const root = tempDir("repository");
    mkdirSync(join(root, ".git"));
    await expect(validateRepositoryPath(root, async () => root)).resolves.toBe(root);
    const other = join(root, "other");
    mkdirSync(other);
    await expect(validateRepositoryPath(root, async () => other)).rejects.toThrow(
      "top-level",
    );
    const file = join(root, "not-repo");
    writeFileSync(file, "x");
    await expect(validateRepositoryPath(file, async () => root)).rejects.toThrow("directory");
  });
});
