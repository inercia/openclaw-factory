import { realpathSync, readdirSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";

export interface RepositorySearchRoot {
  readonly path: string;
  readonly label?: string;
  readonly kind: "agent-workspace" | "board";
}

export interface DiscoveredRepository {
  readonly path: string;
  readonly label: string;
  readonly root: string;
}

export interface RepositoryDiscoveryResult {
  readonly repositories: readonly DiscoveredRepository[];
  readonly truncated: boolean;
  readonly scannedAt: string;
  readonly depthReached: number;
  readonly directoriesVisited: number;
  readonly elapsedMs: number;
  readonly limit?: RepositoryDiscoveryLimit;
  readonly boardRepositoryPath?: string;
}

export type RepositoryDiscoveryLimit = "maxDepth" | "maxResults" | "timeoutMs";

export interface RepositoryDiscoveryOptions {
  readonly roots: readonly RepositorySearchRoot[];
  readonly excludedPaths?: readonly string[];
  readonly maxDepth?: number;
  readonly maxResults?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_RESULTS = 200;
const DEFAULT_TIMEOUT_MS = 1_000;
const PRUNED_DIRECTORIES = new Set([
  ".beads",
  ".git",
  ".hg",
  ".svn",
  ".openclaw",
  ".cache",
  ".next",
  ".turbo",
  ".venv",
  "tmp",
  "temp",
  "temporary",
  "runtime",
  "worktrees",
  "managed",
  "managed-worktree",
  "managed-worktrees",
  "integrator",
  "integration",
  "integrations",
  "venv",
  "node_modules",
  "dist",
  "build",
  "target",
  "out",
  "coverage",
  "vendor",
]);

function canonical(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !rel.startsWith("/"));
}

function rootLabel(root: RepositorySearchRoot, canonicalRoot: string): string {
  return root.label?.trim() || basename(canonicalRoot) || canonicalRoot;
}

/**
 * Read-only downward repository discovery. It intentionally uses directory
 * entries only: no file contents and no Git subprocess are involved.
 */
export function discoverRepositories(options: RepositoryDiscoveryOptions): RepositoryDiscoveryResult {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxResults = options.maxResults ?? DEFAULT_MAX_RESULTS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const started = now();
  const deadline = started + timeoutMs;
  const excluded = new Set(
    (options.excludedPaths ?? []).flatMap((path) => {
      const value = canonical(path);
      return value ? [value] : [];
    }),
  );
  const roots = options.roots.flatMap((root) => {
    const path = canonical(root.path);
    if (!path || excluded.has(path)) return [];
    return [{ ...root, canonicalPath: path }];
  });
  const found = new Map<string, DiscoveredRepository>();
  let depthReached = 0;
  let directoriesVisited = 0;
  let limit: RepositoryDiscoveryLimit | undefined;
  let boardRepositoryPath: string | undefined;

  const queue = roots.map((source) => ({
    path: source.canonicalPath,
    depth: 0,
    source,
    isRoot: true,
  }));

  // Breadth-first across all roots prevents one wide agent workspace from
  // starving later roots. A shallow repository in every workspace is therefore
  // considered before expensive deeper branches in any one workspace.
  for (let cursor = 0; cursor < queue.length; cursor += 1) {
    if (now() >= deadline) {
      limit = "timeoutMs";
      break;
    }
    if (found.size >= maxResults) {
      limit = "maxResults";
      break;
    }
    const item = queue[cursor]!;
    if (item.depth > maxDepth || !isWithin(item.path, item.source.canonicalPath) || excluded.has(item.path)) {
      continue;
    }

    depthReached = Math.max(depthReached, item.depth);
    directoriesVisited += 1;
    let entries;
    try {
      entries = readdirSync(item.path, { withFileTypes: true });
    } catch {
      continue;
    }
    const git = entries.find((entry) => entry.name === ".git");
    if (git && git.isSymbolicLink()) {
      continue;
    }
    if (git?.isDirectory()) {
      if (item.isRoot) {
        if (item.source.kind === "board") boardRepositoryPath = item.path;
      } else {
        const key = canonical(item.path) ?? item.path;
        if (!excluded.has(key) && !found.has(key)) {
          found.set(key, {
            path: key,
            root: item.source.canonicalPath,
            label: `${rootLabel(item.source, item.source.canonicalPath)}/${relative(item.source.canonicalPath, key)}`,
          });
        }
      }
      // A detected repository is a boundary, including a board root. Never
      // return primary-worktree directories from below another checkout.
      continue;
    }
    if (git) {
      // A .git file identifies a linked worktree, not a primary repository.
      continue;
    }

    if (item.depth >= maxDepth) {
      if (entries.some((entry) => entry.isDirectory() && !PRUNED_DIRECTORIES.has(entry.name))) {
        limit ??= "maxDepth";
      }
      continue;
    }
    for (const entry of entries) {
      if (now() >= deadline) {
        limit = "timeoutMs";
        break;
      }
      if (!entry.isDirectory() || entry.isSymbolicLink() || PRUNED_DIRECTORIES.has(entry.name)) {
        continue;
      }
      const child = resolve(item.path, entry.name);
      if (excluded.has(canonical(child) ?? child)) continue;
      queue.push({ path: child, depth: item.depth + 1, source: item.source, isRoot: false });
    }
  }

  const repositories = [...found.values()].sort((left, right) =>
    left.label.localeCompare(right.label) || left.path.localeCompare(right.path),
  );
  return {
    repositories,
    truncated: limit !== undefined,
    scannedAt: new Date(started).toISOString(),
    depthReached,
    directoriesVisited,
    elapsedMs: Math.max(0, now() - started),
    ...(limit ? { limit } : {}),
    ...(boardRepositoryPath ? { boardRepositoryPath } : {}),
  };
}

export interface RepositoryDiscoveryServiceOptions {
  readonly roots: () => readonly RepositorySearchRoot[];
  readonly excludedPaths?: readonly string[];
  readonly ttlMs?: number;
  readonly scanner?: typeof discoverRepositories;
  readonly now?: () => number;
}

/** Per-gateway cache; an explicit refresh always performs a new bounded scan. */
export class RepositoryDiscoveryService {
  private readonly scanner: typeof discoverRepositories;
  private readonly now: () => number;
  private cached?: { readonly signature: string; readonly at: number; readonly result: RepositoryDiscoveryResult };
  private normalScan?: { readonly signature: string; readonly promise: Promise<RepositoryDiscoveryResult> };
  private refreshScan?: { readonly signature: string; readonly promise: Promise<RepositoryDiscoveryResult> };
  private scanVersion = 0;

  constructor(private readonly options: RepositoryDiscoveryServiceOptions) {
    this.scanner = options.scanner ?? discoverRepositories;
    this.now = options.now ?? Date.now;
  }

  async list(refresh = false): Promise<RepositoryDiscoveryResult> {
    const roots = this.options.roots();
    const signature = roots
      .map((root) => `${root.kind}:${resolve(root.path)}`)
      .sort()
      .join("\n");
    const ttl = this.options.ttlMs ?? 300_000;
    if (!refresh && this.cached?.signature === signature && this.now() - this.cached.at < ttl) {
      return this.cached.result;
    }
    if (refresh && this.refreshScan?.signature === signature) return this.refreshScan.promise;
    if (!refresh && this.refreshScan?.signature === signature) return this.refreshScan.promise;
    if (!refresh && this.normalScan?.signature === signature) return this.normalScan.promise;

    const version = ++this.scanVersion;
    const scan = Promise.resolve().then(() => this.scanner({
      roots,
      ...(this.options.excludedPaths ? { excludedPaths: this.options.excludedPaths } : {}),
    })).then((result) => {
      if (version === this.scanVersion) this.cached = { signature, at: this.now(), result };
      return result;
    });
    if (refresh) this.refreshScan = { signature, promise: scan };
    else this.normalScan = { signature, promise: scan };
    try {
      return await scan;
    } finally {
      if (refresh && this.refreshScan?.promise === scan) this.refreshScan = undefined;
      if (!refresh && this.normalScan?.promise === scan) this.normalScan = undefined;
    }
  }
}

/** Parse runtime agent workspace fields without assuming a hidden host helper. */
export function readAgentRepositorySearchRoots(config: unknown): RepositorySearchRoot[] {
  const roots = new Map<string, RepositorySearchRoot>();
  if (!config || typeof config !== "object") return [];
  const agents = (config as { agents?: unknown }).agents;
  if (!agents || typeof agents !== "object") return [];
  const record = agents as Record<string, unknown>;
  const entries = record.entries;
  if (entries && typeof entries === "object") {
    for (const [id, value] of Object.entries(entries)) {
      if (!value || typeof value !== "object") continue;
      const workspace = (value as { workspace?: unknown }).workspace;
      if (typeof workspace === "string" && workspace.trim()) {
        roots.set(resolve(workspace), { path: resolve(workspace), kind: "agent-workspace" });
      }
    }
  }
  const list = record.list;
  if (Array.isArray(list)) {
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const id = String((item as { id?: unknown }).id ?? "").trim();
      const workspace = (item as { workspace?: unknown }).workspace;
      if (id && typeof workspace === "string" && workspace.trim()) {
        roots.set(resolve(workspace), { path: resolve(workspace), kind: "agent-workspace" });
      }
    }
  }
  const defaults = record.defaults;
  if (defaults && typeof defaults === "object") {
    const workspace = (defaults as { workspace?: unknown }).workspace;
    if (typeof workspace === "string" && workspace.trim()) {
      roots.set(resolve(workspace), { path: resolve(workspace), kind: "agent-workspace" });
    }
  }
  return [...roots.values()];
}

/** Exact canonical directory membership used by repository discovery exclusions. */
export function isDirectoryWithin(path: string, root: string): boolean {
  try {
    return isWithin(realpathSync(path), realpathSync(root));
  } catch {
    return false;
  }
}
