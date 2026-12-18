import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

import {
  DOLT_PINNED_VERSION,
  DoltServerError,
  DoltServerSupervisor,
  isProcessAlive,
  parseDoltVersion,
  spawnDoltRunner,
  type DoltRunner,
  type FactoryDoltConfig,
} from "./dolt-server.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE_DOLT = join(HERE, "..", "test-support", "fake-dolt.mjs");
const FAKE_BD = join(HERE, "..", "test-support", "fake-dolt-bd.mjs");

const scratchDirs: string[] = [];
const supervisors: DoltServerSupervisor[] = [];
const listeners: ChildProcess[] = [];

afterEach(async () => {
  for (const supervisor of supervisors.splice(0)) {
    supervisor.dispose();
    await supervisor.stop().catch(() => undefined);
  }
  for (const listener of listeners.splice(0)) {
    if (listener.pid && isProcessAlive(listener.pid)) listener.kill("SIGKILL");
  }
  for (const directory of scratchDirs.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

function workspace(withDataDir = false): string {
  const root = mkdtempSync(join(tmpdir(), "factory-dolt-"));
  scratchDirs.push(root);
  mkdirSync(join(root, ".beads"), { recursive: true });
  if (withDataDir) mkdirSync(join(root, ".beads", "dolt"), { recursive: true });
  return root;
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await new Promise<number>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : 0);
    });
  });
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function listenerOn(port: number): Promise<ChildProcess> {
  const child = spawn(process.execPath, [join(HERE, "..", "test-support", "fake-dolt-listener.mjs"), String(port)], {
    stdio: "ignore",
  });
  listeners.push(child);
  await waitFor(async () => await probe(port), 5_000);
  return child;
}

function probe(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(300);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

async function waitFor(check: () => Promise<boolean> | boolean, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition was not met within " + timeoutMs + " ms");
}

function serverConfig(overrides: Partial<FactoryDoltConfig> = {}): FactoryDoltConfig {
  return { host: "127.0.0.1", executable: FAKE_DOLT, ...overrides };
}

function supervisorFor(
  root: string,
  overrides: {
    readonly config?: FactoryDoltConfig;
    readonly environment?: NodeJS.ProcessEnv;
    readonly restartBackoffMs?: readonly number[];
    readonly runner?: DoltRunner;
  } = {},
): DoltServerSupervisor {
  const supervisor = new DoltServerSupervisor({
    workspaceId: "ws",
    root,
    bdExecutable: FAKE_BD,
    config: overrides.config ?? serverConfig(),
    readinessTimeoutMs: 5_000,
    healthCacheMs: 60_000,
    supervisionIntervalMs: 0,
    restartBackoffMs: overrides.restartBackoffMs ?? [50, 100, 200],
    killGraceMs: 500,
    log: () => undefined,
    ...(overrides.environment ? { environment: overrides.environment } : {}),
    ...(overrides.runner ? { runner: overrides.runner } : {}),
  });
  supervisors.push(supervisor);
  return supervisor;
}

const embeddedBdEnvironment = (): NodeJS.ProcessEnv => ({ ...process.env, FAKE_BD_EMBEDDED: "1" });

describe("managed Dolt server provisioning", () => {
  it("parses the pinned Dolt version and refuses anything older", () => {
    expect(parseDoltVersion("dolt version 2.6.0")).toBe(DOLT_PINNED_VERSION);
    expect(parseDoltVersion("dolt version v2.10.3")).toBe("2.10.3");
  });

  it("reports a missing Dolt executable with the required version", async () => {
    const root = workspace();
    const supervisor = supervisorFor(root, {
      config: serverConfig({ executable: join(root, "missing-dolt") }),
      environment: embeddedBdEnvironment(),
    });
    const error = await supervisor.start().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(DoltServerError);
    expect((error as DoltServerError).code).toBe("dolt_missing");
    expect((error as Error).message).toContain("install Dolt " + DOLT_PINNED_VERSION);
    expect(supervisor.state().phase).toBe("failed");
  });

  it("refuses a Dolt binary older than the pin", async () => {
    const supervisor = supervisorFor(workspace(), {
      environment: { ...embeddedBdEnvironment(), FAKE_DOLT_VERSION: "2.5.9" },
    });
    const error = await supervisor.start().catch((caught: unknown) => caught);
    expect((error as DoltServerError).code).toBe("dolt_version_unsupported");
    expect((error as Error).message).toContain("older than the required " + DOLT_PINNED_VERSION);
  });

  it("adopts a healthy server it did not start and leaves it running", async () => {
    const root = workspace();
    const port = await freePort();
    const listener = await listenerOn(port);
    writeFileSync(join(root, ".beads", "dolt-server.pid"), String(listener.pid));
    writeFileSync(join(root, ".beads", "dolt-server.port"), String(port));

    const supervisor = supervisorFor(root, { config: serverConfig({ port }) });
    const state = await supervisor.start();
    expect(state.phase).toBe("running");
    expect(state.owned).toBe(false);
    expect(state.pid).toBe(listener.pid);

    await supervisor.stop();
    expect(listener.pid && isProcessAlive(listener.pid)).toBe(true);
  });

  it("ignores a zero status port and reuses the valid port persisted by bd", async () => {
    const root = workspace();
    const port = await freePort();
    await listenerOn(port);
    const runner: DoltRunner = {
      async run(executable, args, options) {
        if (executable === FAKE_DOLT) return spawnDoltRunner.run(executable, args, options);
        if (args[0] === "dolt" && args[1] === "status") {
          return { exitCode: 0, stdout: JSON.stringify({ port: 0 }), stderr: "" };
        }
        if (args[0] === "dolt" && args[1] === "start") {
          writeFileSync(join(root, ".beads", "dolt-server.port"), String(port));
          return { exitCode: 0, stdout: JSON.stringify({ port: 0 }), stderr: "" };
        }
        return { exitCode: 0, stdout: "true", stderr: "" };
      },
    };
    const supervisor = supervisorFor(root, { runner });

    await expect(supervisor.start()).resolves.toMatchObject({
      phase: "running",
      owned: true,
      port,
    });
    expect(supervisor.state().port).not.toBe(0);
    expect(readFileSync(join(root, ".beads", "dolt-server.port"), "utf8")).toBe(String(port));
  });

  it.runIf(process.env.FACTORY_TEST_REAL_DOLT === "1")(
    "recovers an adopted local SQL server and preserves real ticket and policy reads",
    async () => {
      const root = workspace();
      const port = await freePort();
      const bd = (...args: string[]) => execFileSync("bd", args, { cwd: root, encoding: "utf8", timeout: 15_000 });
      const read = (...args: string[]) => JSON.parse(bd(...args, "--json"));
      execFileSync("git", ["init", "-q", root]);
      bd("init", "--server", "--server-port", String(port), "--prefix", "recovery", "--skip-agents", "--skip-hooks");
      const initialPid = read("dolt", "status").pid;
      let adopted: ChildProcess | undefined;
      let supervisor: DoltServerSupervisor | undefined;
      let delegatedStarts = 0;
      let simulateUnreachable = false;
      try {
        const ticket = read("create", "Surviving ticket", "--description", "Original body");
        const id = typeof ticket === "string" ? ticket : ticket.id;
        bd("config", "set", "custom.delivery.target_branch", "fixture-main");
        bd("config", "set", "events-journal", "true");
        const before = read("show", id);
        const policy = () => read("config", "list")["custom.delivery.target_branch"];
        expect(before[0].description).toBe("Original body");
        expect(policy()).toBe("fixture-main");

        bd("dolt", "stop");
        const config = join(root, ".beads", "dolt-server-config.yaml");
        adopted = spawn("dolt", ["sql-server", "--config", config], {
          cwd: join(root, ".beads", "dolt"),
          stdio: "ignore",
        });
        listeners.push(adopted);
        writeFileSync(join(root, ".beads", "dolt-server.pid"), String(adopted.pid));
        writeFileSync(join(root, ".beads", "dolt-server.port"), String(port));
        await waitFor(() => probe(port));

        supervisor = new DoltServerSupervisor({
          workspaceId: "fixture",
          root,
          bdExecutable: "bd",
          config: serverConfig({ port, executable: "dolt" }),
          supervisionIntervalMs: 50,
          probe: (_host, targetPort) => simulateUnreachable ? Promise.resolve(false) : probe(targetPort),
          restartBackoffMs: [50, 100],
          runner: {
            run(executable, args, options) {
              if (args[0] === "dolt" && args[1] === "start") delegatedStarts += 1;
              return spawnDoltRunner.run(executable, args, options);
            },
          },
        });
        expect(await supervisor.start()).toMatchObject({ owned: false, pid: adopted.pid, port });
        expect(read("show", id)).toEqual(before);
        expect(policy()).toBe("fixture-main");
        simulateUnreachable = true;
        await waitFor(() => supervisor?.state().lastError?.includes("still alive") === true);
        expect(delegatedStarts).toBe(0);
        expect(isProcessAlive(adopted.pid!)).toBe(true);
        simulateUnreachable = false;
        adopted.kill("SIGTERM");
        await waitFor(() => adopted?.exitCode !== null || adopted.signalCode !== null);
        expect(await probe(port)).toBe(false);
        await waitFor(() => supervisor?.state().owned === true && supervisor.state().phase === "running");
        expect(delegatedStarts).toBe(1);
        expect(supervisor.state()).toMatchObject({ port, restarts: 1 });
        expect(supervisor.state().pid).not.toBe(adopted.pid);
        expect(read("show", id)).toEqual(before);
        expect(policy()).toBe("fixture-main");
      } finally {
        await supervisor?.stop();
        if (adopted?.exitCode === null && adopted.signalCode === null) adopted.kill("SIGTERM");
        if (await probe(port) || isProcessAlive(initialPid)) bd("dolt", "stop");
      }
      expect(await probe(port)).toBe(false);
    },
    45_000,
  );

  it("refuses a port that answers without an adoptable server", async () => {
    const root = workspace();
    const port = await freePort();
    await listenerOn(port);
    const supervisor = supervisorFor(root, { config: serverConfig({ port }) });
    const error = await supervisor.start().catch((caught: unknown) => caught);
    expect((error as DoltServerError).code).toBe("port_conflict");
    expect((error as Error).message).toContain("Port " + port);
  });

  it("spawns one server, answers cached health and stops only its own process", async () => {
    const root = workspace(true);
    const port = await freePort();
    let runnerCalls = 0;
    const countingRunner: DoltRunner = {
      async run(executable, args, options) {
        runnerCalls += 1;
        return spawnDoltRunner.run(executable, args, options);
      },
    };
    const supervisor = supervisorFor(root, {
      config: serverConfig({ port }),
      environment: embeddedBdEnvironment(),
      runner: countingRunner,
    });

    const state = await supervisor.start();
    expect(state.phase).toBe("running");
    expect(state.owned).toBe(true);
    expect(state.pid).toBeTypeOf("number");
    expect(state.port).toBe(port);

    const callsAfterStart = runnerCalls;
    expect(await supervisor.checkHealth()).toEqual({ healthy: true, port });
    expect(await supervisor.checkHealth()).toEqual({ healthy: true, port });
    expect(runnerCalls).toBe(callsAfterStart);

    const pid = state.pid!;
    await supervisor.stop();
    expect(supervisor.state().phase).toBe("stopped");
    expect(isProcessAlive(pid)).toBe(false);
  });

  it("restarts a crashed server with backoff and counts the attempts", async () => {
    const root = workspace(true);
    const port = await freePort();
    const counter = join(root, "runs.log");
    const supervisor = supervisorFor(root, {
      config: serverConfig({ port }),
      environment: {
        ...embeddedBdEnvironment(),
        FAKE_DOLT_COUNTER: counter,
        FAKE_DOLT_EXIT_AFTER_MS: "150",
      },
      restartBackoffMs: [50, 100, 200],
    });

    await supervisor.start();
    await waitFor(() => {
      const state = supervisor.state();
      return state.phase === "running" && state.restarts === 1 && readFileSync(counter, "utf8").trim() === "2";
    }, 8_000);
    expect(supervisor.state().restarts).toBe(1);
    await waitFor(() => supervisor.state().phase === "failed");
    expect(supervisor.state()).toMatchObject({
      restarts: 3,
      lastError: expect.stringContaining("inspect the Dolt server logs"),
    });
    expect(readFileSync(counter, "utf8").trim()).toBe("4");
  });

  it("delegates start and stop to bd when the store is in server mode", async () => {
    const root = workspace();
    const port = await freePort();
    const supervisor = supervisorFor(root, {
      config: serverConfig({ port }),
      environment: {
        ...process.env,
        FAKE_BEADS_DIR: join(root, ".beads"),
        FAKE_BD_PORT: String(port),
      },
    });

    const state = await supervisor.start();
    expect(state.phase).toBe("running");
    expect(state.owned).toBe(true);
    expect(state.port).toBe(port);
    expect(existsSync(join(root, ".beads", "dolt-server.port"))).toBe(true);

    await supervisor.stop();
    expect(supervisor.state().phase).toBe("stopped");
    expect(existsSync(join(root, ".beads", "dolt-server.port"))).toBe(false);
  });

  it("refuses a store bd still reports as embedded", async () => {
    const root = workspace();
    const supervisor = supervisorFor(root, {
      environment: {
        ...embeddedBdEnvironment(),
        FAKE_BEADS_DIR: join(root, ".beads"),
      },
    });
    const error = await supervisor.start().catch((caught: unknown) => caught);
    expect((error as DoltServerError).code).toBe("store_not_server_mode");
    expect((error as Error).message).toContain("migrate the store to Dolt server mode first");
  });
});
