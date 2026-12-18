import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type AddressInfo, connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { retainIntegrationFailure } from "./integration-artifacts.test-support.ts";

const PACKAGE_ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const MAX_LOG_BYTES = 512 * 1024;
const DEFAULT_STARTUP_TIMEOUT_MS = 90_000;
const DEFAULT_STOP_TIMEOUT_MS = 30_000;

interface ArtifactFile {
  readonly path: string;
  readonly sha256: string;
}

interface FactoryArtifact {
  readonly revision: string;
  readonly files: {
    readonly backend: ArtifactFile;
    readonly controlUi: readonly ArtifactFile[];
    readonly manifest: ArtifactFile;
  };
}

export interface OpenClawFactoryBootstrapOptions {
  readonly packageRoot?: string;
  /** Existing ephemeral root owned by a higher-level fixture. */
  readonly rootDir?: string;
  readonly startupTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly workspaceRoots?: Readonly<Record<string, string>>;
  readonly factoryConfig?: Readonly<Record<string, unknown>>;
  readonly modelsConfig?: Readonly<Record<string, unknown>>;
  readonly agentsConfig?: Readonly<Record<string, unknown>>;
  readonly captureFailureArtifacts?: boolean;
  readonly reloadMode?: "hybrid" | "off";
  /** Explicit test-owned environment values passed to the isolated Gateway. */
  readonly gatewayEnvironment?: Readonly<Record<string, string>>;
}

export interface OpenClawGatewayCallResult {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: unknown;
}

export interface OpenClawFactoryFixture {
  readonly rootDir: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly port: number;
  readonly baseUrl: string;
  readonly artifact: FactoryArtifact;
  readonly packageRoot: string;
  readonly pluginRoot: string;
  processId(): number | undefined;
  logs(): string;
  controlUiUrl(path?: string): string;
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  readControlUiAsset(url: string): Promise<Buffer>;
  restart(): Promise<void>;
  close(input?: { readonly failure?: unknown }): Promise<void>;
}

export class OpenClawBootstrapError extends Error {
  constructor(
    message: string,
    readonly port: number,
    readonly rootDir: string,
    readonly diagnostics: string,
  ) {
    super(`${message}\n${diagnostics}`);
    this.name = "OpenClawBootstrapError";
  }
}

export function assertEphemeralFixturePaths(input: {
  readonly rootDir: string;
  readonly stateDir: string;
  readonly configPath: string;
  readonly workspaceRoots?: Readonly<Record<string, string>>;
  readonly prohibitedRoots?: readonly string[];
}): void {
  const rootDir = realpathSync(resolve(input.rootDir));
  const stateDir = resolve(input.stateDir);
  const configPath = resolve(input.configPath);
  const tempRoot = ephemeralTempRoot();
  const relativeToTemp = relative(tempRoot, rootDir);
  if (!relativeToTemp || relativeToTemp.startsWith("..") || isAbsolute(relativeToTemp)) {
    throw new Error(`Ephemeral bootstrap root is not inside the system temporary directory: ${rootDir}`);
  }
  if (!isInside(rootDir, stateDir) || !isInside(rootDir, configPath)) {
    throw new Error("Ephemeral OpenClaw state and config must remain inside the allocated root");
  }
  for (const workspaceRoot of Object.values(input.workspaceRoots ?? {})) {
    const resolved = realpathSync(resolve(workspaceRoot));
    if (!isInside(rootDir, resolved)) {
      throw new Error(`Factory workspace resolves outside the ephemeral root: ${resolved}`);
    }
  }
  for (const prohibited of input.prohibitedRoots ?? productionStateRoots()) {
    if (!prohibited) continue;
    const canonical = realpathSyncSafe(resolve(prohibited));
    if (canonical === rootDir || isInside(canonical, rootDir)) {
      throw new Error(`Ephemeral bootstrap would reuse production state: ${canonical}`);
    }
  }
}

export async function startOpenClawFactoryBootstrap(
  options: OpenClawFactoryBootstrapOptions = {},
): Promise<OpenClawFactoryFixture> {
  const packageRoot = realpathSync(options.packageRoot ?? PACKAGE_ROOT);
  const ownsRoot = options.rootDir === undefined;
  const rootDir = options.rootDir
    ? realpathSync(resolve(options.rootDir))
    : await allocateRoot();
  const stateDir = join(rootDir, "state");
  const configPath = join(rootDir, "openclaw.json");
  const homeDir = join(rootDir, "home");
  const workspaceDir = join(rootDir, "workspace");
  const logPath = join(rootDir, "gateway.log");
  const port = await allocateLoopbackPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = randomBytes(24).toString("hex");
  let child: ChildProcess | undefined;
  let log = "";

  try {
    const artifact = readArtifact(packageRoot);
    const workspaceRoots = options.workspaceRoots ?? {};
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(homeDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    assertEphemeralFixturePaths({ rootDir, stateDir, configPath, workspaceRoots });
    const pluginRoot = stageFactoryPackage(packageRoot, rootDir);
    stageFactorySkill(pluginRoot, stateDir);
    writeFileSync(
      configPath,
      JSON.stringify({
        gateway: {
          mode: "local",
          bind: "loopback",
          port,
          auth: { mode: "token", token },
          reload: { mode: options.reloadMode ?? "off" },
          controlUi: {
            enabled: true,
            experimental: { customPlugins: true },
          },
          terminal: { enabled: false },
        },
        ...(options.modelsConfig ? { models: options.modelsConfig } : {}),
        plugins: {
          enabled: true,
          allow: ["factory"],
          deny: [],
          slots: { memory: "none" },
          load: { paths: [pluginRoot] },
          entries: {
            factory: {
              enabled: true,
              config: {
                ...(options.factoryConfig ?? {}),
                workspaces: workspaceRoots,
                store: { transport: "cli" },
                scheduler: options.factoryConfig?.scheduler ?? { enabled: false },
                watch: { enabled: false },
              },
            },
          },
        },
        cron: { enabled: true },
        agents: options.agentsConfig ?? { defaults: { workspace: workspaceDir } },
      }, null, 2),
      { mode: 0o600 },
    );

    const cliPath = join(packageRoot, "node_modules", "openclaw", "openclaw.mjs");
    if (!existsSync(cliPath)) throw new Error(`OpenClaw CLI is missing: ${cliPath}`);
    const environment = isolatedEnvironment(
      rootDir,
      stateDir,
      configPath,
      homeDir,
      workspaceDir,
      options.gatewayEnvironment,
    );
    const launchGateway = (): ChildProcess => spawn(process.execPath, [
      cliPath, "gateway", "run", "--allow-unconfigured", "--port", String(port),
    ], {
      cwd: packageRoot,
      env: environment,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    const startGateway = async (): Promise<void> => {
      // A restart must not satisfy readiness from the previous generation's
      // retained log. Wait for the exact new process to load the tested plugin.
      log = "";
      child = launchGateway();
      child.stdout?.on("data", captureLog);
      child.stderr?.on("data", captureLog);
      await waitForReadiness(
        () => child?.exitCode,
        () => log,
        artifact.revision,
        startupTimeoutMs,
      );
    };
    await startGateway();

    let closed = false;
    const fixture: OpenClawFactoryFixture = {
      rootDir,
      stateDir,
      configPath,
      port,
      baseUrl,
      artifact,
      packageRoot,
      pluginRoot,
      processId: () => child?.pid,
      logs: () => log,
      controlUiUrl(path = "/") {
        const url = new URL(path, baseUrl);
        url.hash = new URLSearchParams({ token }).toString();
        return url.href;
      },
      async call(method, params = {}) {
        const response = await runOpenClawCommand({
          cliPath,
          environment,
          args: [
            "gateway", "call", method,
            "--url", `ws://127.0.0.1:${port}`,
            "--token", token,
            "--params", JSON.stringify(params),
            "--json",
            "--timeout", String(60_000),
          ],
        });
        const parsed = JSON.parse(response) as OpenClawGatewayCallResult & Record<string, unknown>;
        if (parsed.ok === false) {
          throw new Error(`Gateway method ${method} failed: ${JSON.stringify(parsed.error ?? parsed)}`);
        }
        return parsed.result ?? parsed;
      },
      async readControlUiAsset(url) {
        const response = await fetch(new URL(url, `http://127.0.0.1:${port}`), {
          headers: { authorization: `Bearer ${token}` },
        });
        if (!response.ok) {
          throw new Error(`Control UI asset request failed (${response.status}): ${url}`);
        }
        return Buffer.from(await response.arrayBuffer());
      },
      async restart() {
        if (closed) throw new Error("Cannot restart a closed OpenClaw fixture");
        await stopOwnedProcess(child, options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
        await assertPortReleased(port);
        await startGateway();
      },
      async close(input = {}) {
        if (closed) return;
        closed = true;
        let artifactError: unknown;
        if (input.failure !== undefined || process.env.FACTORY_INTEGRATION_DEBUG === "1") {
          try {
            await retainIntegrationFailure({
              artifactName: "openclaw-runtime",
              failure: input.failure,
              outcome: input.failure === undefined ? "debug" : "failure",
              diagnostics: { gatewayLog: log, port },
            });
          } catch (error) {
            artifactError = error;
          }
        }
        await stopOwnedProcess(child, options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
        await assertPortReleased(port);
        await stopBootstrapDoltServer({ configPath, stateDir, environment });
        if (ownsRoot) rmSync(rootDir, { recursive: true, force: true });
        if (artifactError) throw artifactError;
      },
    };
    return fixture;

    function captureLog(chunk: Buffer): void {
      const text = chunk.toString("utf8");
      log = (log + text).slice(-MAX_LOG_BYTES);
      writeFileSync(logPath, log, "utf8");
    }
  } catch (error) {
    try {
      if (child) await stopOwnedProcess(child, options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS);
    } catch (cleanupError) {
      log += `\nProcess cleanup failed: ${errorText(cleanupError)}`;
    }
    try {
      await stopBootstrapDoltServer({ configPath, stateDir, environment });
    } catch (cleanupError) {
      log += `\nBootstrap Dolt cleanup failed: ${errorText(cleanupError)}`;
    }
    try {
      await assertPortReleased(port);
    } catch (portError) {
      log += `\nPort cleanup failed: ${errorText(portError)}`;
    }
    if (ownsRoot) rmSync(rootDir, { recursive: true, force: true });
    if (options.captureFailureArtifacts !== false) {
      try {
        await retainIntegrationFailure({
          artifactName: "openclaw-bootstrap",
          failure: error,
          diagnostics: { gatewayLog: log, port, rootCreated: !ownsRoot },
        });
      } catch (artifactError) {
        log += `\nFailure artifact capture failed: ${errorText(artifactError)}`;
      }
    }
    if (error instanceof OpenClawBootstrapError) throw error;
    throw new OpenClawBootstrapError(
      `OpenClaw Factory bootstrap failed: ${errorText(error)}`,
      port,
      rootDir,
      log || "No Gateway diagnostics were captured.",
    );
  }
}

function productionStateRoots(): readonly string[] {
  return [
    process.env.OPENCLAW_STATE_DIR,
    process.env.OPENCLAW_HOME,
    join(process.env.HOME ?? process.cwd(), ".openclaw"),
  ].filter((value): value is string => Boolean(value));
}

async function stopBootstrapDoltServer(input: {
  readonly configPath: string;
  readonly stateDir: string;
  readonly environment: NodeJS.ProcessEnv;
}): Promise<void> {
  if (!existsSync(input.configPath)) return;
  const config = JSON.parse(readFileSync(input.configPath, "utf8")) as {
    plugins?: {
      entries?: {
        factory?: {
          config?: {
            executable?: unknown;
            workspaces?: unknown;
          };
        };
      };
    };
  };
  const factory = config.plugins?.entries?.factory?.config;
  const workspaces = factory?.workspaces;
  if (typeof workspaces !== "object" || workspaces === null || Array.isArray(workspaces)) return;
  const root = (workspaces as Record<string, unknown>).default;
  const expected = join(input.stateDir, "plugins", "factory", "stores", "default");
  if (typeof root !== "string" || resolve(root) !== resolve(expected) || !existsSync(root)) return;
  const executable = typeof factory?.executable === "string" && factory.executable.trim()
    ? factory.executable.trim()
    : "bd";
  const stopWithExecutable = (command: string): Promise<void> => new Promise<void>((resolve, reject) => {
    const child = spawn(command, ["-C", root, "dolt", "stop"], {
      cwd: root,
      env: input.environment,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Bootstrap Dolt cleanup timed out"));
    }, 15_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (code === 0 || stderr.includes("dolt server is not running")) resolve();
      else reject(new Error(`Bootstrap Dolt cleanup exited ${code}: ${stderr}`));
    });
  });
  await stopWithExecutable(executable).catch(async (error) => {
    if (executable === "bd" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await stopWithExecutable("bd");
  });
}

function isolatedEnvironment(
  rootDir: string,
  stateDir: string,
  configPath: string,
  homeDir: string,
  workspaceDir: string,
  additions: Readonly<Record<string, string>> = {},
): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH", "LANG", "LC_ALL", "TZ", "SYSTEMROOT", "WINDIR", "PATHEXT", "COMSPEC",
  ]) {
    const value = process.env[key];
    if (value) environment[key] = value;
  }
  environment.HOME = homeDir;
  environment.USERPROFILE = homeDir;
  environment.XDG_CONFIG_HOME = join(rootDir, "xdg", "config");
  environment.XDG_CACHE_HOME = join(rootDir, "xdg", "cache");
  environment.XDG_STATE_HOME = join(rootDir, "xdg", "state");
  environment.TMPDIR = ephemeralTempRoot();
  environment.OPENCLAW_CLI = "1";
  environment.OPENCLAW_PATH_BOOTSTRAPPED = "1";
  environment.OPENCLAW_HOME = homeDir;
  environment.OPENCLAW_STATE_DIR = stateDir;
  environment.OPENCLAW_CONFIG_PATH = configPath;
  environment.OPENCLAW_WORKSPACE_DIR = workspaceDir;
  for (const [key, value] of Object.entries(additions)) {
    if (/^(?:HOME|USERPROFILE|OPENCLAW_|XDG_|TMPDIR$)/u.test(key)) {
      throw new Error(`Gateway environment override is not isolated: ${key}`);
    }
    environment[key] = value;
  }
  return environment;
}

function stageFactorySkill(packageRoot: string, stateDir: string): void {
  const source = join(packageRoot, "skills", "factory");
  const target = join(stateDir, "plugin-skills", "factory");
  cpSync(source, target, { recursive: true, errorOnExist: true, force: false });
}

function stageFactoryPackage(packageRoot: string, rootDir: string): string {
  const pluginRoot = join(rootDir, "plugin");
  mkdirSync(pluginRoot, { recursive: true });
  for (const entry of ["assets", "dist", "skills"]) {
    cpSync(join(packageRoot, entry), join(pluginRoot, entry), {
      recursive: true,
      errorOnExist: true,
      force: false,
      dereference: false,
    });
  }
  for (const entry of ["package.json", "openclaw.plugin.json"]) {
    cpSync(join(packageRoot, entry), join(pluginRoot, entry), {
      errorOnExist: true,
      force: false,
    });
  }

  // Link the locked runtime dependencies into the immutable fixture snapshot;
  // all tested plugin inputs remain ordinary copied files, so later checkout
  // source/build writes cannot invalidate the plugin-generation capture.
  const nodeModules = join(pluginRoot, "node_modules");
  mkdirSync(nodeModules, { recursive: true });
  for (const dependency of ["openclaw", "handlebars"]) {
    symlinkSync(
      join(packageRoot, "node_modules", dependency),
      join(nodeModules, dependency),
      "dir",
    );
  }
  return realpathSync(pluginRoot);
}

function readArtifact(packageRoot: string): FactoryArtifact {
  const value = JSON.parse(readFileSync(join(packageRoot, "dist", "factory-artifact.json"), "utf8"));
  if (
    typeof value !== "object" || value === null || typeof value.revision !== "string" ||
    typeof value.files?.backend?.path !== "string" ||
    typeof value.files?.manifest?.path !== "string" ||
    !Array.isArray(value.files?.controlUi) || value.files.controlUi.length === 0
  ) throw new Error("Factory artifact metadata is missing or invalid; run npm run plugin:build first");
  for (const file of [value.files.backend, value.files.manifest, ...value.files.controlUi]) {
    const bytes = readFileSync(join(packageRoot, file.path));
    const actual = createHash("sha256").update(bytes).digest("hex");
    if (actual !== file.sha256) throw new Error(`Factory artifact hash mismatch: ${file.path}`);
  }
  return value as FactoryArtifact;
}

async function waitForReadiness(
  exitCode: () => number | null | undefined,
  logs: () => string,
  revision: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  const backendIdentity = `factory: plugin artifact revision is current (${revision})`;
  while (Date.now() < deadline) {
    const code = exitCode();
    if (code !== null && code !== undefined) throw new Error(`Gateway exited before readiness with code ${code}`);
    const current = logs();
    if (
      current.includes(backendIdentity) &&
      (current.includes("factory: read-only viewer registered") ||
        current.includes("factory: viewer registered for")) &&
      current.includes("[gateway] http server listening")
    ) return;
    await delay(50);
  }
  throw new Error(`Gateway did not become ready within ${timeoutMs} ms`);
}

async function runOpenClawCommand(input: {
  readonly cliPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly args: readonly string[];
}): Promise<string> {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [input.cliPath, ...input.args], {
      cwd: dirname(input.cliPath),
      env: input.environment,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`OpenClaw command exited ${code}: ${stderr || stdout}`));
    });
  });
}

async function allocateRoot(): Promise<string> {
  const root = join(ephemeralTempRoot(), "openclaw-factory-integration-");
  const { mkdtemp } = await import("node:fs/promises");
  return mkdtemp(root);
}

export function ephemeralTempRoot(): string {
  const candidates = [tmpdir(), "/tmp", "/var/tmp"];
  const prohibited = productionStateRoots().map((value) => realpathSyncSafe(resolve(value)));
  for (const candidate of candidates) {
    const canonical = realpathSyncSafe(resolve(candidate));
    if (
      prohibited.some((root) => canonical === root || isInside(root, canonical))
    ) continue;
    if (existsSync(canonical)) return canonical;
  }
  throw new Error("No temporary directory independent of production OpenClaw state is available");
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function stopOwnedProcess(child: ChildProcess | undefined, timeoutMs: number): Promise<void> {
  if (!child?.pid) return;
  const pid = child.pid;
  if (process.platform !== "win32") {
    signalOwnedProcess(child, "SIGTERM");
    if (!(await waitForProcessGroupExit(pid, timeoutMs))) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      }
    }
    if (!(await waitForProcessGroupExit(pid, 5_000))) {
      throw new Error(`Gateway process group ${pid} retained child processes during cleanup`);
    }
    return;
  }
  if (child.exitCode === null) {
    signalOwnedProcess(child, "SIGTERM");
    if (!(await waitForProcessExit(child, timeoutMs))) signalOwnedProcess(child, "SIGKILL");
  }
  if (child.exitCode === null && !(await waitForProcessExit(child, 5_000))) {
    throw new Error(`Gateway process ${pid} did not stop after SIGKILL`);
  }
}

function signalOwnedProcess(child: ChildProcess, signal: NodeJS.Signals): void {
  try {
    if (process.platform !== "win32") process.kill(-child.pid!, signal);
    else child.kill(signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

async function waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return true;
  return await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(false);
    }, timeoutMs);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once("exit", onExit);
  });
}

async function waitForProcessGroupExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!processGroupHasLiveMembers(pid)) return true;
    await delay(25);
  }
  return false;
}

function processGroupHasLiveMembers(processGroupId: number): boolean {
  if (!existsSync("/proc")) {
    try {
      process.kill(-processGroupId, 0);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  }
  for (const entry of readdirSync("/proc", { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^\d+$/u.test(entry.name)) continue;
    try {
      const stat = readFileSync(`/proc/${entry.name}/stat`, "utf8");
      const end = stat.lastIndexOf(")");
      if (end < 0) continue;
      const fields = stat.slice(end + 2).split(" ");
      const state = fields[0];
      const groupId = Number(fields[2]);
      if (groupId === processGroupId && state !== "Z") return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return false;
}

async function assertPortReleased(port: number): Promise<void> {
  const listening = await new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    const finish = (value: boolean): void => {
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(250, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
  if (listening) throw new Error(`Gateway port ${port} is still accepting connections`);
}

function isInside(parent: string, candidate: string): boolean {
  const result = relative(realpathSyncSafe(parent), realpathSyncSafe(candidate));
  return result === "" || (!result.startsWith("..") && !isAbsolute(result));
}

function realpathSyncSafe(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
