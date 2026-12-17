import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { GitDeliveryIntegrationHost, normalizeRepositoryIdentity } from "./delivery-integration-host.ts";
import type { DeliveryEvidence } from "./delivery-evidence.ts";
import type { DeliveryPolicy } from "./delivery-policy.ts";

const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture(): { evidence: DeliveryEvidence; policy: DeliveryPolicy; root: string; worktree: string } {
  const base = mkdtempSync(join(tmpdir(), "beads-delivery-"));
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
  const baseSha = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-b", "feature", worktree);
  writeFileSync(join(worktree, "feature.txt"), "feature\n");
  git(worktree, "add", "feature.txt");
  git(worktree, "commit", "-m", "feature");
  const sourceSha = git(worktree, "rev-parse", "HEAD");
  const policy: DeliveryPolicy = {
    schemaVersion: 1,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
  };
  const evidence: DeliveryEvidence = {
    schemaVersion: 1,
    repository: { id: normalizeRepositoryIdentity(remote), root },
    target: { branch: "main", expectedBaseSha: baseSha },
    worktree: { path: worktree, branch: "feature", verifiedAt: "2026-11-23T00:00:00Z" },
    primarySession: {
      session: { sessionKey: "agent:programador:main" },
      linkedAt: "2026-11-23T00:00:00Z",
    },
    roleSessions: [],
    implementation: {
      run: { runId: "run-1", sessionKey: "agent:programador:main" },
      headSha: sourceSha,
      checks: [{ name: "test", status: "passed" }],
      limitations: [],
    },
  };
  return { evidence, policy, root, worktree };
}

describe("GitDeliveryIntegrationHost", () => {
  it.each([
    ["MERGED", "merged"],
    ["OPEN", "open"],
    ["CLOSED", "closed"],
  ] as const)("authoritatively reconciles %s pull-request state", async (githubState, expectedState) => {
    const { evidence, policy, root } = fixture();
    const pullPolicy = { ...policy, integrationMode: "pull_request" as const };
    const publicationSha = evidence.implementation!.headSha;
    const commands: string[] = [];
    const host = new GitDeliveryIntegrationHost(async (command, args, cwd) => {
      if (command !== "gh") {
        commands.push(`${command} ${args.join(" ")}`);
        return execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
      }
      commands.push(`${command} ${args.join(" ")}`);
      return JSON.stringify([{
        number: 7,
        url: "https://github.com/acme/project/pull/7",
        state: githubState,
        headRefOid: publicationSha,
        mergeCommit: githubState === "MERGED" ? { oid: publicationSha } : null,
        mergedAt: githubState === "MERGED" ? "2026-11-24T00:00:00Z" : null,
      }]);
    });
    const preflight = await host.inspect({ evidence, policy: pullPolicy });
    const result = await host.reconcile({ evidence, policy: pullPolicy, preflight });

    expect(result).toMatchObject(expectedState === "merged"
      ? { state: "integrated", pullRequest: { state: "merged" } }
      : expectedState === "open"
        ? { state: "pending", pullRequest: { state: "open" } }
        : { state: "failed", failure: "pull_request_closed_unmerged", pullRequest: { state: "closed" } });
    expect(commands.some((entry) => entry.startsWith("gh pr list"))).toBe(true);
    expect(root).toBe(evidence.repository.root);
  });

  it("merges verified source work into an explicit clean local target", async () => {
    const { evidence, policy, root, worktree } = fixture();
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });

    expect(preflight).toMatchObject({
      repositoryId: evidence.repository.id,
      sourceSha: evidence.implementation!.headSha,
      sourceBranch: "feature",
      worktreeClean: true,
      implementationAlreadyPresent: false,
    });
    expect(await host.reconcile({ evidence, policy, preflight })).toMatchObject({
      state: "failed",
      failure: "not_integrated:source_is_not_an_ancestor_of_target",
    });

    const merged = await host.directMerge({ evidence, policy, preflight });
    expect(merged.state).toBe("integrated");
    const resulting = git(root, "rev-parse", "main");
    git(root, "merge-base", "--is-ancestor", evidence.implementation!.headSha, resulting);
    expect(git(root, "status", "--porcelain")).toBe("");
    expect(git(worktree, "status", "--porcelain")).toBe("");
  });

  it("captures exact conflict paths before aborting the merge", async () => {
    const { evidence, policy, root, worktree } = fixture();
    const conflictPaths = ["README.md", "notes café.txt "];
    for (const directory of [root, worktree]) {
      writeFileSync(join(directory, conflictPaths[0]), directory);
      writeFileSync(join(directory, conflictPaths[1]), directory);
      git(directory, "add", "--", ...conflictPaths);
      git(directory, "commit", "-m", "Divergent edit");
    }
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });

    expect(await host.directMerge({ evidence, policy, preflight })).toMatchObject({
      state: "failed",
      failureCode: "conflict",
      conflictPaths,
    });
    expect(git(root, "rev-parse", "HEAD")).toBe(preflight.targetSha);
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("keeps source verification independent from target-local edits", async () => {
    const { evidence, policy, root, worktree } = fixture();
    writeFileSync(join(root, "local.txt"), "keep this file");
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });

    expect(preflight.worktreeClean).toBe(true);
    expect(await host.directMerge({ evidence, policy, preflight })).toMatchObject({
      state: "failed",
      failureCode: "dirty_target",
    });
    expect(git(root, "status", "--porcelain")).toBe("?? local.txt");
    writeFileSync(join(worktree, "source-local.txt"), "unverified source edit");
    expect((await host.inspect({ evidence, policy })).worktreeClean).toBe(false);
  });

  it("ignores generated runtime files without ignoring genuine source dirtiness", async () => {
    const { evidence, policy, worktree } = fixture();
    mkdirSync(join(worktree, ".openclaw", "tmp"), { recursive: true });
    writeFileSync(join(worktree, ".openclaw", "tmp", "cache.json"), "runtime");
    const host = new GitDeliveryIntegrationHost();

    expect((await host.inspect({ evidence, policy })).worktreeClean).toBe(true);
    writeFileSync(join(worktree, "source.txt"), "keep this user work");
    expect((await host.inspect({ evidence, policy })).worktreeClean).toBe(false);
  });

  it("classifies local changes after preflight and preserves them", async () => {
    const { evidence, policy, root } = fixture();
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });
    writeFileSync(join(root, "feature.txt"), "local copy");

    expect(await host.directMerge({ evidence, policy, preflight })).toMatchObject({
      state: "failed",
      failureCode: "dirty_target",
    });
    expect(git(root, "status", "--porcelain")).toBe("?? feature.txt");
  });

  it("does not let target runtime artifacts block a direct merge", async () => {
    const { evidence, policy, root } = fixture();
    mkdirSync(join(root, ".openclaw", "tmp"), { recursive: true });
    writeFileSync(join(root, ".openclaw", "tmp", "state.json"), "runtime");
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });

    expect(await host.directMerge({ evidence, policy, preflight })).toMatchObject({ state: "integrated" });
    expect(git(root, "status", "--porcelain", "--untracked-files=all"))
      .toBe("?? .openclaw/tmp/state.json");
  });

  it("classifies a missing source commit", async () => {
    const { evidence, policy } = fixture();
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });

    expect(await host.directMerge({
      evidence,
      policy,
      preflight: { ...preflight, sourceSha: "f".repeat(40) },
    })).toMatchObject({ state: "failed", failureCode: "source_missing" });
  });

  it("classifies a moved target without attempting the merge", async () => {
    const { evidence, policy, root } = fixture();
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy });
    git(root, "commit", "--allow-empty", "-m", "Move target");

    expect(await host.directMerge({ evidence, policy, preflight })).toMatchObject({
      state: "failed",
      failureCode: "target_changed",
    });
    expect(git(root, "log", "-1", "--format=%s")).toBe("Move target");
  });

  it("does not surface arbitrary Git error output in stored failure text", async () => {
    const { evidence, policy, root } = fixture();
    const host = new GitDeliveryIntegrationHost(async (command, args, cwd) => {
      if (args[0] === "merge" && args[1] === "--no-edit") {
        throw new Error("fatal: /private/fixture https://user:secret@example.invalid " + "private".repeat(100));
      }
      return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    });
    const preflight = await host.inspect({ evidence, policy });

    expect(await host.directMerge({ evidence, policy, preflight })).toEqual({
      state: "failed",
      failureCode: "merge_error",
      failure: "Git could not complete the direct merge",
    });
    expect(git(root, "status", "--porcelain")).toBe("");
  });

  it("reconciles an already integrated source without a duplicate merge", async () => {
    const { evidence, policy, root } = fixture();
    const host = new GitDeliveryIntegrationHost();
    git(root, "merge", "--no-edit", evidence.implementation!.headSha);
    const preflight = await host.inspect({ evidence, policy });

    const result = await host.reconcile({ evidence, policy, preflight });
    expect(result).toEqual({ state: "integrated", resultingSha: git(root, "rev-parse", "HEAD") });
  });

  it("reports dirty source and target worktrees before any effect", async () => {
    const { evidence, policy, worktree } = fixture();
    writeFileSync(join(worktree, "dirty.txt"), "dirty\n");

    const preflight = await new GitDeliveryIntegrationHost().inspect({ evidence, policy });
    expect(preflight.worktreeClean).toBe(false);
  });

  it("covers the exact broker marker and a marker-only publication", async () => {
    const { worktree, evidence } = fixture();
    const reviewedSha = evidence.implementation!.headSha;
    git(worktree, "commit", "--allow-empty", "-m", "Publish feature", "-m", "OpenClaw-Publication: request-1");
    const publishedSha = git(worktree, "rev-parse", "HEAD");

    await expect(new GitDeliveryIntegrationHost().publishedHeadCovers({
      repositoryRoot: worktree,
      reviewedSha,
      publishedSha,
      requestId: "request-1",
    })).resolves.toBe(true);
  });

  it("covers a marker followed by the broker's clean target merge", async () => {
    const { worktree, root, evidence } = fixture();
    const reviewedSha = evidence.implementation!.headSha;
    writeFileSync(join(root, "target.txt"), "target\n");
    git(root, "add", "target.txt");
    git(root, "commit", "-m", "target advance");
    git(worktree, "commit", "--allow-empty", "-m", "Publish feature", "-m", "OpenClaw-Publication: request-1");
    git(worktree, "merge", "--no-edit", "main");
    git(worktree, "commit", "--amend", "-m", "Merge target", "-m", "OpenClaw-Publication: request-1");

    await expect(new GitDeliveryIntegrationHost().publishedHeadCovers({
      repositoryRoot: root,
      reviewedSha,
      publishedSha: git(worktree, "rev-parse", "HEAD"),
      requestId: "request-1",
    })).resolves.toBe(true);
  });

  it("rejects hand-made content, a wrong request id and non-ancestor heads", async () => {
    const { worktree, evidence } = fixture();
    const reviewedSha = evidence.implementation!.headSha;
    writeFileSync(join(worktree, "handmade.txt"), "unreviewed\n");
    git(worktree, "add", "handmade.txt");
    git(worktree, "commit", "-m", "Handmade", "-m", "OpenClaw-Publication: request-1");
    const handMadeSha = git(worktree, "rev-parse", "HEAD");
    const host = new GitDeliveryIntegrationHost();

    await expect(host.publishedHeadCovers({
      repositoryRoot: worktree,
      reviewedSha,
      publishedSha: handMadeSha,
      requestId: "request-1",
    })).resolves.toBe(false);
    git(worktree, "reset", "--hard", reviewedSha);
    git(worktree, "commit", "--allow-empty", "-m", "Publish feature", "-m", "OpenClaw-Publication: request-2");
    const markerSha = git(worktree, "rev-parse", "HEAD");
    await expect(host.publishedHeadCovers({
      repositoryRoot: worktree,
      reviewedSha,
      publishedSha: markerSha,
      requestId: "request-1",
    })).resolves.toBe(false);
    await expect(host.publishedHeadCovers({
      repositoryRoot: worktree,
      reviewedSha: markerSha,
      publishedSha: reviewedSha,
      requestId: "request-2",
    })).resolves.toBe(false);
  });

  it("rejects a target merge that required manual conflict resolution", async () => {
    const { worktree, root } = fixture();
    writeFileSync(join(worktree, "README.md"), "feature\n");
    git(worktree, "add", "README.md");
    git(worktree, "commit", "-m", "reviewed feature edit");
    const reviewedSha = git(worktree, "rev-parse", "HEAD");
    writeFileSync(join(root, "README.md"), "target\n");
    git(root, "add", "README.md");
    git(root, "commit", "-m", "target edit");
    git(worktree, "commit", "--allow-empty", "-m", "Publish feature", "-m", "OpenClaw-Publication: request-1");
    expect(() => git(worktree, "merge", "--no-edit", "main")).toThrow();
    writeFileSync(join(worktree, "README.md"), "resolved by hand\n");
    git(worktree, "add", "README.md");
    git(worktree, "commit", "-m", "Merge target", "-m", "OpenClaw-Publication: request-1");

    await expect(new GitDeliveryIntegrationHost().publishedHeadCovers({
      repositoryRoot: root,
      reviewedSha,
      publishedSha: git(worktree, "rev-parse", "HEAD"),
      requestId: "request-1",
    })).resolves.toBe(false);
  });
});
