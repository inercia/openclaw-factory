import { mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";

import {
  FactoryStoreDiscovery,
  DISCOVERY_DEFAULTS,
  scanDiscoveryRoot,
  type FactoryDiscoveryConfig,
} from "./discovery.ts";
import type { FactoryReadRequest, FactoryReadResult } from "./runner.ts";
import { StoreAdoptionRegistry } from "./store-adoption.ts";
import { WorkspaceRegistry, type FactoryStoreReader } from "./workspaces.ts";

let scratch: string;

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "beads-discovery-"));
});

function directory(path: string, withStore = false): string {
  mkdirSync(path, { recursive: true });
  if (withStore) mkdirSync(join(path, ".beads"));
  return path;
}

function config(overrides: Partial<FactoryDiscoveryConfig> = {}): FactoryDiscoveryConfig {
  return { ...DISCOVERY_DEFAULTS, enabled: true, mode: "recursive", ...overrides };
}

function context(root: string, projectId: string, overrides: Record<string, unknown> = {}) {
  return {
    bd_version: "1.3.4",
    beads_dir: join(root, ".beads"),
    dolt_mode: "server",
    is_redirected: false,
    is_worktree: false,
    project_id: projectId,
    schema_version: 1,
    ...overrides,
  };
}

function discoveryReader(
  roots: Map<string, string>,
  projects: Map<string, string>,
  overrides = new Map<string, Record<string, unknown>>(),
): FactoryStoreReader {
  return {
    read: async <T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> => {
      const root = roots.get(workspaceId);
      const projectId = root ? projects.get(realpathSync(root)) : undefined;
      if (!root || !projectId) {
        return {
          ok: false,
          error: Object.assign(new Error("unknown"), { code: "unknown_workspace" }),
          durationMs: 1,
        } as FactoryReadResult<T>;
      }
      const value = request.command === "where"
        ? { path: join(root, ".beads"), schema_version: 1 }
        : context(root, projectId, overrides.get(root));
      return { ok: true, value: value as T, durationMs: 1 };
    },
  };
}

describe("store discovery scanning", () => {
  it("direct mode finds the root and one level down but not deeper stores", async () => {
    const root = directory(join(scratch, "root"));
    const direct = directory(join(root, "direct"), true);
    directory(join(root, "branch", "deep"), true);

    const result = await scanDiscoveryRoot(root, config({ mode: "direct" }));
    expect(result.stores).toEqual([direct]);
    expect(result.truncated).toBe(false);
  });

  it("recursive mode reaches depth 3 but not depth 4 by default", async () => {
    const root = directory(join(scratch, "root"));
    const depth3 = directory(join(root, "one", "two", "three"), true);
    const depth4 = join(depth3, "four");
    directory(depth4, true);

    const result = await scanDiscoveryRoot(root, config());
    expect(result.stores).toEqual([depth3]);
    expect(result.depthReached).toBe(3);
    expect(result.truncated).toBe(false);
  });

  it("lowering maxDepth cuts the walk and reports the fired limit", async () => {
    const root = directory(join(scratch, "root"));
    directory(join(root, "one", "two"), true);

    const result = await scanDiscoveryRoot(root, config({ maxDepth: 1 }));
    expect(result.stores).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe("maxDepth");
  });

  it("bounds wide trees while retaining stores already found", async () => {
    const root = directory(join(scratch, "root"));
    directory(join(root, "a"), true);
    directory(join(root, "b"), true);
    directory(join(root, "c"), true);

    const result = await scanDiscoveryRoot(root, config({ maxDirectories: 2 }));
    expect(result.stores).toEqual([join(root, "a")]);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe("maxDirectories");
    expect(result.directoriesVisited).toBe(2);
  });

  it("truncates cleanly when a deliberately slow walker hits the deadline", async () => {
    const now = { value: 0 };
    const entry = (name: string) => ({
      name,
      isDirectory: () => true,
      isSymbolicLink: () => false,
    });
    const result = await scanDiscoveryRoot("/root", config({ timeoutMs: 5 }), {
      now: () => now.value,
      readDirectory: async () => {
        now.value += 10;
        return [entry("child")];
      },
      canonicalize: async (path) => path,
    });
    expect(result.stores).toEqual([]);
    expect(result.truncated).toBe(true);
    expect(result.limit).toBe("timeoutMs");
  });

  it("skips ignored, build, custom and dot directories without following symlinks", async () => {
    const root = directory(join(scratch, "root"));
    directory(join(root, "node_modules", "store"), true);
    directory(join(root, "dist", "store"), true);
    directory(join(root, ".hidden", "store"), true);
    directory(join(root, "generated", "store"), true);
    const target = directory(join(scratch, "outside"), true);
    symlinkSync(target, join(root, "linked"));
    const visible = directory(join(root, "visible"), true);

    const result = await scanDiscoveryRoot(root, config({ ignore: ["generated"] }));
    expect(result.stores).toEqual([visible]);
  });

  it("does not descend below a discovered store", async () => {
    const root = directory(join(scratch, "root"));
    const store = directory(join(root, "store"), true);
    directory(join(store, "nested"), true);

    const result = await scanDiscoveryRoot(root, config());
    expect(result.stores).toEqual([store]);
  });
});

describe("discovery registry", () => {
  it("keeps candidates out of the registry until an exact fingerprint is adopted", async () => {
    const root = directory(join(scratch, "configured"));
    const store = directory(join(root, "candidate"), true);
    const projectId = "aaaaaaaa-1111-4111-8111-111111111111";
    const projects = new Map([[realpathSync(store), projectId]]);
    const roots = new Map<string, string>([["container", root]]);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } });
    const adoptions = new StoreAdoptionRegistry(join(scratch, "state", "adoptions.json"));
    const manager = new FactoryStoreDiscovery({
      registry,
      reader: discoveryReader(roots, projects),
      roots: [root],
      config: config(),
      adoptions,
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });

    await manager.refresh();
    const candidate = manager.candidates()[0]!;
    expect(registry.ids()).toEqual(["container"]);
    expect(candidate).toMatchObject({ state: "pending", automaticDelivery: false });

    await expect(manager.adopt(candidate.workspaceId, "0".repeat(64), "operator"))
      .rejects.toThrow(/changed/i);
    const adopted = await manager.adopt(candidate.workspaceId, candidate.fingerprint, "operator");
    expect(adopted.state).toBe("adopted");
    expect(registry.ids()).toContain(candidate.workspaceId);

    const restarted = new FactoryStoreDiscovery({
      registry: WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } }),
      reader: discoveryReader(roots, projects),
      roots: [root],
      config: config(),
      adoptions: new StoreAdoptionRegistry(adoptions.file),
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });
    await restarted.refresh();
    expect(restarted.candidates()[0]?.state).toBe("adopted");
  });

  it("persists ignored decisions and voids adoption when the path holds another store", async () => {
    const root = directory(join(scratch, "configured"));
    const store = directory(join(root, "candidate"), true);
    const projects = new Map([[realpathSync(store), "aaaaaaaa-1111-4111-8111-111111111111"]]);
    const roots = new Map<string, string>([["container", root]]);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } });
    const adoptions = new StoreAdoptionRegistry(join(scratch, "state", "adoptions.json"));
    const manager = new FactoryStoreDiscovery({
      registry,
      reader: discoveryReader(roots, projects),
      roots: [root],
      config: config(),
      adoptions,
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });
    await manager.refresh();
    const candidate = manager.candidates()[0]!;
    await manager.ignore(candidate.workspaceId, candidate.fingerprint, "operator");
    expect(manager.candidates()[0]?.state).toBe("ignored");
    expect(registry.ids()).toEqual(["container"]);

    const restarted = new FactoryStoreDiscovery({
      registry: WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } }),
      reader: discoveryReader(roots, projects),
      roots: [root],
      config: config(),
      adoptions: new StoreAdoptionRegistry(adoptions.file),
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });
    await restarted.refresh();
    expect(restarted.candidates()[0]?.state).toBe("ignored");

    await manager.adopt(candidate.workspaceId, candidate.fingerprint, "operator");
    renameSync(store, join(root, "replaced"));
    const replacement = directory(store, true);
    projects.set(realpathSync(replacement), "bbbbbbbb-1111-4111-8111-111111111111");
    await manager.refresh();
    const replacementCandidate = manager.candidates().find((entry) => entry.canonicalPath === replacement)!;
    expect(replacementCandidate.state).toBe("pending");
    expect(registry.ids()).toEqual(["container"]);
  });

  it("deduplicates by project identity, rejects worktrees and keeps stable IDs", async () => {
    const root = directory(join(scratch, "configured"));
    const first = directory(join(root, "shared"), true);
    const duplicate = directory(join(root, "duplicate"), true);
    const second = directory(join(root, "other", "shared"), true);
    const worktree = directory(join(root, "worktree"), true);
    const redirected = directory(join(root, "redirected"), true);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } });
    const projectA = "aaaaaaaa-1111-4111-8111-111111111111";
    const projectB = "bbbbbbbb-1111-4111-8111-111111111111";
    const projectC = "cccccccc-1111-4111-8111-111111111111";
    const projectD = "dddddddd-1111-4111-8111-111111111111";
    const projects = new Map([
      [realpathSync(first), projectA],
      [realpathSync(duplicate), projectA],
      [realpathSync(second), projectB],
      [realpathSync(worktree), projectC],
      [realpathSync(redirected), projectD],
    ]);
    const roots = new Map<string, string>([["container", root]]);
    const reader = discoveryReader(roots, projects, new Map([
      [worktree, { is_worktree: true }],
      [redirected, { is_redirected: true }],
    ]));
    const manager = new FactoryStoreDiscovery({
      registry,
      reader,
      roots: [root],
      config: config(),
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });

    const initial = await manager.refresh();
    const ids = manager.candidates().map((entry) => entry.workspaceId);
    expect(ids).toHaveLength(2);
    expect(manager.candidates().map((entry) => entry.canonicalPath).sort()).toEqual([duplicate, second].sort());
    expect(ids).toEqual(expect.arrayContaining(["duplicate", "shared"]));
    expect(registry.ids()).toEqual(["container"]);
    expect(initial.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: "discovery_duplicate_project", path: first }),
      expect.objectContaining({ code: "discovery_store_rejected", path: worktree }),
      expect.objectContaining({ code: "discovery_store_rejected", path: redirected }),
    ]));
    await manager.refresh();
    expect(manager.candidates().map((entry) => entry.workspaceId)).toEqual(ids);
  });

  it("gives distinct IDs to different projects with the same directory name", async () => {
    const root = directory(join(scratch, "configured"));
    const first = directory(join(root, "one", "project"), true);
    const second = directory(join(root, "two", "project"), true);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } });
    const projects = new Map([
      [realpathSync(first), "aaaaaaaa-1111-4111-8111-111111111111"],
      [realpathSync(second), "bbbbbbbb-1111-4111-8111-111111111111"],
    ]);
    const roots = new Map<string, string>([["container", root]]);
    const manager = new FactoryStoreDiscovery({
      registry,
      reader: discoveryReader(roots, projects),
      roots: [root],
      config: config(),
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });
    await manager.refresh();
    const discovered = manager.candidates().map((entry) => entry.workspaceId);
    expect(discovered).toEqual(expect.arrayContaining(["project", expect.stringMatching(/^project-[a-f0-9]{8}$/)]));
    expect(registry.ids()).toEqual(["container"]);
  });

  it("does no filesystem or identity work while disabled", async () => {
    const root = directory(join(scratch, "configured"));
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } });
    let reads = 0;
    const reader: FactoryStoreReader = {
      read: async () => {
        reads += 1;
        throw new Error("unexpected read");
      },
    };
    const manager = new FactoryStoreDiscovery({ registry, reader, roots: [root], config: config({ enabled: false }) });
    await manager.refresh();
    expect(reads).toBe(0);
    expect(registry.ids()).toEqual(["container"]);
    expect(manager.current()).toMatchObject({ enabled: false, scans: [] });
  });

  it("preserves a discovered ID when the same project moves", async () => {
    const root = directory(join(scratch, "configured"));
    const original = directory(join(root, "old-name"), true);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { container: root } });
    const projectId = "aaaaaaaa-1111-4111-8111-111111111111";
    const projects = new Map([[realpathSync(original), projectId]]);
    const roots = new Map<string, string>([["container", root]]);
    const manager = new FactoryStoreDiscovery({
      registry,
      reader: discoveryReader(roots, projects),
      roots: [root],
      config: config(),
      replaceReaderRoots: (next) => {
        roots.clear();
        for (const [id, path] of next) roots.set(id, path);
      },
    });
    await manager.refresh();
    const id = manager.candidates()[0]!.workspaceId;
    expect(id).toBe("old-name");

    const moved = join(root, "new-name");
    renameSync(original, moved);
    projects.clear();
    projects.set(realpathSync(moved), projectId);
    await manager.refresh();
    expect(manager.candidates().find((entry) => entry.workspaceId === id)?.canonicalPath).toBe(moved);
    expect(manager.candidates().map((entry) => entry.workspaceId)).not.toContain("new-name");
  });
});
