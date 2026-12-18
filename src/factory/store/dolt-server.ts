/**
 * Supervised Dolt SQL server lifecycle for one Factory workspace.
 *
 * The plugin owns at most one server per store and delegates the lifecycle
 * bookkeeping to bd whenever that command can manage the store:
 * `bd dolt start|stop|status` already write and read `.beads/dolt-server.pid`,
 * `.beads/dolt-server.port` and `.beads/dolt-server-config.yaml`, so the plugin
 * must not re-implement those files. A directly spawned `dolt sql-server`
 * exists only as a fallback for a store whose data directory is already in
 * server layout but whose bd refuses the delegated command.
 *
 * Safety rules encoded here:
 * - Adopt a healthy server before starting anything, so a gateway restart never
 *   replaces a live server with a second one.
 * - Never kill a process this supervisor did not start.
 * - A port that answers without our pid file is a conflict, not a server.
 * - Health is a cached TCP probe on the known port: no store read and no bd
 *   subprocess, so a snapshot poll cannot queue behind it.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";

/** Pinned Dolt build. */
export const DOLT_PINNED_VERSION = "2.6.0";

/** Files bd owns inside .beads; the supervisor only reads them. */
export const DOLT_STATE_FILES = {
  pid: "dolt-server.pid",
  port: "dolt-server.port",
  config: "dolt-server-config.yaml",
  dataDir: "dolt",
} as const;

/** Config the supervisor generates only for the direct-spawn fallback. */
export const DOLT_FALLBACK_CONFIG = "factory-dolt-server.yaml";
/** Log destination for a directly spawned server. */
export const DOLT_FALLBACK_LOG = "factory-dolt-server.log";

import {
  DEFAULT_DOLT_CONFIG,
  type FactoryDoltConfig,
} from "./dolt-config.ts";
export {
  DEFAULT_DOLT_CONFIG,
  isLoopbackHost,
  readDoltConfig,
  type FactoryDoltConfig,
} from "./dolt-config.ts";
export type DoltServerPhase =
  | "stopped"
  | "starting"
  | "running"
  | "stopping"
  | "failed";

export interface DoltServerState {
  readonly workspaceId: string;
  readonly phase: DoltServerPhase;
  /** True when this supervisor started, and may stop, the live server. */
  readonly owned: boolean;
  readonly host: string;
  readonly executable: string;
  readonly dataDir: string;
  readonly logFile: string;
  readonly restarts: number;
  readonly updatedAt: string;
  readonly port?: number;
  readonly pid?: number;
  readonly version?: string;
  readonly healthy?: boolean;
  readonly healthCheckedAt?: string;
  readonly lastError?: string;
}

export type DoltServerErrorCode =
  | "dolt_missing"
  | "dolt_version_unsupported"
  | "store_not_server_mode"
  | "process_conflict"
  | "port_conflict"
  | "port_unknown"
  | "start_failed"
  | "health_timeout";

export class DoltServerError extends Error {
  constructor(
    readonly code: DoltServerErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "DoltServerError";
  }
}



export interface DoltRunnerResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
  /** Set when the executable could not be spawned at all (for example ENOENT). */
  readonly spawnError?: string;
}

export interface DoltRunnerOptions {
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly maxOutputBytes?: number;
  readonly env?: NodeJS.ProcessEnv;
}

/** One-shot command execution, injectable so tests never need a real binary. */
export interface DoltRunner {
  run(
    executable: string,
    args: readonly string[],
    options: DoltRunnerOptions,
  ): Promise<DoltRunnerResult>;
}

export const spawnDoltRunner: DoltRunner = {
  run(executable, args, options) {
    return new Promise<DoltRunnerResult>((resolve) => {
      let settled = false;
      let stdout = "";
      let stderr = "";
      let outputBytes = 0;
      let overflow = false;
      let timer: NodeJS.Timeout | undefined;
      let killTimer: NodeJS.Timeout | undefined;
      const finish = (result: DoltRunnerResult): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve(result);
      };
      let child: ChildProcess;
      try {
        child = spawn(executable, [...args], {
          cwd: options.cwd,
          env: options.env,
          shell: false,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch (error) {
        finish({ exitCode: null, stdout: "", stderr: "", spawnError: String(error) });
        return;
      }
      child.on("error", (error: NodeJS.ErrnoException) => {
        finish({ exitCode: null, stdout, stderr, spawnError: error.code ?? error.message });
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (options.maxOutputBytes && outputBytes > options.maxOutputBytes) {
          overflow = true;
          child.kill("SIGKILL");
          return;
        }
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        outputBytes += chunk.length;
        if (options.maxOutputBytes && outputBytes > options.maxOutputBytes) {
          overflow = true;
          child.kill("SIGKILL");
          return;
        }
        stderr += chunk.toString("utf8");
      });
      timer = setTimeout(() => {
        child.kill("SIGTERM");
        killTimer = setTimeout(() => child.kill("SIGKILL"), 250);
        killTimer.unref?.();
      }, options.timeoutMs);
      timer.unref?.();
      child.on("close", (code) => {
        finish({
          exitCode: code,
          stdout,
          stderr,
          ...(overflow ? { spawnError: "output budget exceeded" } : {}),
        });
      });
    });
  },
};

/** Cheapest possible liveness signal: one loopback TCP connect. */
export function probeTcpPort(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const socket = connect({ host, port });
    const finish = (alive: boolean): void => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      resolve(alive);
    };
    socket.setTimeout(timeoutMs, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

export interface DoltServerSupervisorOptions {
  readonly workspaceId: string;
  /** Workspace root; the store lives at <root>/.beads. */
  readonly root: string;
  /** bd executable used for the delegated dolt lifecycle commands. */
  readonly bdExecutable: string;
  readonly config: FactoryDoltConfig;
  readonly log?: (level: "info" | "warn", message: string) => void;
  readonly runner?: DoltRunner;
  readonly probe?: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  readonly readinessTimeoutMs?: number;
  readonly healthCacheMs?: number;
  readonly supervisionIntervalMs?: number;
  readonly restartBackoffMs?: readonly number[];
  readonly stableResetMs?: number;
  readonly killGraceMs?: number;
  readonly environment?: NodeJS.ProcessEnv;
}

const DEFAULT_BACKOFF_MS = [250, 500, 1_000, 2_000, 4_000] as const;

export class DoltServerSupervisor {
  private readonly runner: DoltRunner;
  private readonly probe: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  private readonly beadsDir: string;
  private readonly logFn: (level: "info" | "warn", message: string) => void;
  private readonly readinessTimeoutMs: number;
  private readonly healthCacheMs: number;
  private readonly supervisionIntervalMs: number;
  private readonly backoffMs: readonly number[];
  private readonly stableResetMs: number;
  private readonly killGraceMs: number;

  private phase: DoltServerPhase;
  private owned = false;
  private recoverableAdoption = false;
  private pid: number | undefined;
  private port: number | undefined;
  private version: string | undefined;
  private lastError: string | undefined;
  private restarts = 0;
  private healthy: boolean | undefined;
  private healthCheckedAt = 0;
  private runningSince = 0;
  private child: ChildProcess | undefined;
  private supervisionTimer: NodeJS.Timeout | undefined;
  private restartTimer: NodeJS.Timeout | undefined;
  private startPromise: Promise<DoltServerState> | undefined;
  private journalProvisioning: Promise<void> | undefined;
  private stopping = false;
  private disposeRequested = false;

  constructor(private readonly options: DoltServerSupervisorOptions) {
    this.runner = options.runner ?? spawnDoltRunner;
    this.probe = options.probe ?? probeTcpPort;
    this.beadsDir = join(options.root, ".beads");
    this.logFn = options.log ?? (() => undefined);
    this.readinessTimeoutMs = options.readinessTimeoutMs ?? 10_000;
    this.healthCacheMs = options.healthCacheMs ?? 5_000;
    this.supervisionIntervalMs = options.supervisionIntervalMs ?? 15_000;
    this.backoffMs = options.restartBackoffMs ?? DEFAULT_BACKOFF_MS;
    this.stableResetMs = options.stableResetMs ?? 60_000;
    this.killGraceMs = options.killGraceMs ?? 2_000;
    this.phase = "stopped";
  }

  get dataDir(): string {
    return join(this.beadsDir, DOLT_STATE_FILES.dataDir);
  }

  get logFile(): string {
    return join(this.beadsDir, DOLT_FALLBACK_LOG);
  }

  state(): DoltServerState {
    return {
      workspaceId: this.options.workspaceId,
      phase: this.phase,
      owned: this.owned,
      host: this.options.config.host,
      executable: this.options.config.executable,
      dataDir: this.dataDir,
      logFile: this.logFile,
      restarts: this.restarts,
      updatedAt: new Date().toISOString(),
      ...(this.port !== undefined ? { port: this.port } : {}),
      ...(this.pid !== undefined ? { pid: this.pid } : {}),
      ...(this.version !== undefined ? { version: this.version } : {}),
      ...(this.healthy !== undefined ? { healthy: this.healthy } : {}),
      ...(this.healthCheckedAt
        ? { healthCheckedAt: new Date(this.healthCheckedAt).toISOString() }
        : {}),
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /**
   * Starts or adopts the workspace server. Concurrent callers share one
   * attempt, so a poll and a lifecycle hook cannot fork two servers.
   */
  async start(): Promise<DoltServerState> {
    if (this.startPromise) return this.startPromise;
    if (this.disposeRequested || this.restartTimer || this.phase === "running") return this.state();
    this.startPromise = this.startOnce().finally(() => {
      this.startPromise = undefined;
    });
    return this.startPromise;
  }

  /** Joins startup already initiated by the plugin; never starts a server. */
  async waitForStart(): Promise<void> {
    await this.startPromise?.catch(() => undefined);
  }

  /** Cached health. Never spawns bd and never reads the store. */
  async checkHealth(force = false): Promise<{ healthy: boolean; port?: number }> {
    const now = Date.now();
    if (!force && this.healthy !== undefined && now - this.healthCheckedAt < this.healthCacheMs) {
      return { healthy: this.healthy, ...(this.port !== undefined ? { port: this.port } : {}) };
    }
    const port = this.port ?? this.readPortFile() ?? this.options.config.port;
    const healthy =
      port !== undefined ? await this.probe(this.options.config.host, port, 500) : false;
    if (port !== undefined) this.port = port;
    this.healthy = healthy;
    this.healthCheckedAt = now;
    return { healthy, ...(this.port !== undefined ? { port: this.port } : {}) };
  }

  /** Stops a server this supervisor started; leaves an adopted one running. */
  async stop(): Promise<DoltServerState> {
    this.disposeRequested = true;
    this.clearTimers();
    await this.startPromise?.catch(() => undefined);
    if (!this.owned) {
      if (this.phase === "running") {
        this.logFn(
          "info",
          "factory: leaving the Dolt server for workspace " +
            this.options.workspaceId +
            " running; this plugin did not start it",
        );
      }
      this.phase = this.phase === "running" ? "running" : "stopped";
      return this.state();
    }
    this.stopping = true;
    this.phase = "stopping";
    try {
      if (this.child) {
        await this.stopChild(this.child);
        this.child = undefined;
      } else {
        await this.stopViaBd();
      }
      this.phase = "stopped";
      this.owned = false;
      this.pid = undefined;
      this.healthy = false;
      this.healthCheckedAt = Date.now();
    } catch (error) {
      this.lastError = error instanceof Error ? error.message : String(error);
      this.phase = "failed";
      this.logFn("warn", "factory: Dolt server stop failed: " + this.lastError);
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

  private async startOnce(): Promise<DoltServerState> {
    this.lastError = undefined;
    this.phase = "starting";

    const adopted = await this.adoptHealthy();
    if (adopted) {
      this.phase = "running";
      this.runningSince = Date.now();
      this.logFn(
        "info",
        "factory: adopted the running Dolt server for workspace " +
          this.options.workspaceId +
          " pid=" +
          adopted.pid +
          " port=" +
          adopted.port,
      );
      this.startSupervision();
      void this.ensureEventsJournal();
      return this.state();
    }

    const livePid = this.readPidFile();
    if (livePid !== undefined && isProcessAlive(livePid)) {
      throw this.fail(new DoltServerError(
        "process_conflict",
        `Dolt PID ${livePid} is still alive but not reachable; inspect the process before restarting it`,
      ));
    }

    const resolved = await this.resolveExecutable();
    if ("error" in resolved) {
      this.phase = "failed";
      this.lastError = resolved.error.message;
      throw resolved.error;
    }
    this.version = resolved.version;

    // bd start reports the port it used, so an unconfigured port is not an
    // error until every discovery path has failed.
    const knownPort =
      this.options.config.port ?? this.readPortFile() ?? (await this.readBdStatusPort());
    if (knownPort !== undefined) {
      this.port = knownPort;
      if (await this.probe(this.options.config.host, knownPort, 500)) {
        throw this.fail(
          new DoltServerError(
            "port_conflict",
            "Port " +
              knownPort +
              " on " +
              this.options.config.host +
              " already answers, but this workspace has no adoptable Dolt server; " +
              "refusing to start a second one",
          ),
        );
      }
    }

    const delegated = await this.startViaBd();
    if (delegated.ok) {
      // A stopped bd store can report port 0. Treat it as absent and prefer the
      // port bd persisted while starting before considering the in-memory
      // value, which may have come from an earlier status response.
      const port = delegated.port ?? this.readPortFile() ?? this.port;
      if (port === undefined) {
        throw this.fail(
          new DoltServerError(
            "port_unknown",
            "bd started a server but reported no port and store.dolt.port is unset",
          ),
        );
      }
      this.owned = true;
      this.pid = delegated.pid ?? this.readPidFile();
      this.recoverableAdoption = false;
      this.port = port;
      await this.awaitHealthy(port);
      this.phase = "running";
      this.runningSince = Date.now();
      this.startSupervision();
      void this.ensureEventsJournal();
      this.logFn(
        "info",
        "factory: started the Dolt " +
          this.version +
          " server for workspace " +
          this.options.workspaceId +
          " pid=" +
          (this.pid ?? "unknown") +
          " port=" +
          this.port +
          " via bd dolt start",
      );
      return this.state();
    }
    if (!delegated.fallbackAllowed || this.recoverableAdoption) {
      this.phase = "failed";
      this.lastError = delegated.message;
      throw new DoltServerError("start_failed", delegated.message);
    }

    // bd cannot manage this store. Spawn directly only when the data directory
    // is already in server layout, so an embedded store is never mutated.
    if (!existsSync(this.dataDir)) {
      throw this.fail(
        new DoltServerError(
          "store_not_server_mode",
          "The store is not in Dolt server layout: " +
            this.dataDir +
            " does not exist; migrate the store to Dolt server mode first",
        ),
      );
    }

    if (this.port === undefined) {
      throw this.fail(
        new DoltServerError(
          "port_unknown",
          "No Dolt server port is configured and bd reports none; set store.dolt.port",
        ),
      );
    }
    const port = this.port;
    const child = this.spawnServer(port);
    this.child = child;
    this.owned = true;
    this.pid = child.pid;
    await this.awaitHealthy(port, child);
    this.phase = "running";
    this.runningSince = Date.now();
    this.attachChildSupervision(child);
    this.startSupervision();
    this.logFn(
      "info",
      "factory: started the Dolt " +
        this.version +
        " server for workspace " +
        this.options.workspaceId +
        " pid=" +
        (this.pid ?? "unknown") +
        " port=" +
        port +
        " with dolt sql-server; logs " +
        this.logFile,
    );
    return this.state();
  }

  private fail(error: DoltServerError): DoltServerError {
    this.phase = "failed";
    this.lastError = error.message;
    return error;
  }

  private async adoptHealthy(): Promise<{ pid: number; port: number } | undefined> {
    const pid = this.readPidFile();
    const port = this.readPortFile() ?? this.options.config.port;
    if (pid === undefined || port === undefined) return undefined;
    if (!isProcessAlive(pid)) {
      this.logFn(
        "info",
        "factory: stale Dolt pid file for workspace " +
          this.options.workspaceId +
          " (pid " +
          pid +
          "); starting a server",
      );
      return undefined;
    }
    if (!(await this.probe(this.options.config.host, port, 500))) return undefined;
    this.pid = pid;
    this.recoverableAdoption =
      (this.options.config.port === undefined || this.options.config.port === port) &&
      existsSync(this.dataDir) &&
      usesWorkspaceServerConfig(pid, join(this.beadsDir, DOLT_STATE_FILES.config));
    this.port = port;
    this.owned = false;
    this.healthy = true;
    this.healthCheckedAt = Date.now();
    return { pid, port };
  }

  private async resolveExecutable(): Promise<{ version: string } | { error: DoltServerError }> {
    const executable = this.options.config.executable;
    const result = await this.runner.run(executable, ["version"], {
      cwd: this.options.root,
      timeoutMs: 5_000,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    if (result.spawnError || result.exitCode !== 0) {
      return {
        error: new DoltServerError(
          "dolt_missing",
          "Dolt executable \"" +
            executable +
            "\" was not found or could not run (" +
            (result.spawnError ?? describeExit(result)) +
            "); install Dolt " +
            DOLT_PINNED_VERSION +
            " or set store.dolt.executable to its absolute path",
        ),
      };
    }
    const version = parseDoltVersion(result.stdout) ?? parseDoltVersion(result.stderr);
    if (!version) {
      return {
        error: new DoltServerError(
          "dolt_missing",
          "Dolt executable \"" +
            executable +
            "\" did not report a version; install Dolt " +
            DOLT_PINNED_VERSION +
            " or set store.dolt.executable",
        ),
      };
    }
    if (compareVersions(version, DOLT_PINNED_VERSION) < 0) {
      return {
        error: new DoltServerError(
          "dolt_version_unsupported",
          "Dolt " +
            version +
            " (\"" +
            executable +
            "\") is older than the required " +
            DOLT_PINNED_VERSION +
            "; upgrade the Dolt binary (installing it remains an operator step)",
        ),
      };
    }
    return { version };
  }

  private async readBdStatusPort(): Promise<number | undefined> {
    const result = await this.runner.run(this.options.bdExecutable, ["dolt", "status", "--json"], {
      cwd: this.options.root,
      timeoutMs: 10_000,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    if (result.exitCode !== 0) return undefined;
    const parsed = parseJson(result.stdout);
    if (!isRecord(parsed)) return undefined;
    return portField(parsed, "port") ?? portField(asRecord(parsed.server), "port");
  }

  /**
   * Enables the durable events journal as part of server provisioning.
   *
   * The server store has no watchable engine directory, so the journal is the
   * only change source; `bd serve` reads its flag at startup, which is why the log
   * line names the restart. A failure is a warning, never a failed start: the
   * store is usable and the 30 s snapshot poll still refreshes the board.
   */
  private async ensureEventsJournal(): Promise<void> {
    if (this.journalProvisioning !== undefined) return;
    const workspaceId = this.options.workspaceId;
    const runOptions = {
      cwd: this.options.root,
      timeoutMs: 15_000,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    };
    this.journalProvisioning = (async () => {
      const current = await this.runner.run(
        this.options.bdExecutable,
        ["config", "get", "events-journal"],
        runOptions,
      );
      const value = current.stdout.trim().toLowerCase();
      if (current.exitCode === 0 && (value === "true" || value === "1")) return;
      const set = await this.runner.run(
        this.options.bdExecutable,
        ["config", "set", "events-journal", "true"],
        runOptions,
      );
      if (set.exitCode !== 0) {
        this.logFn(
          "warn",
          "factory: could not enable the events journal for workspace " +
            workspaceId +
            ": " +
            (set.stderr.trim() || "bd config set events-journal true failed"),
        );
        return;
      }
      this.logFn(
        "info",
        "factory: enabled the durable events journal for workspace " +
          workspaceId +
          "; restart bd serve to expose the change stream",
      );
    })()
      .catch((error: unknown) => {
        this.logFn(
          "warn",
          "factory: could not enable the events journal for workspace " +
            workspaceId +
            ": " +
            (error instanceof Error ? error.message : String(error)),
        );
      })
      .finally(() => {
        this.journalProvisioning = undefined;
      });
    await this.journalProvisioning;
  }

  private async startViaBd(): Promise<
    | { readonly ok: true; readonly pid?: number; readonly port?: number }
    | { readonly ok: false; readonly fallbackAllowed: boolean; readonly message: string }
  > {
    const command = this.options.bdExecutable + " dolt start --json";
    const result = await this.runner.run(this.options.bdExecutable, ["dolt", "start", "--json"], {
      cwd: this.options.root,
      timeoutMs: 30_000,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    if (result.exitCode === 0) {
      const parsed = parseJson(result.stdout);
      const record = isRecord(parsed) ? parsed : {};
      const server = asRecord(record.server);
      const pid = numberField(record, "pid") ?? numberField(server, "pid");
      const port = portField(record, "port") ?? portField(server, "port");
      return { ok: true, ...(pid !== undefined ? { pid } : {}), ...(port !== undefined ? { port } : {}) };
    }
    const detail =
      command +
      " exited " +
      describeExit(result) +
      ": " +
      tail(result.stderr || result.stdout);
    if (/not supported in embedded mode/i.test(result.stderr + "\n" + result.stdout)) {
      return { ok: false, fallbackAllowed: true, message: detail };
    }
    return { ok: false, fallbackAllowed: false, message: detail };
  }

  private spawnServer(port: number): ChildProcess {
    mkdirSync(this.beadsDir, { recursive: true });
    const configPath = join(this.beadsDir, DOLT_FALLBACK_CONFIG);
    writeFileSync(
      configPath,
      [
        "log_level: info",
        "user: root",
        "listener:",
        "  host: " + this.options.config.host,
        "  port: " + port,
        "behavior:",
        "  read_only: false",
        "",
      ].join("\n"),
    );
    const fd = openSync(this.logFile, "a");
    try {
      const child = spawn(
        this.options.config.executable,
        [
          "sql-server",
          "--config",
          configPath,
          "--data-dir",
          this.dataDir,
          "--host",
          this.options.config.host,
          "--port",
          String(port),
        ],
        {
          cwd: this.options.root,
          env: this.options.environment,
          shell: false,
          stdio: ["ignore", fd, fd],
        },
      );
      child.on("error", (error) => {
        this.lastError = error.message;
        this.logFn(
          "warn",
          "factory: dolt sql-server could not start for workspace " +
            this.options.workspaceId +
            ": " +
            error.message,
        );
      });
      return child;
    } finally {
      closeSync(fd);
    }
  }

  private attachChildSupervision(child: ChildProcess): void {
    child.once("exit", (code, signal) => {
      if (this.child !== child) return;
      this.child = undefined;
      this.healthy = false;
      this.healthCheckedAt = Date.now();
      if (this.stopping || this.disposeRequested) return;
      this.logFn(
        "warn",
        "factory: the Dolt server for workspace " +
          this.options.workspaceId +
          " exited (" +
          (signal ?? code ?? "unknown") +
          "); scheduling a restart",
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
      this.lastError = undefined;
      if (this.restarts > 0 && Date.now() - this.runningSince > this.stableResetMs) {
        this.restarts = 0;
      }
      return;
    }
    if (this.disposeRequested || this.phase !== "running" || this.restartTimer) return;
    const pid = this.pid;
    if ((!this.owned && !this.recoverableAdoption) || pid === undefined) {
      this.reportOutage("Cannot verify local Dolt process ownership; inspect the configured server");
      return;
    }
    if (isProcessAlive(pid)) {
      this.reportOutage(`Dolt PID ${pid} is still alive but not reachable; inspect it before restarting`);
      return;
    }
    this.logFn(
      "warn",
      "factory: the Dolt server for workspace " +
        this.options.workspaceId +
        " stopped answering; restarting",
    );
    this.scheduleRestart();
  }

  private reportOutage(message: string): void {
    if (this.lastError === message) return;
    this.lastError = message;
    this.logFn("warn", "factory: " + message);
  }

  private scheduleRestart(): void {
    if (this.restartTimer || this.disposeRequested) return;
    if (this.restarts >= this.backoffMs.length) {
      this.phase = "failed";
      this.lastError =
        "The Dolt server for workspace " +
        this.options.workspaceId +
        " failed " +
        this.restarts +
        " restart attempts; inspect the Dolt server logs before restarting. Last failure: " +
        (this.lastError ?? "server exited");
      this.logFn("warn", "factory: " + this.lastError);
      return;
    }
    const delay = this.backoffMs[this.restarts] ?? 1_000;
    this.restarts += 1;
    this.phase = "starting";
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      void this.restartOnce();
    }, delay);
    this.restartTimer.unref?.();
  }

  private async restartOnce(): Promise<void> {
    if (this.disposeRequested) return;
    try {
      await this.start();
    } catch (error) {
      this.logFn(
        "warn",
        "factory: Dolt server restart attempt " +
          this.restarts +
          " failed for workspace " +
          this.options.workspaceId +
          ": " +
          (error instanceof Error ? error.message : String(error)),
      );
      this.scheduleRestart();
    }
  }

  private async awaitHealthy(port: number, child?: ChildProcess): Promise<void> {
    const deadline = Date.now() + this.readinessTimeoutMs;
    let delay = 50;
    while (Date.now() < deadline) {
      if (child && child.exitCode !== null) {
        throw this.fail(
          new DoltServerError(
            "start_failed",
            "dolt sql-server exited with " +
              child.exitCode +
              " before becoming healthy; see " +
              this.logFile,
          ),
        );
      }
      if (await this.probe(this.options.config.host, port, 500)) {
        this.healthy = true;
        this.healthCheckedAt = Date.now();
        return;
      }
      await sleep(delay);
      delay = Math.min(delay * 2, 500);
    }
    if (child) {
      await this.stopChild(child);
      this.child = undefined;
    }
    throw this.fail(
      new DoltServerError(
        "health_timeout",
        "The Dolt server did not answer on " +
          this.options.config.host +
          ":" +
          port +
          " within " +
          this.readinessTimeoutMs +
          " ms; see " +
          this.logFile,
      ),
    );
  }

  private async stopViaBd(): Promise<void> {
    const result = await this.runner.run(this.options.bdExecutable, ["dolt", "stop", "--json"], {
      cwd: this.options.root,
      timeoutMs: 30_000,
      ...(this.options.environment ? { env: this.options.environment } : {}),
    });
    if (result.exitCode !== 0) {
      throw new Error(
        this.options.bdExecutable +
          " dolt stop --json exited " +
          describeExit(result) +
          ": " +
          tail(result.stderr || result.stdout),
      );
    }
  }

  private async stopChild(child: ChildProcess): Promise<void> {
    if (child.exitCode !== null) return;
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        child.kill("SIGKILL");
        finish();
      }, this.killGraceMs);
      killTimer.unref?.();
      child.once("exit", finish);
      child.kill("SIGTERM");
    });
  }

  private clearTimers(): void {
    if (this.supervisionTimer) clearInterval(this.supervisionTimer);
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.supervisionTimer = undefined;
    this.restartTimer = undefined;
  }

  private readPidFile(): number | undefined {
    const value = readTrimmed(join(this.beadsDir, DOLT_STATE_FILES.pid));
    if (!value) return undefined;
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 1 ? parsed : undefined;
  }

  private readPortFile(): number | undefined {
    const value = readTrimmed(join(this.beadsDir, DOLT_STATE_FILES.port));
    if (!value) return undefined;
    const parsed = Number.parseInt(value, 10);
    return Number.isInteger(parsed) && parsed > 0 && parsed <= 65_535 ? parsed : undefined;
  }
}

export function parseDoltVersion(text: string): string | undefined {
  const match = /\bdolt\s+version\s+v?(\d+)\.(\d+)\.(\d+)/i.exec(text);
  return match ? match[1] + "." + match[2] + "." + match[3] : undefined;
}

export function compareVersions(left: string, right: string): number {
  const a = left.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const b = right.split(".").map((part) => Number.parseInt(part, 10) || 0);
  for (let index = 0; index < 3; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

// A PID file and a listening socket alone do not distinguish an externally
// managed endpoint from a process launched with this store's bd config.
function usesWorkspaceServerConfig(pid: number, configPath: string): boolean {
  try {
    const [executable, command, flag, path] = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0");
    return executable?.split("/").at(-1) === "dolt" &&
      command === "sql-server" && flag === "--config" && path === configPath;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readTrimmed(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8").trim() || undefined;
  } catch {
    return undefined;
  }
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {};
}

function numberField(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isInteger(value) ? value : undefined;
}

function portField(record: Record<string, unknown>, key: string): number | undefined {
  const value = numberField(record, key);
  return value !== undefined && value > 0 && value <= 65_535 ? value : undefined;
}

function describeExit(result: DoltRunnerResult): string {
  if (result.spawnError) return "spawn error " + result.spawnError;
  return result.exitCode === null ? "an exit by signal" : "status " + result.exitCode;
}

function tail(text: string, limit = 300): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  return trimmed.length > limit ? "..." + trimmed.slice(-limit) : trimmed;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
