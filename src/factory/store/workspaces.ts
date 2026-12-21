/**
 * Configured workspace registry and effective-store validation.
 *
 * The registry is the authority boundary for reads: callers name a workspace
 * ID, never a path. Roots are configured, canonicalized and authorized here.
 * Verification fails closed for redirects, worktrees, unsupported Dolt modes,
 * version drift and unsupported store identity.
 *
 * Identity is `project_id` + `schema_version` + `dolt_mode`, not a path string:
 * the host sees `/srv/factory/.beads` while a sandbox bind sees `/factory/.beads`
 * for the same database.
 */

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";

import {
  type FactoryReadFailureCode,
  type FactoryReadRequest,
  type FactoryReadResult,
} from "./runner.ts";
import { FACTORY_MINIMUM_BD_VERSION, isBdVersionSupported } from "./bd-version.ts";

/** Minimal reader surface; every store client satisfies it structurally. */
export interface FactoryStoreReader {
  read<T = unknown>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>>;
}

export type WorkspaceErrorCode =
  | FactoryReadFailureCode
  | "beads_dir_outside_root"
  | "duplicate_project"
  | "duplicate_root"
  | "invalid_config"
  | "invalid_store_payload"
  | "missing_executable"
  | "missing_root"
  | "not_a_directory"
  | "overlapping_root"
  | "store_not_embedded"
  | "store_redirected"
  | "store_worktree"
  | "unknown_workspace"
  | "unsupported_identity"
  | "version_mismatch";

export class WorkspaceError extends Error {
  readonly code: WorkspaceErrorCode;
  readonly workspaceId?: string;
  readonly shape?: WorkspaceRootShape;

  constructor(
    code: WorkspaceErrorCode,
    message: string,
    workspaceId?: string,
    shape?: WorkspaceRootShape,
  ) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
    this.workspaceId = workspaceId;
    this.shape = shape;
  }

  withShape(shape: WorkspaceRootShape): WorkspaceError {
    return this.shape ? this : new WorkspaceError(this.code, this.message, this.workspaceId, shape);
  }
}

export type WorkspaceRootShape = "store-root" | "checkout";

export interface WorkspaceDescriptor {
  readonly workspaceId: string;
  readonly root: string;
  /** How the configured root owns its direct `.beads` directory. */
  readonly shape: WorkspaceRootShape;
  /**
   * Store-owned display metadata (ob-gqo.1). Absent until the store is read;
   * the gateway falls back to the directory name, never to another store.
   */
  readonly display?: WorkspaceDisplay;
}

export interface WorkspaceDisplay {
  readonly name: string;
  readonly icon: string;
  readonly description?: string;
  readonly columns: {
    readonly hideEmpty: boolean;
    readonly autoCollapseEmpty: boolean;
  };
  readonly overrides?: { readonly name: boolean; readonly icon: boolean; readonly description: boolean; readonly hideEmpty: boolean; readonly autoCollapseEmpty: boolean };
  readonly diagnostics?: readonly string[];
}

export interface StoreIdentity {
  readonly projectId: string;
  readonly schemaVersion: number;
  /** `server` is the only supported `bd context` mode; anything else is rejected. */
  readonly doltMode: string;
  readonly ticketsDir: string;
  /**
   * Store prefix from `bd where`, or `dolt_database` from `bd context` when no
   * prefix is present.
   */
  readonly databaseName?: string;
}

export interface VerifiedWorkspace extends WorkspaceDescriptor {
  readonly identity: StoreIdentity;
  readonly verifiedAt: string;
}

export interface WorkspaceFailure {
  readonly workspaceId: string;
  readonly code: WorkspaceErrorCode;
  readonly message: string;
  readonly shape: WorkspaceRootShape;
}

export interface WorkspaceRegistryOptions {
  /** Configured CLI: absolute path or a bare executable name. */
  readonly executable: string;
  /** Server-side map of workspace ID to host root, or to a bare id under defaultRoot. */
  readonly workspaces: Readonly<Record<string, string>>;
  /**
   * Optional parent directory for workspaces configured by bare id. It is a
   * convenience for provisioning, never the owner of a store: the operator still
   * runs bd init (ob-tj6.18).
   */
  readonly defaultRoot?: string;
}

export interface VerifiedAll {
  readonly verified: readonly VerifiedWorkspace[];
  readonly failures: readonly WorkspaceFailure[];
}

const WORKSPACE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const EXECUTABLE = /^(?:[A-Za-z0-9._+-]+|[A-Za-z0-9._+-/]+)$/;
/**
 * The Dolt server is the only store layout Factory can verify. An embedded
 * store is rejected so its engine directory is never read or mutated.
 */
const SUPPORTED_DOLT_MODE = "server";

/** Stable, path-free identity used by in-memory and persisted caches. */
export function identityKey(
  identity: Pick<StoreIdentity, "projectId" | "schemaVersion" | "doltMode">,
): string {
  return [identity.projectId, identity.schemaVersion, identity.doltMode].join("|");
}

/** Two identities describe the same store when the project and mode match. */
export function sameStore(left: StoreIdentity, right: StoreIdentity): boolean {
  return identityKey(left) === identityKey(right);
}

export class WorkspaceRegistry {
  private readonly descriptors: ReadonlyMap<string, WorkspaceDescriptor>;
  private readonly discovered = new Map<string, WorkspaceDescriptor>();

  private constructor(
    readonly executable: string,
    descriptors: ReadonlyMap<string, WorkspaceDescriptor>,
  ) {
    this.descriptors = descriptors;
  }

  static create(options: WorkspaceRegistryOptions): WorkspaceRegistry {
    if (typeof options.executable !== "string" || !EXECUTABLE.test(options.executable.trim())) {
      throw new WorkspaceError("invalid_config", "A plain bd executable must be configured");
    }
    const executable = options.executable.trim();

    const defaultRoot = options.defaultRoot;
    if (defaultRoot !== undefined) {
      if (typeof defaultRoot !== "string" || !isAbsolute(defaultRoot)) {
        throw new WorkspaceError(
          "invalid_config",
          "store.defaultRoot must be an absolute path",
        );
      }
    }

    const descriptors = new Map<string, WorkspaceDescriptor>();
    const roots = new Map<string, string>();
    for (const [workspaceId, configuredRoot] of Object.entries(options.workspaces ?? {})) {
      if (!WORKSPACE_ID.test(workspaceId)) {
        throw new WorkspaceError(
          "invalid_config",
          `Workspace ID "${workspaceId}" must be lowercase alphanumeric with - or _`,
          workspaceId,
        );
      }
      if (typeof configuredRoot !== "string" || !configuredRoot.trim()) {
        throw new WorkspaceError(
          "invalid_config",
          `Workspace "${workspaceId}" needs an absolute root or a bare id`,
          workspaceId,
        );
      }
      const relativeRoot = configuredRoot.trim();
      if (!isAbsolute(relativeRoot) && relativeRoot !== workspaceId) {
        throw new WorkspaceError(
          "invalid_config",
          `Workspace "${workspaceId}" must be an absolute root or its own bare id`,
          workspaceId,
        );
      }
      // A bare id expands under the configured default root; an absolute path is
      // used exactly as written, so existing deployments keep working.
      const configuredPath = isAbsolute(relativeRoot)
        ? relativeRoot
        : defaultRoot
          ? resolvePath(defaultRoot, relativeRoot)
          : undefined;
      if (!configuredPath) {
        throw new WorkspaceError(
          "invalid_config",
          `Workspace "${workspaceId}" is not an absolute root and store.defaultRoot is not configured`,
          workspaceId,
        );
      }

      let canonical: string;
      try {
        const stats = statSync(configuredPath);
        if (!stats.isDirectory()) {
          throw new WorkspaceError(
            "not_a_directory",
            `Workspace "${workspaceId}" root is not a directory`,
            workspaceId,
          );
        }
        canonical = realpathSync(configuredPath);
      } catch (error) {
        if (error instanceof WorkspaceError) throw error;
        // A store can be temporarily unavailable because its mount or fixture
        // is absent. Keep the configured authority boundary registered so a
        // healthy store still loads, and let verification publish the bounded
        // per-store failure. If the root returns, the same descriptor recovers
        // without a plugin or configuration reset.
        canonical = resolvePath(configuredPath);
      }

      const existing = roots.get(canonical);
      if (existing) {
        throw new WorkspaceError(
          "duplicate_root",
          `Workspaces "${existing}" and "${workspaceId}" resolve to the same root`,
          workspaceId,
        );
      }
      for (const [otherRoot, otherWorkspaceId] of roots) {
        if (!isInside(otherRoot, canonical) && !isInside(canonical, otherRoot)) continue;
        throw new WorkspaceError(
          "overlapping_root",
          `Workspaces "${otherWorkspaceId}" and "${workspaceId}" have overlapping roots`,
          workspaceId,
        );
      }
      roots.set(canonical, workspaceId);
      descriptors.set(workspaceId, {
        workspaceId,
        root: canonical,
        shape: resolveRootShape(canonical),
      });
    }

    return new WorkspaceRegistry(executable, descriptors);
  }

  get size(): number {
    return this.descriptors.size + this.discovered.size;
  }

  ids(): string[] {
    return [...new Set([...this.descriptors.keys(), ...this.discovered.keys()])].sort();
  }

  configuredIds(): string[] {
    return [...this.descriptors.keys()].sort();
  }

  /** Canonical roots for explicitly configured workspaces. */
  configuredRoots(): ReadonlyMap<string, string> {
    return new Map([...this.descriptors].map(([id, descriptor]) => [id, descriptor.root]));
  }

  /** Canonical roots shared with the CLI runner, including discovered stores. */
  roots(): ReadonlyMap<string, string> {
    return new Map(this.ids().map((id) => [id, this.resolve(id).root]));
  }

  replaceDiscovered(descriptors: ReadonlyMap<string, WorkspaceDescriptor>): void {
    const configured = new Set(this.descriptors.keys());
    for (const id of descriptors.keys()) {
      if (configured.has(id)) {
        throw new WorkspaceError(
          "duplicate_root",
          `Discovered workspace "${id}" conflicts with a configured workspace`,
          id,
        );
      }
    }
    this.discovered.clear();
    for (const [id, descriptor] of descriptors) this.discovered.set(id, descriptor);
  }

  /** Resolves a configured workspace ID; never accepts a caller path. */
  resolve(workspaceId: string): WorkspaceDescriptor {
    const descriptor = this.descriptors.get(workspaceId) ?? this.discovered.get(workspaceId);
    if (!descriptor) {
      throw new WorkspaceError(
        "unknown_workspace",
        `Workspace "${workspaceId}" is not configured`,
        workspaceId,
      );
    }
    return descriptor;
  }

  /**
   * Verifies the effective store behind one workspace. Failures are thrown as
   * `WorkspaceError` so a caller cannot accidentally treat an unverified store
   * as readable.
   */
  async verify(workspaceId: string, reader: FactoryStoreReader): Promise<VerifiedWorkspace> {
    const descriptor = this.resolve(workspaceId);

    try {
      return await this.verifyDescriptor(descriptor, reader);
    } catch (error) {
      if (error instanceof WorkspaceError) throw error.withShape(descriptor.shape);
      throw error;
    }
  }

  /** Verifies an unregistered candidate before discovery atomically publishes it. */
  async verifyDescriptor(
    descriptor: WorkspaceDescriptor,
    reader: FactoryStoreReader,
  ): Promise<VerifiedWorkspace> {
    const workspaceId = descriptor.workspaceId;
    const expectedBeadsDir = join(descriptor.root, ".beads");
    let expectedCanonical: string;
    try {
      if (!statSync(expectedBeadsDir).isDirectory()) throw new Error("not a directory");
      expectedCanonical = realpathSync(expectedBeadsDir);
    } catch {
      throw new WorkspaceError(
        "invalid_store_payload",
        `Workspace "${workspaceId}" has no readable <root>/.beads directory`,
        workspaceId,
        descriptor.shape,
      );
    }

    const where = await this.readObject("where", descriptor, reader);
    const context = await this.readObject("context", descriptor, reader);

    const bdVersion = requireString(context, "bd_version", workspaceId);
    if (!isBdVersionSupported(bdVersion)) {
      throw new WorkspaceError(
        "version_mismatch",
        `bd ${bdVersion} is older than the minimum ${FACTORY_MINIMUM_BD_VERSION} or malformed`,
        workspaceId,
      );
    }
    if (context.is_redirected === true) {
      throw new WorkspaceError(
        "store_redirected",
        "The Factory store is redirected by configuration; refusing to read it",
        workspaceId,
      );
    }
    if (context.is_worktree === true) {
      throw new WorkspaceError(
        "store_worktree",
        "Worktree stores are not supported in v1",
        workspaceId,
      );
    }
    if (context.is_redirected !== false || context.is_worktree !== false) {
      throw new WorkspaceError(
        "invalid_store_payload",
        "Workspace context does not prove that the store is local and not a worktree",
        workspaceId,
      );
    }
    const doltMode = requireString(context, "dolt_mode", workspaceId);
    if (doltMode !== SUPPORTED_DOLT_MODE) {
      // The code stays `store_not_embedded` for compatibility with existing
      // diagnostics; it now means "not the supported Factory store mode".
      throw new WorkspaceError(
        "store_not_embedded",
        `dolt_mode "${doltMode}" is not a supported Factory store mode (server only)`,
        workspaceId,
      );
    }
    const schemaVersion = requireNumber(context, "schema_version", workspaceId);
    if (schemaVersion !== 1) {
      throw new WorkspaceError(
        "unsupported_identity",
        `Unsupported store schema_version ${schemaVersion}`,
        workspaceId,
      );
    }
    const projectId = requireString(context, "project_id", workspaceId);
    if (!/^[0-9a-fA-F][0-9a-fA-F-]{7,}$/.test(projectId)) {
      throw new WorkspaceError("unsupported_identity", "Store project_id is malformed", workspaceId);
    }

    const ticketsDir = canonicalFactoryDir(context.beads_dir, descriptor, workspaceId);
    const wherePath = canonicalFactoryDir(where.path, descriptor, workspaceId);
    if (ticketsDir !== expectedCanonical || wherePath !== expectedCanonical) {
      throw new WorkspaceError(
        "unsupported_identity",
        "The CLI resolved a different .beads directory than the configured <root>/.beads store",
        workspaceId,
      );
    }
    if (ticketsDir !== wherePath) {
      throw new WorkspaceError(
        "unsupported_identity",
        "where and context report different store directories",
        workspaceId,
      );
    }
    const reportedDatabasePath =
      typeof where.database_path === "string" ? where.database_path : undefined;
    if (reportedDatabasePath && !isInside(ticketsDir, reportedDatabasePath)) {
      throw new WorkspaceError(
        "invalid_store_payload",
        "database_path is outside the reported Factory directory",
        workspaceId,
      );
    }
    if (reportedDatabasePath && isInside(join(ticketsDir, "embeddeddolt"), reportedDatabasePath)) {
      // A server store keeps its data behind the Dolt server; an embedded
      // engine directory means the context and where payloads disagree.
      throw new WorkspaceError(
        "invalid_store_payload",
        "A server-mode store reports an embedded database_path",
        workspaceId,
      );
    }
    // The database name comes from the store prefix, or from `dolt_database`
    // when `bd where` reports no prefix.
    const databaseName =
      optionalSegment(where.prefix, workspaceId, "where prefix") ??
      optionalSegment(context.dolt_database, workspaceId, "context dolt_database");

    return {
      ...descriptor,
      identity: {
        projectId,
        schemaVersion,
        doltMode,
        ticketsDir,
        ...(databaseName ? { databaseName } : {}),
      },
      verifiedAt: new Date().toISOString(),
    };
  }

  /**
   * Verifies every configured workspace, returning failures instead of
   * stopping at the first one. Two workspaces may not verify to the same
   * project: duplicated authority is rejected so caches cannot alias.
   */
  async verifyAll(reader: FactoryStoreReader): Promise<VerifiedAll> {
    const verified: VerifiedWorkspace[] = [];
    const failures: WorkspaceFailure[] = [];
    const projects = new Map<string, string>();

    for (const workspaceId of this.ids()) {
      try {
        const result = await this.verify(workspaceId, reader);
        const existing = projects.get(result.identity.projectId);
        if (existing && existing !== workspaceId) {
          throw new WorkspaceError(
            "duplicate_project",
            `Workspace "${workspaceId}" shares a store with "${existing}"`,
            workspaceId,
          );
        }
        projects.set(result.identity.projectId, workspaceId);
        verified.push(result);
      } catch (error) {
        const failure =
          error instanceof WorkspaceError
            ? error
            : new WorkspaceError("invalid_store_payload", "Store verification failed", workspaceId);
        failures.push({
          workspaceId,
          code: failure.code,
          message: failure.message,
          shape: this.resolve(workspaceId).shape,
        });
      }
    }
    return { verified, failures };
  }

  private async readObject(
    command: "where" | "context",
    descriptor: WorkspaceDescriptor,
    reader: FactoryStoreReader,
  ): Promise<Record<string, unknown>> {
    const workspaceId = descriptor.workspaceId;
    const result = await reader.read<unknown>(workspaceId, { command });
    if (!result.ok) {
      if (result.error.code === "missing_executable") {
        throw new WorkspaceError(
          "missing_executable",
          "The configured bd executable was not found; check the executable setting",
          workspaceId,
        );
      }
      throw new WorkspaceError(
        result.error.code,
        `bd ${command} failed (${result.error.code}); check that ${descriptor.root} is an initialized Factory workspace`,
        workspaceId,
      );
    }
    if (typeof result.value !== "object" || result.value === null || Array.isArray(result.value)) {
      throw new WorkspaceError(
        "invalid_store_payload",
        `bd ${command} did not return an object`,
        workspaceId,
      );
    }
    return result.value as Record<string, unknown>;
  }
}

export function resolveRootShape(root: string): WorkspaceRootShape {
  try {
    // A .git directory (checkout) or pointer file (worktree) identifies the
    // repository shape. Worktrees remain rejected during store verification.
    statSync(join(root, ".git"));
    return "checkout";
  } catch {
    return "store-root";
  }
}

function canonicalFactoryDir(
  value: unknown,
  descriptor: WorkspaceDescriptor,
  workspaceId: string,
): string {
  if (typeof value !== "string" || !isAbsolute(value)) {
    throw new WorkspaceError("invalid_store_payload", "beads_dir is not an absolute path", workspaceId);
  }
  let canonical: string;
  try {
    canonical = realpathSync(value);
  } catch {
    throw new WorkspaceError("invalid_store_payload", "beads_dir does not exist", workspaceId);
  }
  if (!isInside(descriptor.root, canonical)) {
    throw new WorkspaceError(
      "beads_dir_outside_root",
      `beads_dir is outside the configured workspace root`,
      workspaceId,
    );
  }
  if (canonical.split(sep).pop() !== ".beads") {
    throw new WorkspaceError(
      "unsupported_identity",
      `beads_dir is not a .beads store directory`,
      workspaceId,
    );
  }
  return canonical;
}

function isInside(parent: string, candidate: string): boolean {
  const rel = relative(realpathSyncSafe(parent), candidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function realpathSyncSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolvePath(path);
  }
}

/** One safe database-name segment; a present but unusable name is a bad payload. */
function optionalSegment(
  value: unknown,
  workspaceId: string,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new WorkspaceError(
      "invalid_store_payload",
      `bd ${field} is not a usable database name`,
      workspaceId,
    );
  }
  return value;
}

function requireString(
  record: Record<string, unknown>,
  key: string,
  workspaceId: string,
): string {
  const value = record[key];
  if (typeof value !== "string" || !value) {
    throw new WorkspaceError(
      "invalid_store_payload",
      `bd context is missing ${key}`,
      workspaceId,
    );
  }
  return value;
}

function requireNumber(
  record: Record<string, unknown>,
  key: string,
  workspaceId: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new WorkspaceError(
      "invalid_store_payload",
      `bd context is missing ${key}`,
      workspaceId,
    );
  }
  return value;
}
