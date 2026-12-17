/**
 * Stable loopback endpoint allocation per workspace.
 *
 * A workspace without an explicit `store.http.baseUrls` entry gets one port
 * from the bounded range `[portBase, portBase + portWindow)`. The assignment
 * is persisted in the plugin runtime keyed store (never in `.beads`), keyed by
 * workspace id AND verified project identity, so a store that changes identity
 * invalidates its old assignment.
 *
 * Safety rules:
 * - A listening port is adopted only when `/v0/beads/context` proves the same
 *   project id, schema version and `.beads` directory. Anything else is
 *   skipped (first allocation) or reported as a conflict (persisted).
 * - Nothing here stops, kills or rewrites a process; a collision is a result.
 * - Ports are scanned in ascending order and skip every port assigned to any
 *   other workspace, so the outcome never depends on workspace list order.
 * - A `reserved` record written before the supervisor starts a server is
 *   reused after an interruption; `confirm` upgrades it once identity is
 *   verified.
 */

import { resolve } from "node:path";

import { probeTcpPort } from "./dolt-server.ts";

export const ENDPOINT_NAMESPACE = "factory-endpoints";
export const DEFAULT_PORT_BASE = 7331;
export const DEFAULT_PORT_WINDOW = 100;
export const MAX_PORT_WINDOW = 1000;
const LOOPBACK_HOST = "127.0.0.1";

export interface EndpointKeyedStore {
  lookup(key: string): Promise<unknown>;
  register(key: string, value: unknown): Promise<void>;
  delete?: (key: string) => Promise<void>;
  entries?: () => Promise<readonly { readonly key: string; readonly value: unknown }[]>;
}

/** Verified identity of the store behind a workspace. */
export interface EndpointIdentity {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly beadsDir: string;
  readonly schemaVersion?: number;
}

export interface EndpointAssignment {
  readonly workspaceId: string;
  readonly projectId: string;
  readonly beadsDir: string;
  readonly port: number;
  /** `reserved`: written before a start; `verified`: identity proven live. */
  readonly state: "reserved" | "verified";
  readonly updatedAt: string;
}

export type EndpointAllocation =
  | { readonly kind: "explicit"; readonly baseUrl: string }
  | { readonly kind: "allocated"; readonly baseUrl: string; readonly port: number; readonly adopted: boolean }
  | { readonly kind: "persisted-reused"; readonly baseUrl: string; readonly port: number }
  | { readonly kind: "conflict"; readonly port: number; readonly reason: string }
  | { readonly kind: "exhausted"; readonly portBase: number; readonly portWindow: number };

export type ContextCheck = "match" | "mismatch" | "free";

export interface EndpointAllocatorOptions {
  readonly store: EndpointKeyedStore;
  readonly portBase?: number;
  readonly portWindow?: number;
  readonly now?: () => Date;
  /** Injected for tests; the default dials the loopback port. */
  readonly probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly fetchImpl?: typeof fetch;
}

export class EndpointAllocator {
  private readonly portBase: number;
  private readonly portWindow: number;
  private readonly probe: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  /** Serializes allocations in this process so two workspaces never race one port. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: EndpointAllocatorOptions) {
    this.portBase = options.portBase ?? DEFAULT_PORT_BASE;
    this.portWindow = Math.min(options.portWindow ?? DEFAULT_PORT_WINDOW, MAX_PORT_WINDOW);
    if (!Number.isInteger(this.portBase) || this.portBase < 1 || this.portBase > 65_535) {
      throw new RangeError("portBase must be an integer from 1 to 65535");
    }
    if (!Number.isInteger(this.portWindow) || this.portWindow < 1) {
      throw new RangeError(`portWindow must be an integer from 1 to ${MAX_PORT_WINDOW}`);
    }
    if (this.portBase + this.portWindow - 1 > 65_535) {
      throw new RangeError("portBase + portWindow exceeds the port range");
    }
    this.probe = options.probe ?? probeTcpPort;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? (() => new Date());
  }

  /** `explicitBaseUrl` wins unchanged: it is never validated or rewritten here. */
  allocate(identity: EndpointIdentity, explicitBaseUrl?: string): Promise<EndpointAllocation> {
    if (explicitBaseUrl) return Promise.resolve({ kind: "explicit", baseUrl: explicitBaseUrl });
    const run = this.queue.then(() => this.allocateOnce(identity));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Marks a reserved assignment verified once the supervisor proved identity. */
  async confirm(identity: EndpointIdentity): Promise<void> {
    const record = await this.read(identity);
    if (!record || record.state === "verified") return;
    await this.options.store.register(assignmentKey(identity), {
      ...record,
      state: "verified",
      updatedAt: this.now().toISOString(),
    } satisfies EndpointAssignment);
  }

  private async allocateOnce(identity: EndpointIdentity): Promise<EndpointAllocation> {
    await this.dropStaleAssignments(identity);
    const persisted = await this.read(identity);
    if (persisted && this.inWindow(persisted.port)) {
      const check = await this.check(persisted.port, identity);
      if (check === "mismatch") {
        return {
          kind: "conflict",
          port: persisted.port,
          reason:
            `port ${persisted.port} is assigned to workspace ${identity.workspaceId} but answers ` +
            "with a different Beads store identity; it was left untouched",
        };
      }
      return {
        kind: "persisted-reused",
        baseUrl: baseUrlFor(persisted.port),
        port: persisted.port,
      };
    }

    const taken = await this.portsAssignedToOthers(identity);
    for (let port = this.portBase; port < this.portBase + this.portWindow; port += 1) {
      if (taken.has(port)) continue;
      const check = await this.check(port, identity);
      if (check === "mismatch") continue;
      await this.options.store.register(assignmentKey(identity), {
        workspaceId: identity.workspaceId,
        projectId: identity.projectId,
        beadsDir: resolve(identity.beadsDir),
        port,
        state: check === "match" ? "verified" : "reserved",
        updatedAt: this.now().toISOString(),
      } satisfies EndpointAssignment);
      return { kind: "allocated", baseUrl: baseUrlFor(port), port, adopted: check === "match" };
    }
    return { kind: "exhausted", portBase: this.portBase, portWindow: this.portWindow };
  }

  private inWindow(port: number): boolean {
    return port >= this.portBase && port < this.portBase + this.portWindow;
  }

  private async check(port: number, identity: EndpointIdentity): Promise<ContextCheck> {
    if (!(await this.probe(LOOPBACK_HOST, port, 500))) return "free";
    const context = await this.readContext(port);
    if (!context) return "mismatch";
    const sameDir =
      typeof context.beads_dir === "string" &&
      resolve(context.beads_dir) === resolve(identity.beadsDir);
    const sameProject = context.project_id === identity.projectId;
    const sameSchema =
      identity.schemaVersion === undefined || context.schema_version === identity.schemaVersion;
    return sameDir && sameProject && sameSchema ? "match" : "mismatch";
  }

  private async readContext(port: number): Promise<Record<string, unknown> | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    try {
      const response = await this.fetchImpl(`${baseUrlFor(port)}/v0/beads/context`, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as unknown;
      return typeof body === "object" && body !== null && !Array.isArray(body)
        ? (body as Record<string, unknown>)
        : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async read(identity: EndpointIdentity): Promise<EndpointAssignment | undefined> {
    return parseAssignment(await this.options.store.lookup(assignmentKey(identity)));
  }

  /** Deletes records for this workspace whose project identity no longer matches. */
  private async dropStaleAssignments(identity: EndpointIdentity): Promise<void> {
    const { entries, delete: remove } = this.options.store;
    if (!entries || !remove) return;
    const current = assignmentKey(identity);
    for (const entry of await entries.call(this.options.store)) {
      const record = parseAssignment(entry.value);
      if (record?.workspaceId === identity.workspaceId && entry.key !== current) {
        await remove.call(this.options.store, entry.key);
      }
    }
  }

  private async portsAssignedToOthers(identity: EndpointIdentity): Promise<Set<number>> {
    const ports = new Set<number>();
    const { entries } = this.options.store;
    if (!entries) return ports;
    for (const entry of await entries.call(this.options.store)) {
      const record = parseAssignment(entry.value);
      if (record && record.workspaceId !== identity.workspaceId) ports.add(record.port);
    }
    return ports;
  }
}

export function assignmentKey(identity: Pick<EndpointIdentity, "workspaceId" | "projectId">): string {
  return `endpoint:${encodeURIComponent(identity.workspaceId)}:${encodeURIComponent(identity.projectId)}`;
}

function baseUrlFor(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}`;
}

function parseAssignment(value: unknown): EndpointAssignment | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.workspaceId !== "string" ||
    typeof v.projectId !== "string" ||
    typeof v.beadsDir !== "string" ||
    typeof v.port !== "number" ||
    !Number.isInteger(v.port) ||
    (v.state !== "reserved" && v.state !== "verified") ||
    typeof v.updatedAt !== "string"
  ) {
    return undefined;
  }
  return v as unknown as EndpointAssignment;
}
