/**
 * Bounded read runner for the Factory CLI.
 *
 * The runner is the only place that spawns `bd`. Callers pass a configured
 * workspace ID and a typed read request; the runner builds the argument vector,
 * applies the child environment policy, serializes reads per store, bounds
 * queue/time/bytes/rows, and terminates children it owns.
 *
 * Reads stay read-only by construction: every read carries `--readonly
 * --sandbox`. Writes exist only through `write()`, which composes its arguments
 * in write-commands.ts from an allowlist and shares the same per-store queue.
 * Nothing here retries a command: a timeout after a mutation would be an unknown
 * outcome.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";
import { FACTORY_PLUGIN_ACTOR } from "../../shared/delivery-actors.js";

import {
  assertNoForbiddenFlags,
  buildWriteArguments,
  decodeWriteOutcome,
  WriteCommandError,
  type WriteOutcome,
  type FactoryWriteRequest,
} from "./write-commands.js";

/** Pinned CLI version; a different major/minor is a contract change. */
export const FACTORY_PINNED_VERSION = "1.3.4";

export interface FactoryReadBudgets {
  /** Wall-clock budget for one child process. */
  timeoutMs: number;
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs: number;
  /** Hard stdout cap; exceeding it kills the child. */
  maxStdoutBytes: number;
  /** Stderr is truncated at this size; it is diagnostic only. */
  maxStderrBytes: number;
  /** Rows accepted from one snapshot query. */
  maxRows: number;
  /** Waiting reads across all stores before rejecting one. */
  maxQueue: number;
  /** Maximum time a read may wait for its turn. */
  maxQueueWaitMs: number;
  /**
   * Maximum time a user write may wait for its turn. Writes are user actions:
   * they are never refused because background reads fill the read queues, so
   * their wait budget is separate and larger than a read's.
   */
  maxWriteQueueWaitMs: number;
  /** Concurrent child processes across all stores. */
  globalConcurrency: number;
  /** Waiting reads per store before rejecting one. */
  perStoreQueue: number;
}

export const BD_READ_BUDGETS: FactoryReadBudgets = {
  /** Wall-clock budget for one child process. */
  timeoutMs: 15_000,
  /** Grace period between SIGTERM and SIGKILL. */
  killGraceMs: 250,
  /** Hard stdout cap; exceeding it kills the child. */
  maxStdoutBytes: 16 * 1024 * 1024,
  /** Stderr is truncated at this size; it is diagnostic only. */
  maxStderrBytes: 64 * 1024,
  /** Rows accepted from one snapshot query. */
  maxRows: 5_000,
  /** Waiting reads across all stores before rejecting one. */
  maxQueue: 32,
  /** Maximum time a read may wait for its turn. */
  maxQueueWaitMs: 5_000,
  /** Maximum time a user write may wait for its turn. */
  maxWriteQueueWaitMs: 30_000,
  /** Concurrent child processes across all stores. */
  globalConcurrency: 2,
  /** Waiting reads per store before rejecting one. */
  perStoreQueue: 8,
};

export type FactoryReadFailureCode =
  | "closed"
  | "conflict"
  | "cancelled"
  | "command_failed"
  | "invalid_request"
  | "invalid_output"
  | "missing_executable"
  | "not_found"
  | "output_too_large"
  | "queue_full"
  | "queue_timeout"
  | "row_limit"
  | "store_locked"
  | "timeout"
  | "unknown_workspace"
  | "unsupported_version";

export class FactoryReadError extends Error {
  readonly code: FactoryReadFailureCode;
  readonly exitCode?: number;
  /** Truncated stderr or envelope text. Internal diagnostics only. */
  readonly diagnostic?: string;

  constructor(
    code: FactoryReadFailureCode,
    message: string,
    details: { exitCode?: number; diagnostic?: string } = {},
  ) {
    super(message);
    this.name = "FactoryReadError";
    this.code = code;
    this.exitCode = details.exitCode;
    this.diagnostic = details.diagnostic;
  }
}

export type FactoryReadRequest =
  | { readonly command: "version" }
  | { readonly command: "where" }
  | { readonly command: "context" }
  | { readonly command: "config" }
  | { readonly command: "statuses" }
  | { readonly command: "list" }
  | { readonly command: "ready" }
  | { readonly command: "blocked" }
  | { readonly command: "config" }
  | { readonly command: "show"; readonly id: string }
  | { readonly command: "comments"; readonly id: string }
  | { readonly command: "children"; readonly id: string };

export interface FactoryReadSuccess<T> {
  readonly ok: true;
  readonly value: T;
  readonly durationMs: number;
}

export interface FactoryReadFailure {
  readonly ok: false;
  readonly error: FactoryReadError;
  readonly durationMs: number;
}

export type FactoryReadResult<T> = FactoryReadSuccess<T> | FactoryReadFailure;

export interface FactoryWriteSuccess {
  readonly ok: true;
  readonly value: unknown;
  readonly durationMs: number;
}

export interface FactoryWriteFailure {
  readonly ok: false;
  readonly error: FactoryReadError;
  readonly durationMs: number;
}

export type FactoryWriteResult = FactoryWriteSuccess | FactoryWriteFailure;

export interface FactoryReadRunnerOptions {
  /** Configured executable: absolute path or a name resolved through PATH. */
  readonly executable: string;
  /** Server-side map of workspace ID to canonical root. Never caller-supplied. */
  readonly workspaces: ReadonlyMap<string, string>;
  readonly budgets?: Partial<FactoryReadBudgets>;
  /** Injectable for tests; defaults to `process.env`. */
  readonly environment?: NodeJS.ProcessEnv;
}

const ENV_ALLOWLIST = [
  "PATH",
  "HOME",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TMP",
  "TEMP",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
] as const;

/**
 * Standard executable locations available even when a service manager starts
 * the Gateway with a minimal PATH. Existing entries keep their precedence and
 * the list is deduplicated to avoid PATH-dependent surprises.
 */
export function buildFactorySearchPath(
  sourcePath: string | undefined,
  home: string | undefined,
): string {
  const standardPaths = [
    "/usr/local/bin",
    "/opt/bin",
    "/opt/homebrew/bin",
    "/opt/local/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    "/usr/bin",
    "/bin",
    "/usr/local/sbin",
    "/usr/sbin",
    "/sbin",
    "/snap/bin",
    ...(home ? [join(home, ".local", "bin")] : []),
  ];
  const unique = new Set<string>();
  for (const entry of [...(sourcePath?.split(delimiter) ?? []), ...standardPaths]) {
    if (entry && !unique.has(entry)) unique.add(entry);
  }
  return [...unique].join(delimiter);
}

/**
 * Explicit environment policy: only process basics are inherited. Factory
 * target overrides (`BEADS_DIR`, `BEADS_ACTOR`, `FACTORY_MAX_ROWS`, Dolt and Git
 * settings) and every unrelated Gateway credential are dropped.
 */
export function buildChildEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const child: NodeJS.ProcessEnv = { BEADS_ACTOR: FACTORY_PLUGIN_ACTOR };
  for (const name of ENV_ALLOWLIST) {
    const value = source[name];
    if (value !== undefined) child[name] = value;
  }
  child.PATH = buildFactorySearchPath(child.PATH, child.HOME);
  return child;
}

const ISSUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function buildArguments(
  root: string,
  request: FactoryReadRequest,
  maxRows: number,
): string[] {
  if (request.command === "version") return ["--version"];

  const base = ["-C", root, "--readonly", "--sandbox"];
  switch (request.command) {
    case "where":
      return [...base, "where", "--json"];
    case "context":
      return [...base, "context", "--json"];
    case "config":
      // Store policy is ordinary config: a flat string map, read-only here.
      return [...base, "config", "list", "--json"];
    case "statuses":
      return [...base, "statuses", "--json"];
    case "list":
      return [...base, "list", "--all", "--limit", "0", "--max-rows", String(maxRows), "--json"];
    case "ready":
      return [...base, "ready", "--limit", "0", "--max-rows", String(maxRows), "--json"];
    case "blocked":
      // `bd blocked` exposes no row/limit flags; byte and local row caps apply.
      return [...base, "blocked", "--json"];
    case "show": {
      if (!ISSUE_ID_PATTERN.test(request.id)) {
        throw new FactoryReadError("invalid_request", `Invalid issue ID: ${request.id}`);
      }
      return [...base, "show", request.id, "--json"];
    }
    case "comments": {
      if (!ISSUE_ID_PATTERN.test(request.id)) {
        throw new FactoryReadError("invalid_request", `Invalid issue ID: ${request.id}`);
      }
      return [...base, "comments", request.id, "--json"];
    }
    case "children": {
      if (!ISSUE_ID_PATTERN.test(request.id)) {
        throw new FactoryReadError("invalid_request", `Invalid issue ID: ${request.id}`);
      }
      // `bd children` accepts --json and no row cap; local row and byte caps apply.
      return [...base, "children", request.id, "--json"];
    }
  }
}

interface QueueEntry {
  readonly resolve: (release: () => void) => void;
  readonly reject: (error: FactoryReadError) => void;
  readonly timer: NodeJS.Timeout;
}

/**
 * FIFO concurrency limiter with a bounded queue and per-entry wait budget.
 *
 * Priority waiters (user writes) take the first free slot, and a full read
 * queue never refuses them: losing a write means a person's action vanished.
 * Writes stay serialized among themselves in arrival order.
 */
class Limiter {
  private active = 0;
  private readonly waiters: QueueEntry[] = [];
  private readonly priorityWaiters: QueueEntry[] = [];

  constructor(
    private readonly concurrency: number,
    private readonly maxQueue: number,
    private readonly maxWaitMs: number,
    private readonly closed: () => boolean,
  ) {}

  acquire(deadline: number, priority = false): Promise<() => void> {
    if (this.closed()) {
      return Promise.reject(new FactoryReadError("closed", "Runner is shutting down"));
    }
    if (this.active < this.concurrency) {
      this.active += 1;
      return Promise.resolve(this.releaser());
    }
    const waiting = priority ? this.priorityWaiters : this.waiters;
    if (!priority && this.waiters.length >= this.maxQueue) {
      return Promise.reject(new FactoryReadError("queue_full", "Read queue is full"));
    }
    const timedOut = () =>
      new FactoryReadError(
        "queue_timeout",
        priority ? "The write waited too long for a slot" : "Read waited too long for a slot",
      );
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return Promise.reject(timedOut());
    }
    return new Promise<() => void>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiting.findIndex((entry) => entry.timer === timer);
        if (index >= 0) waiting.splice(index, 1);
        reject(timedOut());
      }, remaining);
      timer.unref?.();
      waiting.push({ resolve, reject, timer });
    });
  }

  cancelAll(error: FactoryReadError): void {
    for (const entry of [...this.priorityWaiters.splice(0), ...this.waiters.splice(0)]) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
  }

  get queued(): number {
    return this.waiters.length + this.priorityWaiters.length;
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.priorityWaiters.shift() ?? this.waiters.shift();
      if (!next) {
        this.active -= 1;
        return;
      }
      clearTimeout(next.timer);
      next.resolve(this.releaser());
    };
  }
}

type JobLane = "read" | "write";

interface StoreJob {
  readonly lane: JobLane;
  /** Runs the job and settles its own promise; it never rejects. */
  readonly start: () => Promise<void>;
  /** Rejects a job that is still waiting, without running it. */
  readonly fail: (error: FactoryReadError) => void;
}

/**
 * Per-store FIFO. Reads keep their arrival order; a queued write takes the next
 * turn so a person's action never waits behind background reads. Both lanes run
 * one at a time, so one store never answers two bd processes at once.
 */
class StoreQueue {
  private readonly waiting: StoreJob[] = [];
  private running?: StoreJob;
  private pendingReads = 0;

  /** Reads waiting or running for this store. */
  get reads(): number {
    return this.pendingReads;
  }

  /** Reads waiting for a turn, excluding the running one. */
  get queuedReads(): number {
    return Math.max(0, this.pendingReads - (this.running?.lane === "read" ? 1 : 0));
  }

  enqueue(job: StoreJob): void {
    if (job.lane === "read") this.pendingReads += 1;
    const firstRead =
      job.lane === "write" ? this.waiting.findIndex((entry) => entry.lane === "read") : -1;
    if (firstRead < 0) this.waiting.push(job);
    else this.waiting.splice(firstRead, 0, job);
    this.pump();
  }

  /** Drops a job that gave up while waiting; it will never start. */
  remove(job: StoreJob): void {
    const index = this.waiting.indexOf(job);
    if (index < 0) return;
    this.waiting.splice(index, 1);
    if (job.lane === "read") this.pendingReads -= 1;
  }

  /** Rejects every waiting job; a running child is terminated by the runner. */
  cancelAll(error: FactoryReadError): void {
    for (const job of this.waiting.splice(0)) {
      if (job.lane === "read") this.pendingReads -= 1;
      job.fail(error);
    }
  }

  private pump(): void {
    if (this.running) return;
    const next = this.waiting.shift();
    if (!next) return;
    this.running = next;
    void next.start().finally(() => {
      this.running = undefined;
      if (next.lane === "read") this.pendingReads -= 1;
      this.pump();
    });
  }
}

interface ExecutionResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

export class FactoryReadRunner {
  private readonly executable: string;
  private workspaces: ReadonlyMap<string, string>;
  private readonly budgets: FactoryReadBudgets;
  private readonly environment: NodeJS.ProcessEnv;
  private readonly limiter: Limiter;
  private readonly queues = new Map<string, StoreQueue>();
  private readonly children = new Set<ChildProcess>();
  private readonly exits = new Set<Promise<void>>();
  private shuttingDown?: Promise<void>;
  private closed = false;

  constructor(options: FactoryReadRunnerOptions) {
    if (!options.executable.trim()) {
      throw new FactoryReadError("invalid_request", "A bd executable must be configured");
    }
    for (const [workspaceId, root] of options.workspaces) {
      if (!workspaceId.trim() || !isAbsolute(root)) {
        throw new FactoryReadError(
          "invalid_request",
          `Workspace ${workspaceId} does not have an absolute root`,
        );
      }
    }
    this.executable = options.executable;
    this.workspaces = new Map(options.workspaces);
    this.budgets = { ...BD_READ_BUDGETS, ...options.budgets };
    this.environment = buildChildEnvironment(options.environment ?? process.env);
    this.limiter = new Limiter(
      this.budgets.globalConcurrency,
      this.budgets.maxQueue,
      this.budgets.maxQueueWaitMs,
      () => this.closed,
    );
  }

  get activeReads(): number {
    return this.children.size;
  }

  get queuedReads(): number {
    let pending = 0;
    for (const queue of this.queues.values()) pending += queue.queuedReads;
    return pending;
  }

  /** Updates the authority map after an explicit discovery refresh. */
  replaceWorkspaces(workspaces: ReadonlyMap<string, string>): void {
    this.workspaces = new Map(workspaces);
  }

  /**
   * Executes one typed read and never retries it. Failures are returned, not
   * thrown, so callers map them to protocol errors explicitly.
   */
  async read<T = unknown>(
    workspaceId: string,
    request: FactoryReadRequest,
  ): Promise<FactoryReadResult<T>> {
    const startedAt = Date.now();
    try {
      const value = await this.execute<T>(workspaceId, request, startedAt);
      return { ok: true, value, durationMs: Date.now() - startedAt };
    } catch (error) {
      const normalized =
        error instanceof FactoryReadError
          ? error
          : new FactoryReadError("command_failed", "Unexpected runner failure");
      return { ok: false, error: normalized, durationMs: Date.now() - startedAt };
    }
  }

  /** Verifies the pinned CLI version once per runner. */
  async verifyVersion(): Promise<string> {
    const result = await this.read<string>(this.firstWorkspaceId(), { command: "version" });
    if (!result.ok) throw result.error;
    const match = /^bd version (\d+\.\d+\.\d+) \(([0-9a-f]+)\)$/.exec(result.value.trim());
    if (!match) {
      throw new FactoryReadError("unsupported_version", "Unrecognized bd version banner");
    }
    if (match[1] !== FACTORY_PINNED_VERSION) {
      throw new FactoryReadError(
        "unsupported_version",
        `bd ${match[1]} is not the pinned ${FACTORY_PINNED_VERSION}`,
      );
    }
    return match[1]!;
  }

  /**
   * Stops admitting reads, rejects queued requests, then terminates and joins
   * every child this runner owns. Idempotent.
   */
  shutdown(): Promise<void> {
    if (this.shuttingDown) return this.shuttingDown;
    this.closed = true;
    const closedError = new FactoryReadError("closed", "Runner is shutting down");
    this.limiter.cancelAll(closedError);
    for (const queue of this.queues.values()) queue.cancelAll(closedError);
    for (const child of this.children) this.terminate(child);
    this.shuttingDown = Promise.allSettled([...this.exits]).then(() => undefined);
    return this.shuttingDown;
  }

  private firstWorkspaceId(): string {
    const id = this.workspaces.keys().next().value;
    if (!id) throw new FactoryReadError("unknown_workspace", "No workspace is configured");
    return id;
  }

  /**
   * Executes one allowlisted write on the same per-store queue as reads, so a
   * write never races a snapshot read through the same store. A write takes its
   * turn before reads that are still waiting and carries its own wait budget, so
   * background reads can delay it but never reject it. The read path keeps
   * `--readonly`; only this path drops it.
   */
  async write(
    workspaceId: string,
    request: FactoryWriteRequest,
  ): Promise<FactoryWriteResult> {
    const startedAt = Date.now();
    try {
      const root = this.workspaces.get(workspaceId);
      if (!root) {
        throw new FactoryReadError("unknown_workspace", `Unknown workspace: ${workspaceId}`);
      }
      const composed = buildWriteArguments(request);
      const args = Array.isArray(composed)
        ? ["-C", root, "--sandbox", ...composed]
        : ["-C", root, "--sandbox", ...composed.args];
      assertNoForbiddenFlags(args);
      const stdin = Array.isArray(composed) ? undefined : composed.stdin;
      const outcome = await this.executeJob<WriteOutcome>(
        workspaceId,
        startedAt,
        args,
        (execution) => decodeWriteOutcome(execution),
        stdin,
        "write",
      );
      if (!outcome.ok) {
        return {
          ok: false,
          error: new FactoryReadError(
            outcome.code === "conflict" ? "conflict" : "command_failed",
            outcome.message ?? "The write failed",
          ),
          durationMs: Date.now() - startedAt,
        };
      }
      return { ok: true, value: outcome.value, durationMs: Date.now() - startedAt };
    } catch (error) {
      const normalized =
        error instanceof FactoryReadError
          ? error
          : error instanceof WriteCommandError
            ? new FactoryReadError("invalid_request", error.message, { diagnostic: error.code })
            : new FactoryReadError("command_failed", "Unexpected write failure");
      return { ok: false, error: normalized, durationMs: Date.now() - startedAt };
    }
  }

  private async execute<T>(
    workspaceId: string,
    request: FactoryReadRequest,
    enqueuedAt: number,
  ): Promise<T> {
    if (this.closed) throw new FactoryReadError("closed", "Runner is shutting down");
    const root = this.workspaces.get(workspaceId);
    if (!root) {
      throw new FactoryReadError("unknown_workspace", `Unknown workspace: ${workspaceId}`);
    }
    const args = buildArguments(root, request, this.budgets.maxRows);
    return this.executeJob<T>(workspaceId, enqueuedAt, args, (execution) =>
      this.decode<T>(execution, request),
    );
  }

  private async executeJob<T>(
    workspaceId: string,
    enqueuedAt: number,
    args: string[],
    decode: (execution: ExecutionResult) => T,
    stdin?: string,
    lane: JobLane = "read",
  ): Promise<T> {
    const root = this.workspaces.get(workspaceId)!;
    const queue = this.queueFor(workspaceId);
    const isWrite = lane === "write";
    if (!isWrite && queue.reads >= this.budgets.perStoreQueue) {
      throw new FactoryReadError("queue_full", "Too many reads queued for this workspace");
    }
    const waitMs = isWrite ? this.budgets.maxWriteQueueWaitMs : this.budgets.maxQueueWaitMs;
    const deadline = enqueuedAt + waitMs;
    const timedOut = () =>
      new FactoryReadError(
        "queue_timeout",
        isWrite ? "The write waited too long for this store" : "Read waited too long for this store",
      );
    if (Date.now() >= deadline) throw timedOut();

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (error?: FactoryReadError, value?: T): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (error) reject(error);
        else resolve(value as T);
      };
      const job: StoreJob = {
        lane,
        fail: (error) => finish(error),
        start: async () => {
          // The store wait is over; from here the limiter keeps the deadline.
          if (timer) clearTimeout(timer);
          let release: (() => void) | undefined;
          try {
            release = await this.limiter.acquire(deadline, isWrite);
            // The caller may have given up while this job waited for a slot.
            // Never run a command whose result nobody will see: a write would be
            // an unreported mutation.
            if (settled) return;
            const execution = await this.spawnBd(args, root, stdin);
            finish(undefined, decode(execution));
          } catch (error) {
            finish(
              error instanceof FactoryReadError
                ? error
                : new FactoryReadError("command_failed", "Unexpected runner failure"),
            );
          } finally {
            release?.();
          }
        },
      };
      timer = setTimeout(() => {
        queue.remove(job);
        finish(timedOut());
      }, deadline - Date.now());
      timer.unref?.();
      queue.enqueue(job);
    });
  }

  private queueFor(workspaceId: string): StoreQueue {
    let queue = this.queues.get(workspaceId);
    if (!queue) {
      queue = new StoreQueue();
      this.queues.set(workspaceId, queue);
    }
    return queue;
  }

  private spawnBd(args: string[], root: string, stdin?: string): Promise<ExecutionResult> {
    return new Promise<ExecutionResult>((resolve, reject) => {
      let settled = false;
      let stdoutBytes = 0;
      let stderr = "";
      const chunks: Buffer[] = [];
      let timedOut = false;
      let overflow = false;
      let killTimer: NodeJS.Timeout | undefined;
      let timer: NodeJS.Timeout | undefined;
      let exit: Promise<void> | undefined;

      const child = spawn(this.executable, args, {
        cwd: root,
        env: this.environment,
        shell: false,
        stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
      });
      this.children.add(child);
      if (stdin !== undefined && child.stdin) {
        // Text travels over stdin so argv stays bounded and flag-safe.
        child.stdin.end(stdin);
      }

      const finish = (error: FactoryReadError | null, execution?: ExecutionResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        this.children.delete(child);
        if (exit) this.exits.delete(exit);
        if (error) reject(error);
        else resolve(execution!);
      };

      const terminate = (signal: NodeJS.Signals): void => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        try {
          child.kill(signal);
        } catch {
          // The process may have exited between the check and the signal.
        }
      };

      timer = setTimeout(() => {
        timedOut = true;
        terminate("SIGTERM");
        killTimer = setTimeout(() => terminate("SIGKILL"), this.budgets.killGraceMs);
        killTimer.unref?.();
      }, this.budgets.timeoutMs);
      timer.unref?.();

      child.stdout?.on("data", (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > this.budgets.maxStdoutBytes) {
          overflow = true;
          terminate("SIGKILL");
          return;
        }
        chunks.push(chunk);
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderr.length >= this.budgets.maxStderrBytes) return;
        stderr += chunk.toString("utf8");
        if (stderr.length > this.budgets.maxStderrBytes) {
          stderr = `${stderr.slice(0, this.budgets.maxStderrBytes)}\n[stderr truncated]`;
        }
      });

      child.on("error", (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") {
          finish(
            new FactoryReadError("missing_executable", `bd not found: ${this.executable}`, {
              diagnostic: error.message,
            }),
          );
          return;
        }
        finish(
          new FactoryReadError("command_failed", `Failed to start bd: ${error.message}`, {
            diagnostic: error.message,
          }),
        );
      });

      exit = new Promise<void>((resolveExit) => {
        child.on("close", (code) => {
          resolveExit();
          if (timedOut) {
            finish(
              new FactoryReadError("timeout", `bd exceeded ${this.budgets.timeoutMs} ms`, {
                diagnostic: stderr,
              }),
            );
            return;
          }
          if (overflow) {
            finish(
              new FactoryReadError("output_too_large", "bd stdout exceeded the byte budget", {
                diagnostic: stderr,
              }),
            );
            return;
          }
          finish(null, {
            stdout: Buffer.concat(chunks).toString("utf8"),
            stderr,
            exitCode: code ?? -1,
          });
        });
      });
      this.exits.add(exit);
    });
  }

  private terminate(child: ChildProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) return;
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      }
    }, this.budgets.killGraceMs);
    timer.unref?.();
  }

  private decode<T>(execution: ExecutionResult, request: FactoryReadRequest): T {
    const { stdout, exitCode } = execution;
    if (exitCode === 0) {
      if (request.command === "version") return stdout.trim() as T;
      return this.parseJson<T>(stdout, request);
    }
    if (exitCode === 2) {
      throw new FactoryReadError("row_limit", "bd refused the query: row budget exceeded", {
        exitCode,
        diagnostic: execution.stderr,
      });
    }
    if (exitCode === 13 || exitCode === 133) {
      throw new FactoryReadError("store_locked", "The Factory store is locked or unavailable", {
        exitCode,
      });
    }
    const envelope = tryParseJson(stdout);
    if (exitCode === 1 && isErrorEnvelope(envelope)) {
      throw new FactoryReadError("not_found", String(envelope.error), {
        exitCode,
        diagnostic: execution.stderr,
      });
    }
    throw new FactoryReadError("command_failed", `bd exited with code ${exitCode}`, {
      exitCode,
      diagnostic: execution.stderr,
    });
  }

  private parseJson<T>(stdout: string, request: FactoryReadRequest): T {
    const parsed = tryParseJson(stdout);
    if (parsed === undefined) {
      throw new FactoryReadError("invalid_output", "bd did not return valid JSON");
    }
    // `bd comments` returns an array, like the issue reads do.
    const expectsArray = ["list", "ready", "blocked", "show", "comments", "children"].includes(
      request.command,
    );
    if (expectsArray && !Array.isArray(parsed)) {
      throw new FactoryReadError("invalid_output", `bd ${request.command} did not return an array`);
    }
    if (!expectsArray && (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))) {
      throw new FactoryReadError("invalid_output", `bd ${request.command} did not return an object`);
    }
    if (Array.isArray(parsed) && parsed.length > this.budgets.maxRows) {
      throw new FactoryReadError("row_limit", "bd returned more rows than the configured budget");
    }
    return parsed as T;
  }
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function isErrorEnvelope(value: unknown): value is { error: string } {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { error?: unknown }).error === "string"
  );
}
