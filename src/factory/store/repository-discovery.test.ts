import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  discoverRepositories,
  RepositoryDiscoveryService,
  readAgentRepositorySearchRoots,
} from "./repository-discovery.ts";

const roots: string[] = [];
function tree(): string {
  const root = mkdtempSync(join(tmpdir(), "factory-repositories-"));
  roots.push(root);
  return root;
}
function dir(root: string, path: string): string {
  const value = join(root, path);
  mkdirSync(value, { recursive: true });
  return value;
}
function repo(root: string, path: string, git: "directory" | "file" = "directory"): string {
  const value = dir(root, path);
  if (git === "directory") mkdirSync(join(value, ".git"));
  else writeFileSync(join(value, ".git"), "gitdir: elsewhere\n");
  return value;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("repository discovery", () => {
  it("finds repositories strictly below a search root and stops at a root repository", () => {
    const root = tree();
    const nested = repo(root, "src/project");
    const result = discoverRepositories({ roots: [{ path: root, kind: "agent-workspace" }] });
    expect(result.repositories.map((entry) => entry.path)).toEqual([nested]);

    mkdirSync(join(root, ".git"));
    expect(discoverRepositories({ roots: [{ path: root, kind: "agent-workspace" }] }).repositories).toEqual([]);
  });

  it("never discovers an enclosing repository by looking upwards", () => {
    const outer = tree();
    mkdirSync(join(outer, ".git"));
    const workspace = dir(outer, "workspace");
    const inner = repo(workspace, "inner");
    const result = discoverRepositories({ roots: [{ path: workspace, kind: "agent-workspace" }] });
    expect(result.repositories.map((entry) => entry.path)).toEqual([inner]);
    expect(result.repositories.some((entry) => entry.path === outer)).toBe(false);
  });

  it("skips linked worktrees, pruned directories and symlinks", () => {
    const root = tree();
    const linked = repo(root, "linked", "file");
    repo(root, "node_modules/ignored");
    repo(root, ".openclaw/ignored");
    repo(root, "tmp/ignored");
    repo(root, "runtime/ignored");
    repo(root, "integrator/ignored");
    repo(root, "managed-worktree/ignored");
    repo(linked, "nested");
    const real = repo(root, "real");
    repo(real, "nested-should-not-be-returned");
    symlinkSync(real, join(root, "alias"), "dir");
    const result = discoverRepositories({ roots: [{ path: root, kind: "agent-workspace" }] });
    expect(result.repositories.map((entry) => entry.path)).toEqual([real]);
    expect(result.repositories.some((entry) => entry.path === linked)).toBe(false);
  });

  it("reports depth and result-cap truncation", () => {
    const root = tree();
    repo(root, "one/deep");
    repo(root, "two/repo");
    const depth = discoverRepositories({
      roots: [{ path: root, kind: "agent-workspace" }],
      maxDepth: 1,
    });
    expect(depth.repositories).toHaveLength(0);
    expect(depth.truncated).toBe(true);
    expect(depth).toMatchObject({ depthReached: 1, limit: "maxDepth" });

    const capped = discoverRepositories({
      roots: [{ path: root, kind: "agent-workspace" }],
      maxResults: 1,
    });
    expect(capped.repositories).toHaveLength(1);
    expect(capped.truncated).toBe(true);
    expect(capped.limit).toBe("maxResults");
  });

  it("stops cleanly when the time budget expires", () => {
    const root = tree();
    repo(root, "project");
    let clock = 0;
    const result = discoverRepositories({
      roots: [{ path: root, kind: "agent-workspace" }],
      timeoutMs: 1,
      now: () => clock++,
    });
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe("timeoutMs");
  });

  it("deduplicates realpaths across search roots and sorts by label", () => {
    const base = tree();
    const first = dir(base, "first");
    const second = dir(base, "second");
    const repository = repo(first, "repository");
    symlinkSync(repository, join(second, "same"), "dir");
    const result = discoverRepositories({
      roots: [
        { path: second, label: "z-root", kind: "agent-workspace" },
        { path: first, label: "a-root", kind: "agent-workspace" },
      ],
    });
    expect(result.repositories).toHaveLength(1);
    expect(result.repositories[0]?.path).toBe(resolve(repository));
  });

  it("does not let a wide first root starve repositories under a later root", () => {
    const base = tree();
    const first = dir(base, "first");
    const second = dir(base, "second");
    for (let index = 0; index < 300; index += 1) dir(first, `wide-${index}`);
    const expected = repo(second, "project");
    const result = discoverRepositories({
      roots: [
        { path: first, kind: "agent-workspace" },
        { path: second, kind: "agent-workspace" },
      ],
      timeoutMs: 10_000,
    });
    expect(result.repositories.map((entry) => entry.path)).toContain(expected);
  });

  it("honors an exact state or managed-root exclusion without hiding descendants of the state root", () => {
    const state = tree();
    const workspace = dir(state, "workspace-agent");
    const repository = repo(workspace, "project");
    const managed = repo(state, "worktrees/project");
    const result = discoverRepositories({
      roots: [{ path: workspace, kind: "agent-workspace" }],
      excludedPaths: [state, join(state, "worktrees"), managed],
    });
    expect(result.repositories.map((entry) => entry.path)).toEqual([repository]);
  });
});

describe("repository discovery cache", () => {
  it("reuses the result for five minutes and refresh bypasses it", async () => {
    let clock = 100;
    const scanner = vi.fn(() => ({
      repositories: [],
      truncated: false,
      scannedAt: new Date(clock).toISOString(),
      depthReached: 0,
      directoriesVisited: 1,
      elapsedMs: 0,
    }));
    const service = new RepositoryDiscoveryService({
      roots: () => [{ path: "/tmp/workspace", kind: "agent-workspace" }],
      scanner,
      now: () => clock,
    });
    expect(await service.list()).toEqual(await service.list());
    expect(scanner).toHaveBeenCalledTimes(1);
    clock += 299_999;
    await service.list();
    expect(scanner).toHaveBeenCalledTimes(1);
    clock += 2;
    await service.list();
    expect(scanner).toHaveBeenCalledTimes(2);
    await service.list(true);
    expect(scanner).toHaveBeenCalledTimes(3);
  });

  it("coalesces concurrent normal and refresh requests", async () => {
    const scanner = vi.fn(() => ({
      repositories: [],
      truncated: false,
      scannedAt: "2026-01-01T00:00:00.000Z",
      depthReached: 0,
      directoriesVisited: 1,
      elapsedMs: 0,
    }));
    const service = new RepositoryDiscoveryService({
      roots: () => [{ path: "/tmp/workspace", kind: "agent-workspace" }],
      scanner,
    });

    await Promise.all([service.list(), service.list(), service.list()]);
    expect(scanner).toHaveBeenCalledTimes(1);
    await Promise.all([service.list(true), service.list(true)]);
    expect(scanner).toHaveBeenCalledTimes(2);
  });
});

it("reads configured agent workspace roots", () => {
  expect(
    readAgentRepositorySearchRoots({
      agents: {
        defaults: { workspace: "/tmp/default" },
        entries: { coder: { workspace: "/tmp/coder" } },
        list: [{ id: "writer", workspace: "/tmp/writer" }],
      },
    }),
  ).toEqual([
    { path: "/tmp/coder", kind: "agent-workspace" },
    { path: "/tmp/writer", kind: "agent-workspace" },
    { path: "/tmp/default", kind: "agent-workspace" },
  ]);
});
