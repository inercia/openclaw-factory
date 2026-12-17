import { readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";

import type { FactoryStoreReader, VerifiedWorkspace, WorkspaceDescriptor } from "./workspaces.ts";
import { WorkspaceRegistry, WorkspaceError, resolveRootShape } from "./workspaces.ts";
import { fingerprintStore, type StoreAdoptionRegistry } from "./store-adoption.ts";

export type DiscoveryMode = "direct" | "recursive";
export type DiscoveryLimit = "maxDepth" | "maxDirectories" | "timeoutMs";

export interface FactoryDiscoveryConfig {
  readonly enabled: boolean;
  readonly mode: DiscoveryMode;
  readonly maxDepth: number;
  readonly maxDirectories: number;
  readonly timeoutMs: number;
  readonly ignore: readonly string[];
}

export const DISCOVERY_LIMITS = {
  maxDepth: 8,
  maxDirectories: 20_000,
  timeoutMs: 10_000,
} as const;

export const DISCOVERY_DEFAULTS: FactoryDiscoveryConfig = {
  enabled: false,
  mode: "direct",
  maxDepth: 3,
  maxDirectories: 2_000,
  timeoutMs: 2_000,
  ignore: [],
};

const ALWAYS_IGNORED = [
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "dist",
  "build",
  "target",
  "out",
  ".cache",
] as const;

export interface DiscoveryScanResult {
  readonly root: string;
  readonly stores: readonly string[];
  readonly truncated: boolean;
  readonly depthReached: number;
  readonly directoriesVisited: number;
  readonly elapsedMs: number;
  readonly limit?: DiscoveryLimit;
}

export interface DiscoveryDiagnostic {
  readonly code:
    | "discovery_duplicate_project"
    | "discovery_invalid_store"
    | "discovery_store_rejected";
  readonly message: string;
  readonly path: string;
  readonly projectId?: string;
  readonly workspaceId?: string;
}

export interface DiscoverySnapshot {
  readonly enabled: boolean;
  readonly mode: DiscoveryMode;
  readonly scans: readonly DiscoveryScanResult[];
  readonly diagnostics: readonly DiscoveryDiagnostic[];
  readonly candidates: readonly DiscoveredStoreCandidate[];
  readonly refreshedAt?: string;
}

export interface DiscoveredStoreCandidate {
  readonly workspaceId: string;
  readonly canonicalPath: string;
  readonly projectId: string;
  readonly prefix?: string;
  readonly fingerprint: string;
  readonly openTickets: number | null;
  readonly automaticDelivery: boolean;
  readonly firstSeen: string;
  readonly lastSeen: string;
  readonly state: "pending" | "adopted" | "ignored";
  readonly previouslyAutoAdopted: boolean;
  readonly warning: string;
}

export interface DiscoveryWalkDependencies {
  readonly readDirectory?: (path: string) => Promise<readonly WalkEntry[]>;
  readonly canonicalize?: (path: string) => Promise<string>;
  readonly now?: () => number;
}

export interface WalkEntry {
  readonly name: string;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
}

/** Filesystem-only discovery. Validation and identity dedupe happen above this seam. */
export async function scanDiscoveryRoot(
  root: string,
  config: FactoryDiscoveryConfig,
  deps: DiscoveryWalkDependencies = {},
): Promise<DiscoveryScanResult> {
  const now = deps.now ?? Date.now;
  const startedAt = now();
  const deadline = startedAt + config.timeoutMs;
  const canonicalize = deps.canonicalize ?? realpath;
  const readDirectory = deps.readDirectory ?? ((path: string) => readdir(path, { withFileTypes: true }));
  const stores: string[] = [];
  const pending: Array<{ path: string; depth: number }> = [{ path: root, depth: 0 }];
  const ignored = new Set([...ALWAYS_IGNORED, ...config.ignore]);
  let directoriesVisited = 0;
  let depthReached = 0;
  let limit: DiscoveryLimit | undefined;

  while (pending.length > 0) {
    if (now() >= deadline) {
      limit = "timeoutMs";
      break;
    }
    if (directoriesVisited >= config.maxDirectories) {
      limit = "maxDirectories";
      break;
    }

    const current = pending.shift()!;
    depthReached = Math.max(depthReached, current.depth);
    directoriesVisited += 1;
    let entries: readonly WalkEntry[];
    try {
      const outcome = await withinDeadline(readDirectory(current.path), deadline, now);
      if (outcome.timedOut) {
        limit = "timeoutMs";
        break;
      }
      entries = outcome.value;
    } catch {
      continue;
    }
    if (now() >= deadline) {
      limit = "timeoutMs";
      break;
    }
    const beads = entries.find((entry) => entry.name === ".beads");
    if (beads && beads.isDirectory() && !beads.isSymbolicLink()) {
      const canonical = await withinDeadline(canonicalize(current.path), deadline, now);
      if (canonical.timedOut) {
        limit = "timeoutMs";
        break;
      }
      stores.push(canonical.value);
      continue;
    }

    const effectiveMaxDepth = config.mode === "direct" ? 1 : config.maxDepth;
    if (current.depth >= effectiveMaxDepth) {
      const descendable = entries.some(
        (entry) =>
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          !ignored.has(entry.name) &&
          !entry.name.startsWith("."),
      );
      if (config.mode === "recursive" && descendable) limit ??= "maxDepth";
      continue;
    }

    const children = entries
      .filter(
        (entry) =>
          entry.isDirectory() &&
          !entry.isSymbolicLink() &&
          !ignored.has(entry.name) &&
          !entry.name.startsWith("."),
      )
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
      pending.push({ path: join(current.path, child.name), depth: current.depth + 1 });
    }
  }

  if (pending.length > 0 && !limit) {
    limit = directoriesVisited >= config.maxDirectories ? "maxDirectories" : "timeoutMs";
  }
  const elapsedMs = Math.max(0, now() - startedAt);
  return {
    root,
    stores,
    truncated: limit !== undefined,
    depthReached,
    directoriesVisited,
    elapsedMs,
    ...(limit ? { limit } : {}),
  };
}

export interface DiscoveryManagerOptions {
  readonly registry: WorkspaceRegistry;
  readonly reader: FactoryStoreReader;
  readonly roots: readonly string[];
  readonly config: FactoryDiscoveryConfig;
  /** Keeps the production CLI runner aligned with the mutable registry. */
  readonly replaceReaderRoots?: (roots: ReadonlyMap<string, string>) => void;
  readonly walk?: DiscoveryWalkDependencies;
  readonly now?: () => Date;
  readonly adoptions?: StoreAdoptionRegistry;
}

/** Opt-in discovery with stable IDs for the lifetime of one plugin generation. */
export class FactoryStoreDiscovery {
  private snapshot: DiscoverySnapshot;
  private refreshPromise?: Promise<DiscoverySnapshot>;
  private readonly projectIds = new Map<string, string>();
  private readonly seen = new Map<string, string>();

  constructor(private readonly options: DiscoveryManagerOptions) {
    this.snapshot = {
      enabled: options.config.enabled,
      mode: options.config.mode,
      scans: [],
      diagnostics: [],
      candidates: [],
    };
  }

  current(): DiscoverySnapshot {
    return this.snapshot;
  }

  start(): void {
    if (!this.options.config.enabled) return;
    void this.refresh();
  }

  async refresh(): Promise<DiscoverySnapshot> {
    if (!this.options.config.enabled) return this.snapshot;
    if (this.refreshPromise) return this.refreshPromise;
    this.refreshPromise = this.run().finally(() => {
      this.refreshPromise = undefined;
    });
    return this.refreshPromise;
  }

  candidates(): readonly DiscoveredStoreCandidate[] {
    return this.snapshot.candidates;
  }

  async adopt(
    workspaceId: string,
    fingerprint: string,
    decidedBy: string,
  ): Promise<DiscoveredStoreCandidate> {
    const candidate = await this.requireCurrentCandidate(workspaceId, fingerprint);
    if (!this.options.adoptions) throw new Error("Store adoption persistence is unavailable");
    await this.options.adoptions.decide({
      canonicalPath: candidate.canonicalPath,
      projectId: candidate.projectId,
      decision: "adopted",
      fingerprint,
      decidedBy,
    });
    await this.refresh();
    return this.requireCandidate(workspaceId);
  }

  async ignore(
    workspaceId: string,
    fingerprint: string,
    decidedBy: string,
  ): Promise<DiscoveredStoreCandidate> {
    const candidate = await this.requireCurrentCandidate(workspaceId, fingerprint);
    if (!this.options.adoptions) throw new Error("Store adoption persistence is unavailable");
    await this.options.adoptions.decide({
      canonicalPath: candidate.canonicalPath,
      projectId: candidate.projectId,
      decision: "ignored",
      fingerprint,
      decidedBy,
    });
    await this.refresh();
    return this.requireCandidate(workspaceId);
  }

  async forget(workspaceId: string): Promise<void> {
    const candidate = this.requireCandidate(workspaceId);
    if (!this.options.adoptions) throw new Error("Store adoption persistence is unavailable");
    await this.options.adoptions.forget(candidate.canonicalPath);
    await this.refresh();
  }

  private async run(): Promise<DiscoverySnapshot> {
    await this.options.adoptions?.load();
    const scans = await Promise.all(
      this.options.roots.map((root) => scanDiscoveryRoot(root, this.options.config, this.options.walk)),
    );
    const candidates = uniquePaths(scans.flatMap((scan) => [...scan.stores]));
    const diagnostics: DiscoveryDiagnostic[] = [];

    const configuredByProject = new Map<string, string>();
    for (const workspaceId of this.options.registry.configuredIds()) {
      try {
        const verified = await this.options.registry.verify(workspaceId, this.options.reader);
        configuredByProject.set(verified.identity.projectId, workspaceId);
      } catch {
        // Configured workspaces retain their existing failure behaviour in snapshots.
      }
    }

    const provisional = new Map<string, WorkspaceDescriptor>();
    for (const [index, root] of candidates.entries()) {
      const workspaceId = `discovery-${index}`;
      provisional.set(workspaceId, { workspaceId, root, shape: resolveRootShape(root) });
    }
    this.options.replaceReaderRoots?.(mergeRoots(this.options.registry.configuredRoots(), provisional));

    const verifiedCandidates: VerifiedCandidate[] = [];
    for (const [workspaceId, descriptor] of provisional) {
      try {
        const verified = await this.options.registry.verifyDescriptor(descriptor, this.options.reader);
        verifiedCandidates.push({ descriptor, verified });
      } catch (error) {
        const failure = error instanceof WorkspaceError
          ? error
          : new WorkspaceError("invalid_store_payload", "Store verification failed", workspaceId);
        diagnostics.push({
          code: "discovery_store_rejected",
          message: failure.message,
          path: descriptor.root,
          workspaceId,
        });
      }
    }

    const winners = new Map<string, VerifiedCandidate>();
    const orderedCandidates = verifiedCandidates.sort((left, right) => {
      const leftKnown = this.projectIds.has(left.verified.identity.projectId) ? 0 : 1;
      const rightKnown = this.projectIds.has(right.verified.identity.projectId) ? 0 : 1;
      return leftKnown - rightKnown || left.descriptor.root.localeCompare(right.descriptor.root);
    });
    for (const candidate of orderedCandidates) {
      const projectId = candidate.verified.identity.projectId;
      const configured = configuredByProject.get(projectId);
      const previous = winners.get(projectId);
      if (configured || previous) {
        diagnostics.push({
          code: "discovery_duplicate_project",
          message: configured
            ? `Discovered store duplicates configured workspace "${configured}"`
            : `Discovered store duplicates ${previous!.verified.root}`,
          path: candidate.descriptor.root,
          projectId,
          workspaceId: configured ?? previous!.id,
        });
        continue;
      }
      const id = this.stableId(projectId, candidate.descriptor.root, this.options.registry.configuredIds(), [...winners.values()]);
      winners.set(projectId, { ...candidate, id });
    }

    const discovered = new Map<string, WorkspaceDescriptor>();
    const storeCandidates: DiscoveredStoreCandidate[] = [];
    for (const candidate of winners.values()) {
      if (candidate.id) {
        const descriptor: WorkspaceDescriptor = {
          workspaceId: candidate.id,
          root: candidate.descriptor.root,
          shape: candidate.descriptor.shape,
        };
        const fingerprint = await fingerprintStore({
          canonicalPath: candidate.descriptor.root,
          identity: candidate.verified.identity,
        });
        const decision = this.options.adoptions?.get(candidate.descriptor.root);
        const current = decision?.fingerprint === fingerprint &&
          decision.projectId === candidate.verified.identity.projectId;
        const state = current ? decision!.decision : "pending";
        const timestamp = (this.options.now?.() ?? new Date()).toISOString();
        const firstSeen = this.seen.get(fingerprint) ?? timestamp;
        this.seen.set(fingerprint, firstSeen);
        const summary = await summarizeCandidate(candidate.descriptor.workspaceId, this.options.reader);
        storeCandidates.push({
          workspaceId: candidate.id,
          canonicalPath: candidate.descriptor.root,
          projectId: candidate.verified.identity.projectId,
          ...(candidate.verified.identity.databaseName
            ? { prefix: candidate.verified.identity.databaseName }
            : {}),
          fingerprint,
          openTickets: summary.openTickets,
          automaticDelivery: summary.automaticDelivery,
          firstSeen,
          lastSeen: timestamp,
          state,
          previouslyAutoAdopted: this.options.adoptions?.isUninitialized() === true,
          warning: "Adopting this store lets Factory agents read and act on its tickets. It starts read-only.",
        });
        if (state === "adopted") discovered.set(candidate.id, descriptor);
      }
    }
    this.options.registry.replaceDiscovered(discovered);
    this.options.replaceReaderRoots?.(this.options.registry.roots());
    this.snapshot = {
      enabled: true,
      mode: this.options.config.mode,
      scans,
      diagnostics,
      candidates: storeCandidates,
      refreshedAt: (this.options.now?.() ?? new Date()).toISOString(),
    };
    return this.snapshot;
  }

  private stableId(
    projectId: string,
    root: string,
    configuredIds: readonly string[],
    winners: readonly VerifiedCandidate[],
  ): string {
    const previous = this.projectIds.get(projectId);
    if (previous) return previous;
    const used = new Set([
      ...configuredIds,
      ...this.projectIds.values(),
      ...winners.flatMap((entry) => entry.id ? [entry.id] : []),
    ]);
    const base = slug(basename(root));
    let id = base;
    if (used.has(id)) {
      const hash = projectId.replace(/-/g, "").slice(0, 8);
      id = `${base}-${hash}`;
      let collision = 2;
      while (used.has(id)) id = `${base.slice(0, 50)}-${hash}-${collision++}`;
    }
    this.projectIds.set(projectId, id);
    return id;
  }

  private requireCandidate(workspaceId: string): DiscoveredStoreCandidate {
    const candidate = this.snapshot.candidates.find((entry) => entry.workspaceId === workspaceId);
    if (!candidate) throw new Error(`Unknown discovered store: ${workspaceId}`);
    return candidate;
  }

  private async requireCurrentCandidate(
    workspaceId: string,
    fingerprint: string,
  ): Promise<DiscoveredStoreCandidate> {
    await this.refresh();
    const candidate = this.requireCandidate(workspaceId);
    if (candidate.fingerprint !== fingerprint) {
      throw new Error("The discovered store changed; refresh and review it again");
    }
    return candidate;
  }
}

interface VerifiedCandidate {
  readonly descriptor: WorkspaceDescriptor;
  readonly verified: VerifiedWorkspace;
  readonly id?: string;
}

async function summarizeCandidate(
  workspaceId: string,
  reader: FactoryStoreReader,
): Promise<{ readonly openTickets: number | null; readonly automaticDelivery: boolean }> {
  const [list, config] = await Promise.all([
    reader.read<unknown>(workspaceId, { command: "list" }),
    reader.read<unknown>(workspaceId, { command: "config" }),
  ]);
  const openTickets = list.ok && Array.isArray(list.value)
    ? list.value.filter((row) => isRecord(row) && row.status !== "closed").length
    : null;
  const configRecord = config.ok && isRecord(config.value) ? config.value : {};
  return {
    openTickets,
    automaticDelivery: configRecord["custom.delivery.integration.trigger"] === "automatic",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function uniquePaths(paths: readonly string[]): string[] {
  return [...new Set(paths)].sort();
}

const TIMED_OUT = Symbol("discovery-timeout");

async function withinDeadline<T>(
  operation: Promise<T>,
  deadline: number,
  now: () => number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  const remaining = Math.max(0, deadline - now());
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), remaining);
    timer.unref?.();
  });
  try {
    const result = await Promise.race([operation, timeout]);
    return result === TIMED_OUT
      ? { timedOut: true }
      : { timedOut: false, value: result };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function mergeRoots(
  configured: ReadonlyMap<string, string>,
  discovered: ReadonlyMap<string, WorkspaceDescriptor>,
): ReadonlyMap<string, string> {
  const roots = new Map(configured);
  for (const [id, descriptor] of discovered) roots.set(id, descriptor.root);
  return roots;
}

function slug(value: string): string {
  const normalized = value
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 55);
  return normalized || `store-${value.length || 1}`;
}
