/**
 * HTTP transport for one `bd serve` instance (ob-3i5.203.4).
 *
 * The wire contract is the v0 OpenAPI document shipped with the minimum `bd`
 * (1.3.4: `internal/httpapi/spec/openapi.v0.yaml`). Two rules keep this adapter
 * honest:
 *
 * - Capabilities come from `GET /v0/beads/context`, never from a version
 *   string. An operation is attempted because the server advertises its token.
 * - Reads return the SAME raw payload shape the CLI adapter returns, so
 *   `decode.ts` and every existing consumer stay unchanged.
 *
 * Reads that v0 does not serve (version, where, statuses, blocked) and writes
 * whose v0 shape is not implemented here are delegated to a fallback client
 * when one exists. Without a fallback they fail loudly with
 * `invalid_request`; a transport never silently changes shape.
 *
 * No request is retried: a write is an atomic mutation and an ambiguous answer
 * must surface, not be replayed.
 */

import {
  assertCommentActor,
  type FactoryWriteRequest,
} from "./write-commands.ts";
import {
  BD_READ_BUDGETS,
  CLI_STORE_TRANSPORT,
  describeStoreTransport,
  FactoryReadError,
  type FactoryReadBudgets,
  type FactoryReadRequest,
  type FactoryReadResult,
  type FactoryWriteResult,
  type FactoryStoreCapabilities,
  type FactoryStoreClient,
  type FactoryStoreContext,
  type FactoryStoreTransport,
} from "./store-client.ts";
import {
  CAPABILITY,
  asReadError,
  capabilityForRead,
  capabilityForWrite,
  configMap,
  confirmContextIdentity,
  createBody,
  errorFromResponse,
  httpPatch,
  isRecord,
  readCapped,
  requireIssueId,
} from "./http-store-protocol.ts";

export interface HttpStoreClientOptions {
  /** Workspace id to loopback base URL, e.g. `http://127.0.0.1:7331`. */
  readonly baseUrls: ReadonlyMap<string, string>;
  /** Caller-asserted actor for writes; never empty. */
  readonly actor?: string;
  readonly budgets?: Partial<FactoryReadBudgets>;
  /** Injectable for tests. Defaults to the process `fetch`. */
  readonly fetch?: typeof fetch;
  /** Local identity proof, independent of whether board reads may fall back. */
  readonly identityReader?: Pick<FactoryStoreClient, "read">;
  /**
   * How long the local identity proof may be reused. v0 cannot answer the
   * redirect/worktree question, so every verification needs the CLI; caching it
   * keeps a board refresh from spawning two `bd` processes each time.
   */
  readonly identityProofTtlMs?: number;
  /** Used for operations v0 does not serve. Absent means fail loudly. */
  readonly fallback?: FactoryStoreClient;
  /** Resolved transport is reported here once, after the first probe. */
  readonly log?: (message: string) => void;
  /**
   * HTTP concurrency, bounded separately from the CLI runner's process slots
   * (ob-3i5.226.6). One HTTP request is one server-side query, so it is much
   * cheaper than a `bd` process; the queue stays bounded so a stalled endpoint
   * surfaces as `queue_full`/`queue_timeout` instead of unbounded growth.
   */
  readonly concurrency?: {
    readonly maxConcurrent?: number;
    readonly maxQueue?: number;
    readonly maxQueueWaitMs?: number;
  };
  /**
   * How long a failed handshake or a dropped endpoint keeps delegating to the
   * fallback before the transport probes again. Defaults to 10 s: long enough
   * that a dead endpoint is not dialed on every read, short enough that a
   * restarted `bd serve` is picked up without a plugin reload.
   */
  readonly recoveryProbeMs?: number;
}

/** Cached local proof of the store identity behind one workspace. */
interface IdentityProof {
  at: number;
  where?: FactoryReadResult<unknown>;
  context?: FactoryReadResult<Record<string, unknown>>;
}

/** Context response fields this adapter reads. */
interface HttpContext {
  readonly bd_version?: unknown;
  readonly project_id?: unknown;
  readonly schema_version?: unknown;
  readonly dolt_mode?: unknown;
  readonly capabilities?: unknown;
}

/**
 * The endpoint did not answer at the HTTP layer: the socket failed, the request
 * timed out or the body was truncated. Unlike an HTTP problem document this is
 * not an answer from the store, so `auto` may serve the same read from its CLI
 * fallback. A write never takes that path: an ambiguous mutation is surfaced.
 */
class HttpTransportFailure extends FactoryReadError {
  constructor(message: string, code: "timeout" | "command_failed" = "command_failed") {
    super(code, message);
    this.name = "HttpTransportFailure";
  }
}

/** Bounded FIFO for HTTP requests; the CLI runner keeps its own slots. */
class HttpGate {
  private active = 0;
  private closed = false;
  private readonly waiting: Array<{
    resolve: (release: () => void) => void;
    reject: (error: FactoryReadError) => void;
    timer: NodeJS.Timeout;
  }> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueue: number,
    private readonly maxQueueWaitMs: number,
  ) {}

  stats(): { active: number; queued: number } {
    return { active: this.active, queued: this.waiting.length };
  }

  acquire(): Promise<() => void> {
    if (this.closed) {
      return Promise.reject(new FactoryReadError("closed", "The HTTP transport is shutting down"));
    }
    if (this.active < this.maxConcurrent) {
      this.active += 1;
      return Promise.resolve(this.release());
    }
    if (this.waiting.length >= this.maxQueue) {
      return Promise.reject(new FactoryReadError("queue_full", "The HTTP read queue is full"));
    }
    return new Promise<() => void>((resolve, reject) => {
      const entry = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiting.indexOf(entry);
          if (index >= 0) this.waiting.splice(index, 1);
          reject(new FactoryReadError("queue_timeout", "The HTTP read waited too long for a slot"));
        }, this.maxQueueWaitMs),
      };
      entry.timer.unref?.();
      this.waiting.push(entry);
    });
  }

  close(error: FactoryReadError): void {
    this.closed = true;
    for (const entry of this.waiting.splice(0)) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  private release(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(this.release());
        return;
      }
      this.active -= 1;
    };
  }
}

/** An operation this adapter deliberately does not implement over v0. */
class UnsupportedOperation extends FactoryReadError {
  constructor(label: string) {
    super("invalid_request", `${label} is not implemented over the HTTP transport`);
    this.name = "UnsupportedOperation";
  }
}

export class HttpStoreClient implements FactoryStoreClient {
  private currentTransport: FactoryStoreTransport;
  private readonly baseUrls: ReadonlyMap<string, string>;
  private readonly actor: string;
  private readonly actorInvalid: boolean;
  private readonly budgets: FactoryReadBudgets;
  private readonly fetchImpl: typeof fetch;
  private readonly fallback?: FactoryStoreClient;
  private readonly identityReader?: Pick<FactoryStoreClient, "read">;
  private readonly log?: (message: string) => void;
  private readonly capabilitiesByWorkspace = new Map<string, ReadonlySet<string>>();
  private readonly capabilityLoads = new Map<string, Promise<ReadonlySet<string> | undefined>>();
  /** Workspace id to the earliest time the next handshake may be attempted. */
  private readonly probeRetryAt = new Map<string, number>();
  private readonly gate: HttpGate;
  private readonly recoveryProbeMs: number;
  private readonly identityProofTtlMs: number;
  /** Local identity proof per workspace, bounded by `identityProofTtlMs`. */
  private readonly identityProofs = new Map<string, IdentityProof>();
  private reported = false;

  constructor(options: HttpStoreClientOptions) {
    this.baseUrls = options.baseUrls;
    const configuredActor = options.actor;
    this.actor = configuredActor === undefined
      ? "openclaw-factory-plugin"
      : configuredActor.trim();
    // A configured-but-blank actor is a mistake, not a request to default: the
    // write would be attributed to nobody.
    this.actorInvalid = configuredActor !== undefined && this.actor === "";
    this.budgets = { ...BD_READ_BUDGETS, ...options.budgets };
    this.fetchImpl = options.fetch ?? fetch;
    // HTTP slots are separate from the CLI runner's global process limit; a
    // request here costs one server query, not one bd process.
    this.gate = new HttpGate(
      Math.max(1, options.concurrency?.maxConcurrent ?? 4),
      Math.max(0, options.concurrency?.maxQueue ?? this.budgets.maxQueue),
      Math.max(1, options.concurrency?.maxQueueWaitMs ?? this.budgets.maxQueueWaitMs),
    );
    this.recoveryProbeMs = Math.max(0, options.recoveryProbeMs ?? 10_000);
    if (options.fallback) this.fallback = options.fallback;
    // A CLI fallback already holds the only source of the redirect/worktree
    // proof, so an `auto` transport must not lose identity verification just
    // because the caller did not repeat the adapter.
    const identityReader = options.identityReader ?? options.fallback;
    if (identityReader) this.identityReader = identityReader;
    this.identityProofTtlMs = Math.max(0, options.identityProofTtlMs ?? 60_000);
    if (options.log) this.log = options.log;
    this.currentTransport = this.baseUrls.size === 0 && this.fallback
      ? this.fallback.transport
      : {
          kind: "http",
          capabilities: {
            ...CLI_STORE_TRANSPORT.capabilities,
            reads: false,
            writes: false,
            probed: false,
          },
        };
  }

  get transport(): FactoryStoreTransport {
    return this.currentTransport;
  }

  read<T = unknown>(
    workspaceId: string,
    request: FactoryReadRequest,
  ): Promise<FactoryReadResult<T>> {
    return this.readThrough<T>(workspaceId, request);
  }

  write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult> {
    return this.writeThrough(workspaceId, request);
  }

  async probe(workspaceId: string): Promise<FactoryReadResult<FactoryStoreContext>> {
    const started = Date.now();
    const result = await this.fetchJson(workspaceId, "/v0/beads/context", { method: "GET" });
    if (!result.ok) {
      return { ok: false, error: result.error, durationMs: Date.now() - started };
    }
    const body = result.value as HttpContext;
    const version = typeof body.bd_version === "string" ? body.bd_version : "";
    if (!version) {
      return {
        ok: false,
        error: new FactoryReadError(
          "invalid_output",
          "GET /v0/beads/context did not report bd_version",
        ),
        durationMs: Date.now() - started,
      };
    }
    this.applyCapabilities(workspaceId, body.capabilities);
    return {
      ok: true,
      value: {
        version,
        ...(typeof body.project_id === "string" && body.project_id
          ? { projectId: body.project_id }
          : {}),
        ...(typeof body.schema_version === "number"
          ? { schemaVersion: body.schema_version }
          : {}),
        ...(typeof body.dolt_mode === "string" && body.dolt_mode
          ? { doltMode: body.dolt_mode }
          : {}),
      },
      durationMs: Date.now() - started,
    };
  }

  replaceWorkspaces(): void {
    // Base URLs are configuration, not discovery output; nothing to adopt.
  }

  async close(): Promise<void> {
    this.gate.close(new FactoryReadError("closed", "The HTTP transport is shutting down"));
    await this.fallback?.close?.();
  }

  /** Live HTTP slots; the same counters the CLI adapter reports. */
  stats(): { active: number; queued: number } {
    return this.gate.stats();
  }

  /**
   * Forgets a cached handshake and any failure backoff for one workspace, so
   * the next read negotiates again. The lifecycle supervisor calls this after a
   * start or adoption: a probe that failed while the endpoint was down must not
   * keep the transport on the fallback for the process lifetime.
   */
  invalidate(workspaceId: string): void {
    this.capabilitiesByWorkspace.delete(workspaceId);
    this.probeRetryAt.delete(workspaceId);
    this.capabilityLoads.delete(workspaceId);
    this.identityProofs.delete(workspaceId);
  }

  /**
   * The CLI proof the endpoint cannot report: `where` and the local
   * `context` flags. Reusing it for a bounded window keeps verification cheap
   * without inferring redirect/worktree state from a successful HTTP reply.
   */
  private async localProof<T>(
    workspaceId: string,
    request: FactoryReadRequest,
    started: number,
  ): Promise<FactoryReadResult<T>> {
    const reader = this.identityReader;
    if (!reader) {
      throw new FactoryReadError("invalid_request", "No identity reader is configured");
    }
    const cached = this.identityProofs.get(workspaceId);
    const fresh = cached !== undefined && Date.now() - cached.at <= this.identityProofTtlMs;
    if (fresh) {
      const hit = request.command === "where" ? cached.where : cached.context;
      if (hit?.ok) {
        return { ...hit, durationMs: Date.now() - started } as FactoryReadResult<T>;
      }
    }
    const read = await reader.read<T>(workspaceId, request);
    if (!read.ok) return read;
    const entry: IdentityProof = fresh ? cached : { at: Date.now() };
    entry.at = Date.now();
    if (request.command === "where") {
      entry.where = read as FactoryReadResult<unknown>;
    } else {
      entry.context = read as FactoryReadResult<Record<string, unknown>>;
    }
    this.identityProofs.set(workspaceId, entry);
    return read;
  }

  // --- dispatch ---------------------------------------------------------

  private async readThrough<T>(
    workspaceId: string,
    request: FactoryReadRequest,
  ): Promise<FactoryReadResult<T>> {
    const started = Date.now();
    // A workspace without a configured endpoint is not an HTTP store. In auto
    // mode that workspace keeps answering from the CLI; an explicit http
    // transport still reports the missing endpoint.
    if (!this.baseUrls.has(workspaceId)) {
      if (this.fallback) {
        return this.delegateRead<T>(workspaceId, request, started, `No HTTP base URL for ${workspaceId}`);
      }
      return {
        ok: false,
        error: new FactoryReadError("unknown_workspace", `No HTTP base URL for ${workspaceId}`),
        durationMs: Date.now() - started,
      };
    }
    if (request.command === "where" && this.identityReader) {
      return this.localProof<T>(workspaceId, request, started);
    }
    if (request.command === "context") {
      try {
        const value = await this.getJson(workspaceId, "/v0/beads/context", {});
        if (this.identityReader) {
          const local = await this.localProof<Record<string, unknown>>(workspaceId, request, started);
          if (!local.ok) return local;
          try {
            confirmContextIdentity(value, local.value);
          } catch (error) {
            // A cached proof that no longer matches this endpoint must be
            // re-read, not reused for the rest of its window.
            this.identityProofs.delete(workspaceId);
            throw error;
          }
          return { ok: true, value: local.value as T, durationMs: Date.now() - started };
        }
        return { ok: true, value: value as T, durationMs: Date.now() - started };
      } catch (error) {
        if (error instanceof HttpTransportFailure && this.fallback) {
          this.markUnavailable(workspaceId, error.message);
          return this.delegateRead<T>(workspaceId, request, started, error.message);
        }
        return { ok: false, error: asReadError(error), durationMs: Date.now() - started };
      }
    }
    if (!(await this.supports(workspaceId, capabilityForRead(request)))) {
      return this.delegateRead<T>(workspaceId, request, started, "this server does not advertise the operation");
    }
    try {
      const value = await this.readValue(workspaceId, request);
      return { ok: true, value: value as T, durationMs: Date.now() - started };
    } catch (error) {
      // A dropped or stalled endpoint is not an answer from the store. With a
      // fallback (auto) the same read is served by the CLI, so stopping the
      // server degrades the board instead of breaking it.
      if (error instanceof HttpTransportFailure && this.fallback) {
        this.markUnavailable(workspaceId, error.message);
        return this.delegateRead<T>(workspaceId, request, started, error.message);
      }
      return {
        ok: false,
        error: asReadError(error),
        durationMs: Date.now() - started,
      };
    }
  }

  private async readValue(workspaceId: string, request: FactoryReadRequest): Promise<unknown> {
    switch (request.command) {
      case "list": {
        const page = await this.getPage(workspaceId, "/v0/beads/issues", {
          all: "true",
          limit: "0",
        });
        return this.capRows(page.items);
      }
      case "ready": {
        const page = await this.getPage(workspaceId, "/v0/beads/ready", { limit: "0" });
        return this.capRows(page.items);
      }
      case "show": {
        const id = requireIssueId(request.id);
        const body = await this.getJson(workspaceId, `/v0/beads/issues/${encodeURIComponent(id)}`, {
          include_comments: "true",
          include_dependents: "true",
        });
        return [body];
      }
      case "comments": {
        const id = requireIssueId(request.id);
        const body = await this.getJson(workspaceId, `/v0/beads/issues/${encodeURIComponent(id)}`, {
          include_comments: "true",
        });
        const comments = isRecord(body) ? body.comments : undefined;
        return Array.isArray(comments) ? comments : [];
      }
      case "children": {
        const id = requireIssueId(request.id);
        const page = await this.getPage(workspaceId, "/v0/beads/issues", {
          parent: id,
          all: "true",
          limit: "0",
        });
        return this.capRows(page.items);
      }
      case "config": {
        const body = await this.getJson(workspaceId, "/v0/beads/config", {});
        return configMap(body);
      }
      case "version":
      case "where":
      case "statuses":
      case "blocked":
        throw unsupported(request.command);
    }
  }

  private async writeThrough(
    workspaceId: string,
    request: FactoryWriteRequest,
  ): Promise<FactoryWriteResult> {
    const started = Date.now();
    if (this.actorInvalid) {
      return {
        ok: false,
        error: new FactoryReadError("invalid_request", "An HTTP write needs a caller-asserted actor"),
        durationMs: Date.now() - started,
      };
    }
    const capability = capabilityForWrite(request);
    if (capability === undefined || !(await this.supports(workspaceId, capability))) {
      return this.delegateWrite(workspaceId, request, started, "no HTTP mapping for this write");
    }
    try {
      const value = await this.writeValue(workspaceId, request);
      return { ok: true, value, durationMs: Date.now() - started };
    } catch (error) {
      if (error instanceof UnsupportedOperation) {
        return this.delegateWrite(workspaceId, request, started, error.message);
      }
      return { ok: false, error: asReadError(error), durationMs: Date.now() - started };
    }
  }

  private async writeValue(workspaceId: string, request: FactoryWriteRequest): Promise<unknown> {
    switch (request.kind) {
      case "status": {
        const patch: Record<string, unknown> = { status: request.status };
        const reason = request.reason?.trim();
        if (reason) patch.append_notes = reason;
        return this.patchIssue(workspaceId, request.id, {
          actor: this.actor,
          expected_status: request.expectedStatus,
          patch,
        });
      }
      case "assign": {
        const body: Record<string, unknown> = {
          actor: this.actor,
          patch: { assignee: request.assignee },
        };
        if (request.expectedAssignee !== undefined) body.expected_assignee = request.expectedAssignee;
        if (request.expectedStatus !== undefined) body.expected_status = request.expectedStatus;
        return this.patchIssue(workspaceId, request.id, body);
      }
      case "update": {
        const patch = httpPatch(request.patch);
        if (patch === undefined) throw unsupported("update with metadata fields");
        return this.patchIssue(workspaceId, request.id, {
          actor: this.actor,
          expected_status: request.expectedStatus,
          patch,
        });
      }
      case "comment": {
        const id = requireIssueId(request.id);
        const actor = request.actor === undefined ? this.actor : assertCommentActor(request.actor);
        return this.sendJson(workspaceId, `/v0/beads/issues/${encodeURIComponent(id)}/comments`, {
          method: "POST",
          body: { author: actor, text: request.text },
        });
      }
      case "create": {
        const body = createBody(request, this.actor);
        if (body === undefined) throw unsupported("create with repository or checkout intent");
        return this.sendJson(workspaceId, "/v0/beads/issues", { method: "POST", body });
      }
      case "wake":
      case "scheduler":
      case "config":
      case "delivery":
      case "delivery_setup":
      case "delete":
      case "dependencyAdd":
      case "dependencyRemove":
      case "boardCreate":
      case "boardUpdate":
      case "boardDelete":
        throw unsupported(request.kind);
    }
  }

  private async patchIssue(
    workspaceId: string,
    id: string,
    body: Record<string, unknown>,
  ): Promise<unknown> {
    const issueId = requireIssueId(id);
    return this.sendJson(workspaceId, `/v0/beads/issues/${encodeURIComponent(issueId)}`, {
      method: "PATCH",
      body,
    });
  }

  // --- HTTP -------------------------------------------------------------

  private async supports(workspaceId: string, capability: string): Promise<boolean> {
    const advertised = await this.advertised(workspaceId);
    if (advertised === undefined) return false;
    return advertised.has(capability);
  }

  private advertised(workspaceId: string): Promise<ReadonlySet<string> | undefined> {
    const cached = this.capabilitiesByWorkspace.get(workspaceId);
    if (cached) return Promise.resolve(cached);
    // A failed handshake degrades to the fallback instead of probing the same
    // endpoint on every read, but only for a bounded window: a restarted
    // server is picked up again without a plugin reload.
    const retryAt = this.probeRetryAt.get(workspaceId);
    if (retryAt !== undefined && Date.now() < retryAt) return Promise.resolve(undefined);
    const pending = this.capabilityLoads.get(workspaceId);
    if (pending) return pending;
    const load = this.loadCapabilities(workspaceId).finally(() => {
      this.capabilityLoads.delete(workspaceId);
    });
    this.capabilityLoads.set(workspaceId, load);
    return load;
  }

  private async loadCapabilities(workspaceId: string): Promise<ReadonlySet<string> | undefined> {
    const result = await this.fetchJson(workspaceId, "/v0/beads/context", { method: "GET" });
    if (!result.ok) {
      this.markUnavailable(workspaceId, result.error.message);
      return undefined;
    }
    const body = result.value as HttpContext;
    return this.applyCapabilities(workspaceId, body.capabilities);
  }

  private applyCapabilities(
    workspaceId: string,
    raw: unknown,
  ): ReadonlySet<string> {
    const tokens = Array.isArray(raw)
      ? raw.filter((entry): entry is string => typeof entry === "string")
      : [];
    const set = new Set(tokens);
    this.capabilitiesByWorkspace.set(workspaceId, set);
    const capabilities: FactoryStoreCapabilities = {
      reads: set.has(CAPABILITY.list) && set.has(CAPABILITY.get),
      writes:
        set.has(CAPABILITY.update) && set.has(CAPABILITY.create) && set.has(CAPABILITY.addComment),
      changeStream: set.has("events.watch"),
      concurrentAccess: true,
      probed: true,
    };
    this.currentTransport = { kind: "http", capabilities };
    if (!this.reported) {
      this.reported = true;
      this.log?.(`factory: store transport ${describeStoreTransport(this.currentTransport)}`);
    }
    return set;
  }

  private async getPage(
    workspaceId: string,
    path: string,
    query: Record<string, string>,
  ): Promise<{ items: unknown[] }> {
    const body = await this.getJson(workspaceId, path, query);
    const items = isRecord(body) && Array.isArray(body.items) ? body.items : undefined;
    if (!items) {
      throw new FactoryReadError("invalid_output", `${path} did not return an items array`);
    }
    return { items };
  }

  private async getJson(
    workspaceId: string,
    path: string,
    query: Record<string, string>,
  ): Promise<unknown> {
    const result = await this.fetchJson(workspaceId, path, { method: "GET", query });
    if (!result.ok) throw result.error;
    return result.value;
  }

  private async sendJson(
    workspaceId: string,
    path: string,
    options: { method: string; body: unknown },
  ): Promise<unknown> {
    const result = await this.fetchJson(workspaceId, path, options);
    if (!result.ok) throw result.error;
    return result.value;
  }

  private async fetchJson(
    workspaceId: string,
    path: string,
    options: { method: string; body?: unknown; query?: Record<string, string> },
  ): Promise<{ ok: true; value: unknown } | { ok: false; error: FactoryReadError }> {
    const baseUrl = this.baseUrls.get(workspaceId);
    if (!baseUrl) {
      return {
        ok: false,
        error: new FactoryReadError("unknown_workspace", `No HTTP base URL for ${workspaceId}`),
      };
    }
    let url: URL;
    try {
      url = new URL(path, baseUrl);
    } catch {
      return {
        ok: false,
        error: new FactoryReadError("invalid_request", `Invalid HTTP base URL for ${workspaceId}`),
      };
    }
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }
    let release: () => void;
    try {
      release = await this.gate.acquire();
    } catch (error) {
      return { ok: false, error: asReadError(error) };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.budgets.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        method: options.method,
        headers: {
          accept: "application/json",
          ...(options.body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
        redirect: "error",
        signal: controller.signal,
      });
      const text = await readCapped(response, this.budgets.maxStdoutBytes);
      if (!response.ok) {
        return { ok: false, error: errorFromResponse(response.status, text, url.pathname) };
      }
      if (!text) return { ok: true, value: undefined };
      try {
        return { ok: true, value: JSON.parse(text) };
      } catch {
        return {
          ok: false,
          error: new FactoryReadError("invalid_output", `${url.pathname} did not return JSON`),
        };
      }
    } catch (error) {
      return { ok: false, error: transportFailure(error) };
    } finally {
      clearTimeout(timer);
      release();
    }
  }

  /**
   * Records an unusable endpoint: the cached handshake is dropped and the next
   * handshake waits for the recovery window. Logged once per outage, so a
   * fallback read does not write one line per request.
   */
  private markUnavailable(workspaceId: string, message: string): void {
    const wasAvailable =
      this.capabilitiesByWorkspace.has(workspaceId) || !this.probeRetryAt.has(workspaceId);
    this.capabilitiesByWorkspace.delete(workspaceId);
    this.probeRetryAt.set(workspaceId, Date.now() + this.recoveryProbeMs);
    if (this.fallback) this.currentTransport = this.fallback.transport;
    if (wasAvailable) {
      this.log?.(
        `factory: bd serve unavailable for ${workspaceId}: ${message}; reads use the CLI fallback`,
      );
    }
  }

  private capRows(items: unknown[]): unknown[] {
    if (items.length > this.budgets.maxRows) {
      throw new FactoryReadError(
        "row_limit",
        `The server returned ${items.length} rows, over the ${this.budgets.maxRows} row budget`,
      );
    }
    return items;
  }

  private async delegateRead<T>(
    workspaceId: string,
    request: FactoryReadRequest,
    started: number,
    reason: string,
  ): Promise<FactoryReadResult<T>> {
    if (this.fallback) return this.fallback.read<T>(workspaceId, request);
    return {
      ok: false,
      error: new FactoryReadError(
        "invalid_request",
        `${request.command} is not available over the HTTP transport: ${reason}`,
      ),
      durationMs: Date.now() - started,
    };
  }

  private async delegateWrite(
    workspaceId: string,
    request: FactoryWriteRequest,
    started: number,
    reason: string,
  ): Promise<FactoryWriteResult> {
    if (this.fallback) return this.fallback.write(workspaceId, request);
    return {
      ok: false,
      error: new FactoryReadError(
        "invalid_request",
        `${request.kind} is not available over the HTTP transport: ${reason}`,
      ),
      durationMs: Date.now() - started,
    };
  }
}

/**
 * The endpoint stopped answering at the HTTP layer. `auto` may serve the same
 * read from its CLI fallback; an HTTP problem document is an answer and keeps
 * its own error mapping.
 */
function transportFailure(error: unknown): FactoryReadError {
  if (error instanceof FactoryReadError) return error;
  if (error instanceof Error && error.name === "AbortError") {
    return new HttpTransportFailure("The request to bd serve exceeded its budget", "timeout");
  }
  return new HttpTransportFailure(
    `The request to bd serve failed: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/** Builds the HTTP transport, optionally with a CLI fallback. */
export function createHttpStoreClient(options: HttpStoreClientOptions): HttpStoreClient {
  return new HttpStoreClient(options);
}

function unsupported(label: string): UnsupportedOperation {
  return new UnsupportedOperation(label);
}
