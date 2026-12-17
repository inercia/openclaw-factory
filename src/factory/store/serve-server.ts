/**
 * Supervised `bd serve` lifecycle for one Factory workspace (ob-3i5.226.6).
 *
 * The HTTP read transport (http-store.ts) only needs a reachable endpoint. This
 * supervisor makes that endpoint an owned, observable service instead of an
 * operator prerequisite:
 *
 * - Adopt a healthy endpoint on the configured loopback URL before starting
 *   anything, so a plugin reload never forks a second server for one store.
 * - Start `bd serve --addr <host>:<port>` on a fixed port, because a fixed
 *   port is the only mutual exclusion `bd serve` offers: the second server
 *   fails to bind instead of running silently on an ephemeral one.
 * - Never kill a process this supervisor did not start.
 * - A port that answers without a matching Beads context is a conflict, not a
 *   server; starting there would hijack another endpoint.
 * - Health is a cached `GET /healthz` probe (liveness; it never touches the
 *   database), so a snapshot poll never queues behind a store read.
 *
 * The fallback is not this module's job: `store.transport: "auto"` keeps the
 * CLI behind every read, so a dead endpoint degrades instead of failing. This
 * supervisor only reports the phase; the HTTP client decides what a failed
 * request means.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import {
  compareVersions,
  probeTcpPort,
  spawnDoltRunner,
  type DoltRunner,
} from "./dolt-server.ts";

/** Log destination for a supervised server, inside the store directory. */
export const SERVE_LOG_FILE = "factory-bd-serve.log";

/** First `bd` release whose `serve` command exposes the v0 HTTP API. */
export const SERVE_MINIMUM_VERSION = "1.3.4";

export interface FactoryServeConfig {
  /** Managed listener switch; plugin config defaults this to true. */
  readonly enabled: boolean;
  /** Readiness budget after a start; the default is 15 s. */
  readonly readinessTimeoutMs?: number;
}

export const DEFAULT_SERVE_CONFIG: FactoryServeConfig = { enabled: true };

export type ServeServerPhase = "stopped" | "starting" | "running" | "stopping" | "failed";

export interface ServeServerState {
  readonly workspaceId: string;
  readonly phase: ServeServerPhase;
  /** True when this supervisor started, and may stop, the live server. */
  readonly owned: boolean;
  readonly baseUrl: string;
  readonly logFile: string;
  readonly restarts: number;
  readonly updatedAt: string;
  readonly pid?: number;
  readonly healthy?: boolean;
  readonly healthCheckedAt?: string;
  readonly lastError?: string;
}

export type ServeServerErrorCode =
  | "endpoint_invalid"
  | "serve_unsupported"
  | "port_conflict"
  | "start_failed"
  | "health_timeout";

export class ServeServerError extends Error {
  constructor(
    readonly code: ServeServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ServeServerError";
  }
}

/** One spawned server, abstracted so tests never spawn a real process. */
export interface LaunchedServe {
  readonly pid?: number;
  readonly exited: boolean;
  kill(signal: NodeJS.Signals): void;
  onExit(listener: (code: number | null, signal: NodeJS.Signals | null) => void): void;
}

export interface ServeLaunchSpec {
  readonly executable: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly logFile: string;
  readonly environment?: NodeJS.ProcessEnv;
}

export interface ServeLauncher {
  launch(spec: ServeLaunchSpec): LaunchedServe;
}

/** Appends the server's stdout and stderr to the store log file. */
export const spawnServeLauncher: ServeLauncher = {
  launch(spec) {
    mkdirSync(dirname(spec.logFile), { recursive: true });
    const fd = openSync(spec.logFile, "a");
    try {
      const child: ChildProcess = spawn(spec.executable, [...spec.args], {
        cwd: spec.cwd,
        env: spec.environment,
        shell: false,
        stdio: ["ignore", fd, fd],
      });
      return {
        ...(child.pid !== undefined ? { pid: child.pid } : {}),
        get exited(): boolean {
          return child.exitCode !== null || child.signalCode !== null;
        },
        kill: (signal) => {
          child.kill(signal);
        },
        onExit: (listener) => {
          child.once("exit", (code, signal) => listener(code, signal));
        },
      };
    } finally {
      closeSync(fd);
    }
  },
};

const DEFAULT_RESTART_BACKOFF_MS = [500, 1_000, 2_000, 4_000, 8_000] as const;

export interface ServeServerSupervisorOptions {
  readonly workspaceId: string;
  /** Workspace root; the store lives at <root>/.beads. */
  readonly root: string;
  readonly bdExecutable: string;
  /** Configured loopback URL, for example http://127.0.0.1:7331. */
  readonly baseUrl: string;
  readonly log?: (level: "info" | "warn", message: string) => void;
  readonly runner?: DoltRunner;
  readonly launcher?: ServeLauncher;
  readonly probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly fetchImpl?: typeof fetch;
  readonly readinessTimeoutMs?: number;
  readonly healthCacheMs?: number;
  readonly supervisionIntervalMs?: number;
  readonly restartBackoffMs?: readonly number[];
  readonly killGraceMs?: number;
  readonly environment?: NodeJS.ProcessEnv;
}

export class ServeServerSupervisor {
  private readonly runner: DoltRunner;
  private readonly launcher: ServeLauncher;
  private readonly tcpProbe: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  private readonly fetchImpl: typeof fetch;
  private readonly beadsDir: string;
  private readonly baseUrl: string;
  private readonly host: string;
  private readonly port: number;
  private readonly logFn: (level: "info" | "warn", message: string) => void;
  private readonly readinessTimeoutMs: number;
  private readonly healthCacheMs: number;
  private readonly supervisionIntervalMs: number;
  private readonly backoffMs: readonly number[];
  private readonly killGraceMs: number;

  private phase: ServeServerPhase = "stopped";
  private owned = false;
  private pid: number | undefined;
  private lastError: string | undefined;
  private restarts = 0;
  private healthy: boolean | undefined;
  private healthCheckedAt = 0;
  private runningSince = 0;
  private launched: LaunchedServe | undefined;
  private supervisionTimer: NodeJS.Timeout | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private startPromise: Promise<ServeServerState> | undefined;
  private stopping = false;
  private disposeRequested = false;

  constructor(private readonly options: ServeServerSupervisorOptions) {
    const endpoint = parseServeEndpoint(options.baseUrl);
    if ("error" in endpoint) {
      throw new ServeServerError("endpoint_invalid", endpoint.error);
    }
    this.host = endpoint.host;
    this.port = endpoint.port;
    this.baseUrl = `http://${formatAuthority(endpoint.host, endpoint.port)}`;
    this.runner = options.runner ?? spawnDoltRunner;
    this.launcher = options.launcher ?? spawnServeLauncher;
    this.tcpProbe = options.probe ?? probeTcpPort;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.beadsDir = join(options.root, ".beads");
    this.logFn = options.log ?? (() => undefined);
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? 15_000;
    this.healthCacheMs = options.healthCacheMs ?? 5_000;
    this.supervisionIntervalMs = options.supervisionIntervalMs ?? 15_000;
    this.backoffMs = options.restartBackoffMs ?? DEFAULT_RESTART_BACKOFF_MS;
    this.killGraceMs = options.killGraceMs ?? 2_000;
  }

  get logFile(): string {
    return join(this.beadsDir, SERVE_LOG_FILE);
  }

  state(): ServeServerState {
    return {
      workspaceId: this.options.workspaceId,
      phase: this.phase,
      owned: this.owned,
      baseUrl: this.baseUrl,
      logFile: this.logFile,
      restarts: this.restarts,
      updatedAt: new Date().toISOString(),
      ...(this.pid !== undefined ? { pid: this.pid } : {}),
      ...(this.healthy !== undefined ? { healthy: this.healthy } : {}),
      ...(this.healthCheckedAt
        ? { healthCheckedAt: new Date(this.healthCheckedAt).toISOString() }
        : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Starts or adopts the endpoint for this workspace. Concurrent callers share
   * one attempt, so two lifecycle hooks cannot fork two servers.
   */
  async start(): Promise<ServeServerState> {
    if (this.startPromise) return this.startPromise;
    if (this.disposeRequested || this.restartTimer || this.phase === "running") return this.state();
    this.startPromise = this.startOnce().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  /** Cached liveness. One loopback HTTP request; never a store read. */
  async checkHealth(force = false): Promise<{ healthy: boolean }> {
    const now = Date.now();
    if (!force && this.healthy !== undefined && now - this.healthCheckedAt < this.healthCacheMs) {
      return { healthy: this.healthy };
    }
    this.healthy = await this.liveness();
    this.healthCheckedAt = now;
    return { healthy: this.healthy };
  }

  /** Stops a server this supervisor started; leaves an adopted one running. */
  async stop(): Promise<ServeServerState> {
    this.disposeRequested = true;
    this.clearTimers();
    await this.startPromise?.catch(() => undefined);
    if (!this.owned || !this.launched) {
      this.phase = this.phase === "running" ? "running" : "stopped";
      if (this.phase === "running") {
        this.logFn(
          "info",
          `factory: leaving the bd serve endpoint for workspace ${this.options.workspaceId} running; this plugin did not start it`,
        );
      }
      return this.state();
    }
    this.stopping = true;
    this.phase = "stopping";
    try {
      await this.stopLaunched(this.launched);
      this.launched = undefined;
      this.owned = false;
      this.pid = undefined;
      this.phase = "stopped";
      this.healthy = false;
      this.healthCheckedAt = Date.now();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.phase = "failed";
      this.logFn("warn", `factory: bd serve stop failed: ${this.lastError}`);
    } finally {
      this.stopping = false;
    }
    return this.state();
  }

  /** Stops supervision timers without touching the process (tests, reload). */
  dispose(): void {
    this.disposeRequested = true;
    this.clearTimers();
  }

  private async startOnce(): Promise<ServeServerState> {
    this.lastError = undefined;
    this.phase = "starting";

    if (await this.adopt()) {
      if (this.disposeRequested) return this.state();
      this.phase = "running";
      this.runningSince = Date.now();
      this.logFn(
        "info",
        `factory: adopted the running bd serve endpoint for workspace ${this.options.workspaceId} at ${this.baseUrl}`,
      );
      this.startSupervision();
      return this.state();
    }

    if (await this.tcpProbe(this.host, this.port, 500)) {
      throw this.fail(
        new ServeServerError(
          "port_conflict",
          `${this.baseUrl} answers but is not the Beads store for workspace ` +
            `${this.options.workspaceId}; refusing to start a bd serve there`,
        ),
      );
    }

    await this.assertServeSupported();
    if (this.disposeRequested) return this.state();

    let launched: LaunchedServe;
    try {
      launched = this.launcher.launch({
        executable: this.options.bdExecutable,
        args: ["serve", "--addr", formatAuthority(this.host, this.port)],
        cwd: this.options.root,
        logFile: this.logFile,
        ...(this.options.environment ? { environment: this.options.environment } : {}),
      });
    } catch (error) {
      throw this.fail(
        new ServeServerError(
          "start_failed",
          `bd serve could not start for workspace ${this.options.workspaceId}: ` +
            (error instanceof Error ? error.message : String(error)),
        ),
      );
    }
    this.launched = launched;
    this.owned = true;
    if (launched.pid !== undefined) this.pid = launched.pid;
    try {
      await this.awaitReady(launched);
    } catch (error) {
      // A reload may dispose this supervisor while readiness is in flight. Do
      // not kill the process at that point: the replacement runtime will
      // identity-check and adopt it, preserving the stable endpoint.
      if (!this.disposeRequested) {
        await this.stopLaunched(launched, 1_000).catch(() => undefined);
      }
      this.launched = undefined;
      throw error;
    }
    if (this.disposeRequested) return this.state();
    this.phase = "running";
    this.runningSince = Date.now();
    this.attachLaunchSupervision(launched);
    this.startSupervision();
    this.logFn(
      "info",
      `factory: started bd serve for workspace ${this.options.workspaceId} pid=` +
        `${this.pid ?? "unknown"} at ${this.baseUrl}; logs ${this.logFile}`,
    );
    return this.state();
  }

  /** One successful context read whose identity matches this store. */
  private async adopt(): Promise<boolean> {
    const context = await this.readContext(1_000);
    if (!context) return false;
    const beadsDir = typeof context.beads_dir === "string" ? context.beads_dir : undefined;
    if (!beadsDir || resolve(beadsDir) !== resolve(this.beadsDir)) return false;
    this.owned = false;
    this.healthy = true;
    this.healthCheckedAt = Date.now();
    return true;
  }

  private async assertServeSupported(): Promise<void> {
    const result = await this.runner.run(this.options.bdExecutable, ["version"], {
      cwd: this.options.root,
      timeoutMs: 5_000,
      ...(this.options.environment ? { environment: this.options.environment } : {}),
    });
    if (result.spawnError || result.exitCode !== 0) {
      throw this.fail(
        new ServeServerError(
          "serve_unsupported",
          `bd was not found or could not run (${result.spawnError ?? `exit ${String(result.exitCode)}`}); ` +
            "configure the bd executable before enabling store.http.serve",
        ),
      );
    }
    const version = parseVersion(result.stdout) ?? parseVersion(result.stderr);
    if (!version) {
      throw this.fail(
        new ServeServerError("serve_unsupported", "bd did not report a version; bd serve cannot be supervised"),
      );
    }
    if (compareVersions(version, SERVE_MINIMUM_VERSION) < 0) {
      throw this.fail(
        new ServeServerError(
          "serve_unsupported",
          `bd ${version} has no supervised bd serve; upgrade to ${SERVE_MINIMUM_VERSION} or newer`,
        ),
      );
    }
  }

  private async awaitReady(launched: LaunchedServe): Promise<void> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    let delay = 50;
    while (Date.now() < deadline) {
      if (launched.exited) {
        throw this.fail(
          new ServeServerError(
            "start_failed",
            `bd serve exited before becoming ready; see ${this.logFile}`,
          ),
        );
      }
      if (await this.liveness()) {
        const context = await this.readContext(1_000);
        if (context && resolveBeadsDir(context) === resolve(this.beadsDir)) {
          this.healthy = true;
          this.healthCheckedAt = Date.now();
          return;
        }
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
    throw this.fail(
      new ServeServerError(
        "health_timeout",
        `bd serve did not answer ${this.baseUrl}/v0/beads/context for this store within ` +
          `${this.readinessTimeoutMs} ms; see ${this.logFile}`,
      ),
    );
  }

  private async liveness(): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1_000);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/healthz`, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
      });
      await response.body?.cancel().catch(() => undefined);
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  private async readContext(timeoutMs: number): Promise<Record<string, unknown> | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/v0/beads/context`, {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: controller.signal,
      });
      if (!response.ok) return undefined;
      const body = (await response.json()) as unknown;
      if (typeof body !== "object" || body === null || Array.isArray(body)) return undefined;
      const record = body as Record<string, unknown>;
      return typeof record.bd_version === "string" ? record : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private fail(error: ServeServerError): ServeServerError {
    this.phase = "failed";
    this.lastError = error.message;
    return error;
  }

  private attachLaunchSupervision(launched: LaunchedServe): void {
    launched.onExit((code, signal) => {
      if (this.launched !== launched) return;
      this.launched = undefined;
      this.healthy = false;
      this.healthCheckedAt = Date.now();
      if (this.stopping || this.disposeRequested) return;
      this.logFn(
        "warn",
        `factory: bd serve for workspace ${this.options.workspaceId} exited (` +
          `${signal ?? code ?? "unknown"}); reads fall back to the CLI while a restart is scheduled`,
      );
      this.scheduleRestart();
    });
  }

  private startSupervision(): void {
    if (this.disposeRequested || this.supervisionTimer || this.supervisionIntervalMs <= 0) return;
    this.supervisionTimer = setInterval(() => {
      void this.superviseOnce();
    }, this.supervisionIntervalMs);
    this.supervisionTimer.unref?.();
  }

  private async superviseOnce(): Promise<void> {
    if (this.disposeRequested || this.phase !== "running" || this.startPromise) return;
    const health = await this.checkHealth(true);
    if (health.healthy) {
      if (this.restarts > 0 && Date.now() - this.runningSince > 60_000) this.restarts = 0;
      return;
    }
    if (this.disposeRequested || this.phase !== "running" || this.restartTimer) return;
    if (!this.owned) {
      this.reportOutage(
        `The adopted bd serve endpoint for workspace ${this.options.workspaceId} stopped answering; ` +
          "this plugin does not restart a server it did not start. Reads fall back to the CLI.",
      );
      return;
    }
    if (this.launched && !this.launched.exited) {
      this.reportOutage(
        `bd serve pid ${this.pid ?? "unknown"} is still alive but not answering on ${this.baseUrl}; ` +
          "inspect it before restarting",
      );
      return;
    }
    this.scheduleRestart();
  }

  private reportOutage(message: string): void {
    if (this.lastError === message) return;
    this.lastError = message;
    this.logFn("warn", `factory: ${message}`);
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.disposeRequested) return;
    if (this.restarts >= this.backoffMs.length) {
      this.phase = "failed";
      this.lastError =
        `bd serve for workspace ${this.options.workspaceId} failed ${this.restarts} restart attempts; ` +
        "reads stay on the CLI fallback until the endpoint is fixed. Last failure: " +
        (this.lastError ?? "server exited");
      this.logFn("warn", `factory: ${this.lastError}`);
      return;
    }
    const delay = this.backoffMs[this.restarts] ?? 1_000;
    this.restarts += 1;
    this.phase = "starting";
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.start().catch((error: unknown) => {
        this.logFn(
          "warn",
          `factory: bd serve restart attempt ${this.restarts} failed for workspace ` +
            `${this.options.workspaceId}: ${error instanceof Error ? error.message : String(error)}`,
        );
        this.scheduleRestart();
      });
    }, delay);
    this.restartTimer.unref?.();
  }

  private async stopLaunched(launched: LaunchedServe, graceMs = this.killGraceMs): Promise<void> {
    if (launched.exited) return;
    await new Promise<void>((resolvePromise) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolvePromise();
      };
      const killTimer = setTimeout(() => {
        launched.kill("SIGKILL");
        finish();
      }, graceMs);
      killTimer.unref?.();
      launched.onExit(finish);
      launched.kill("SIGTERM");
    });
  }

  private clearTimers(): void {
    if (this.supervisionTimer) clearInterval(this.supervisionTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.supervisionTimer = undefined;
    this.restartTimer = undefined;
  }
}

export interface ServeEndpoint {
  readonly host: string;
  readonly port: number;
}

/** Parses and validates the loopback endpoint the HTTP transport already validated. */
export function parseServeEndpoint(baseUrl: string): ServeEndpoint | { readonly error: string } {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return { error: `${baseUrl} is not a valid absolute URL` };
  }
  if (url.protocol !== "http:") return { error: `${baseUrl} must use http` };
  const rawHost = url.hostname;
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  if (host !== "127.0.0.1" && host !== "::1" && host !== "localhost") {
    return { error: `${baseUrl} must point at a loopback host` };
  }
  const port = Number.parseInt(url.port, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    return { error: `${baseUrl} must carry an explicit port` };
  }
  return { host, port };
}

/** First MAJOR.MINOR.PATCH token in a version banner, without a regex.
 *
 * A manual scan keeps the module free of escaped character classes.
 */
export function parseVersion(text: string): string | undefined {
  for (const raw of text.split(" ")) {
    const token = raw.split("(")[0].split(")")[0];
    const parts = token.split(".");
    if (parts.length !== 3) continue;
    const numeric = parts.every(
      (part) => part.length > 0 && Array.from(part).every((ch) => ch >= "0" && ch <= "9"),
    );
    if (numeric) return parts.join(".");
  }
  return undefined;
}

function formatAuthority(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

function resolveBeadsDir(context: Record<string, unknown>): string | undefined {
  const value = context.beads_dir;
  return typeof value === "string" ? resolve(value) : undefined;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    const timer = setTimeout(resolvePromise, ms);
    timer.unref?.();
  });
}
