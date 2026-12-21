/**
 * Transport seam between the Factory repository and one concrete store backend.
 *
 * Today the only adapter is the `bd` CLI, so the repository keeps its per-store
 * FIFO, budgets, timeouts, decoding and error taxonomy unchanged. The interface
 * exists so a `bd serve`/HTTP adapter can replace the CLI without teaching the
 * gateway, the snapshot service or the browser about it (ob-3i5.203).
 *
 * The request vocabulary is the existing one: `FactoryReadRequest` and
 * `FactoryWriteRequest` already enumerate every operation, and results keep the
 * `FactoryReadResult`/`FactoryWriteResult` shapes with the `FactoryReadError`
 * taxonomy. Nothing here retries a command.
 */

import {
  BD_READ_BUDGETS,
  FACTORY_MINIMUM_BD_VERSION,
  FACTORY_PINNED_VERSION,
  FactoryReadError,
  FactoryReadRunner,
  buildChildEnvironment,
  type FactoryReadBudgets,
  type FactoryReadRequest,
  type FactoryReadResult,
  type FactoryWriteResult,
} from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";
import type { FactoryStoreReader } from "./workspaces.ts";

// Runner-facing primitives are re-exported here so a transport adapter added
// beside the CLI one (http-store.ts) never imports ./runner itself: the
// boundary test keeps the runner class and its process adapter in one place.
export {
  BD_READ_BUDGETS,
  buildChildEnvironment,
  FactoryReadError,
  FACTORY_MINIMUM_BD_VERSION,
  FACTORY_PINNED_VERSION,
};
export type {
  FactoryReadBudgets,
  FactoryReadRequest,
  FactoryReadResult,
  FactoryWriteResult,
} from "./runner.ts";
export type { FactoryWriteRequest } from "./write-commands.ts";

/** How the plugin reaches a store. */
export type FactoryStoreTransportKind = "cli" | "http";

/**
 * Transport used for mutations. The CLI stays the default because only it runs
 * `bd` hooks and the per-command auto-commit; HTTP is an explicit opt-in that
 * still completes operations v0 does not serve through the pinned CLI
 * (ob-3i5.203.7).
 */
export type FactoryStoreWriteTransportKind = FactoryStoreTransportKind;

/**
 * What a transport can do, stated by the adapter rather than inferred by
 * callers. Capabilities gate behaviour; they never replace a real check.
 */
export interface FactoryStoreCapabilities {
  /** Typed reads are available. */
  readonly reads: boolean;
  /** Allowlisted writes are available. */
  readonly writes: boolean;
  /** A durable change stream replaces polling. */
  readonly changeStream: boolean;
  /**
   * Reads and writes may overlap safely. Embedded Dolt serializes per store,
   * so the CLI adapter reports `false`.
   */
  readonly concurrentAccess: boolean;
  /**
   * Set by a transport that must ask the server what it implements. Absent
   * means the adapter knows statically; `false` means the handshake has not
   * happened yet, so no operation may be advertised.
   */
  readonly probed?: boolean;
}

export interface FactoryStoreTransport {
  readonly kind: FactoryStoreTransportKind;
  /** Set only when writes use a different transport than reads. */
  readonly writeKind?: FactoryStoreTransportKind;
  readonly capabilities: FactoryStoreCapabilities;
}

/** One stable line for the startup log and the diagnostics payload. */
export function describeStoreTransport(transport: FactoryStoreTransport): string {
  const { capabilities } = transport;
  const enabled = [
    capabilities.reads ? "reads" : undefined,
    capabilities.writes ? "writes" : undefined,
    capabilities.changeStream ? "change stream" : undefined,
    capabilities.concurrentAccess ? "concurrent access" : undefined,
  ].filter((entry): entry is string => entry !== undefined);
  const suffix = capabilities.probed === false ? ", unprobed" : "";
  const label =
    transport.writeKind && transport.writeKind !== transport.kind
      ? `${transport.kind} reads/${transport.writeKind} writes`
      : transport.kind;
  return `${label} (${enabled.join(", ") || "no capabilities"}${suffix})`;
}

/** The CLI adapter's transport: one `bd` process per call, serialized per store. */
export const CLI_STORE_TRANSPORT: FactoryStoreTransport = {
  kind: "cli",
  capabilities: {
    reads: true,
    writes: true,
    changeStream: false,
    concurrentAccess: false,
  },
};

/** Identity returned by the lightweight probe; never a full snapshot query. */
export interface FactoryStoreContext {
  /** `bd` version reported by the store. */
  readonly version: string;
  readonly projectId?: string;
  readonly schemaVersion?: number;
  readonly doltMode?: string;
}

/** Live per-store queue counters, when the transport serializes work. */
export interface FactoryStoreQueueStats {
  readonly active: number;
  readonly queued: number;
}

/**
 * The single dependency the repository, the workspace registry, discovery and
 * the snapshot service read through. `FactoryStoreReader` stays the minimal
 * read surface; this interface adds writes, identity and transport metadata.
 */
export interface FactoryStoreClient extends FactoryStoreReader {
  /** Active transport and its capabilities, for the startup log and diagnostics. */
  readonly transport: FactoryStoreTransport;
  write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult>;
  /**
   * Lightweight context/version call used to identify a store without paying
   * for a snapshot read. It runs one small command, not a list query.
   */
  probe(workspaceId: string): Promise<FactoryReadResult<FactoryStoreContext>>;
  /** Adopts a changed root map after an explicit discovery refresh. */
  replaceWorkspaces?(workspaces: ReadonlyMap<string, string>): void;
  /** Queue counters when the transport has a queue; absent means not applicable. */
  stats?(): FactoryStoreQueueStats;
  /** Releases transport-owned resources. Idempotent. */
  close?(): Promise<void>;
}

export interface CliStoreClientOptions {
  /** Configured executable: absolute path or a name resolved through PATH. */
  readonly executable: string;
  /** Server-side map of workspace ID to canonical root. */
  readonly workspaces: ReadonlyMap<string, string>;
  readonly budgets?: Partial<FactoryReadBudgets>;
  /** Injectable for tests; defaults to `process.env`. */
  readonly environment?: NodeJS.ProcessEnv;
  /** Overrides for a future server-mode CLI; the defaults stay CLI-shaped. */
  readonly capabilities?: Partial<FactoryStoreCapabilities>;
}

/**
 * The CLI transport: a thin wrapper over `FactoryReadRunner` with no behaviour
 * change. Queueing, budgets, timeouts, decoding and logging all stay in the
 * runner; this class only names the transport and adapts the probe.
 */
export class CliStoreClient implements FactoryStoreClient {
  readonly transport: FactoryStoreTransport;
  private readonly runner: FactoryReadRunner;

  constructor(runner: FactoryReadRunner, capabilities: Partial<FactoryStoreCapabilities> = {}) {
    this.runner = runner;
    this.transport = {
      kind: "cli",
      capabilities: { ...CLI_STORE_TRANSPORT.capabilities, ...capabilities },
    };
  }

  read<T = unknown>(
    workspaceId: string,
    request: FactoryReadRequest,
  ): Promise<FactoryReadResult<T>> {
    return this.runner.read<T>(workspaceId, request);
  }

  write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult> {
    return this.runner.write(workspaceId, request);
  }

  async probe(workspaceId: string): Promise<FactoryReadResult<FactoryStoreContext>> {
    const result = await this.runner.read<unknown>(workspaceId, { command: "context" });
    if (!result.ok) {
      return {
        ok: false,
        error: result.error,
        durationMs: result.durationMs,
      };
    }
    const context = decodeStoreContext(result.value);
    if (!context) {
      return {
        ok: false,
        error: new FactoryReadError(
          "invalid_output",
          "bd context did not report a bd_version",
        ),
        durationMs: result.durationMs,
      };
    }
    return { ok: true, value: context, durationMs: result.durationMs };
  }

  replaceWorkspaces(workspaces: ReadonlyMap<string, string>): void {
    this.runner.replaceWorkspaces(workspaces);
  }

  stats(): FactoryStoreQueueStats {
    return { active: this.runner.activeReads, queued: this.runner.queuedReads };
  }

  close(): Promise<void> {
    return this.runner.shutdown();
  }
}

/** Builds the CLI transport from plugin configuration. */
export function createCliStoreClient(options: CliStoreClientOptions): CliStoreClient {
  const runner = new FactoryReadRunner({
    executable: options.executable,
    workspaces: options.workspaces,
    ...(options.budgets ? { budgets: options.budgets } : {}),
    ...(options.environment ? { environment: options.environment } : {}),
  });
  return new CliStoreClient(runner, options.capabilities);
}

/**
 * Replaces read or write on an existing client while preserving its transport,
 * probe and lifecycle. Used to inject a stub store from the host or a test.
 */
export function overrideStoreClient(
  base: FactoryStoreClient,
  overrides: {
    readonly read?: FactoryStoreClient["read"];
    readonly write?: FactoryStoreClient["write"];
  },
): FactoryStoreClient {
  const read = overrides.read;
  const write = overrides.write;
  return {
    get transport() {
      return base.transport;
    },
    read: <T = unknown>(workspaceId: string, request: FactoryReadRequest) =>
      read ? read<T>(workspaceId, request) : base.read<T>(workspaceId, request),
    write: (workspaceId, request) =>
      write ? write(workspaceId, request) : base.write(workspaceId, request),
    probe: (workspaceId) => base.probe(workspaceId),
    ...(base.replaceWorkspaces ? { replaceWorkspaces: (roots) => base.replaceWorkspaces!(roots) } : {}),
    ...(base.stats ? { stats: () => base.stats!() } : {}),
    ...(base.close ? { close: () => base.close!() } : {}),
  };
}

/**
 * One client whose reads and writes may use different transports.
 *
 * Writes keep the CLI as their default (`store.writeTransport: "cli"`), so
 * hooks and the per-command auto-commit run as before. The explicit
 * `"http"` opt-in prefers HTTP for a mutation the server advertises and
 * completes the rest through the CLI write client handed in here, which keeps
 * delivery evidence and metadata writes working unchanged (ob-3i5.203.7).
 */
export function splitStoreClient(
  readClient: FactoryStoreClient,
  writeClient: FactoryStoreClient,
): FactoryStoreClient {
  const transport = (): FactoryStoreTransport => {
    const readTransport = readClient.transport;
    const writeTransport = writeClient.transport;
    const sameKind = readTransport.kind === writeTransport.kind;
    return {
      kind: readTransport.kind,
      ...(sameKind ? {} : { writeKind: writeTransport.kind }),
      capabilities: {
        reads: readTransport.capabilities.reads,
        writes: writeTransport.capabilities.writes,
        changeStream: readTransport.capabilities.changeStream,
        concurrentAccess:
          readTransport.capabilities.concurrentAccess &&
          writeTransport.capabilities.concurrentAccess,
        ...(readTransport.capabilities.probed === false ||
        writeTransport.capabilities.probed === false
          ? { probed: false }
          : {}),
      },
    };
  };
  return {
    get transport() {
      return transport();
    },
    read: <T = unknown>(workspaceId: string, request: FactoryReadRequest) =>
      readClient.read<T>(workspaceId, request),
    write: (workspaceId, request) => writeClient.write(workspaceId, request),
    probe: (workspaceId) => readClient.probe(workspaceId),
    replaceWorkspaces: (roots) => {
      readClient.replaceWorkspaces?.(roots);
      writeClient.replaceWorkspaces?.(roots);
    },
    ...(readClient.stats
      ? { stats: () => readClient.stats!() }
      : {}),
    close: async () => {
      await Promise.allSettled([
        readClient.close?.(),
        writeClient.close?.(),
      ]);
    },
  };
}

/**
 * Refuses every mutation without reaching the transport.
 *
 * The RPC gate already registers no write method when `writes.enabled` is
 * false; this guard is the second, transport-independent layer: a service, a
 * replay or a future caller cannot mutate a store through a read-only plugin
 * even when the underlying server advertises writes (ob-3i5.203.7).
 */
export function createReadOnlyStoreClient(
  client: FactoryStoreClient,
  reason = "Writes are disabled by configuration",
): FactoryStoreClient {
  return {
    // A read-only client has no write transport, so it reports none rather
    // than naming a backend that will never be used.
    get transport() {
      return {
        kind: client.transport.kind,
        capabilities: { ...client.transport.capabilities, writes: false },
      };
    },
    read: <T = unknown>(workspaceId: string, request: FactoryReadRequest) =>
      client.read<T>(workspaceId, request),
    write: async () => ({
      ok: false as const,
      error: new FactoryReadError("invalid_request", reason),
      durationMs: 0,
    }),
    probe: (workspaceId) => client.probe(workspaceId),
    ...(client.replaceWorkspaces
      ? { replaceWorkspaces: (roots) => client.replaceWorkspaces!(roots) }
      : {}),
    ...(client.stats ? { stats: () => client.stats!() } : {}),
    ...(client.close ? { close: () => client.close!() } : {}),
  };
}

/** Reads the fields the probe needs from a `bd context --json` object. */
function decodeStoreContext(value: unknown): FactoryStoreContext | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const version = record.bd_version;
  if (typeof version !== "string" || !version) return undefined;
  const projectId = record.project_id;
  const schemaVersion = record.schema_version;
  const doltMode = record.dolt_mode;
  return {
    version,
    ...(typeof projectId === "string" && projectId ? { projectId } : {}),
    ...(typeof schemaVersion === "number" ? { schemaVersion } : {}),
    ...(typeof doltMode === "string" && doltMode ? { doltMode } : {}),
  };
}
