import { mkdtempSync, mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  parseServeEndpoint,
  ServeServerSupervisor,
  type LaunchedServe,
  type ServeLaunchSpec,
  type ServeLauncher,
} from "./serve-server.ts";
import type { DoltRunner, DoltRunnerResult } from "./dolt-server.ts";

const servers: Server[] = [];
const supervisors: ServeServerSupervisor[] = [];

afterEach(() => {
  for (const supervisor of supervisors.splice(0)) supervisor.dispose();
  for (const server of servers.splice(0)) server.close();
});

function beadsRoot(): string {
  return mkdtempSync(join(tmpdir(), "factory-serve-"));
}

/** A loopback port that was free a moment ago. */
async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

interface FakeServeOptions {
  readonly port: number;
  readonly beadsDir: string;
  readonly capabilities?: readonly string[];
}

async function startFakeServe(options: FakeServeOptions): Promise<Server> {
  const server = createServer((request, response) => {
    request.resume();
    const url = request.url ?? "/";
    if (url === "/healthz") {
      response.statusCode = 200;
      response.end("ok");
      return;
    }
    if (url.startsWith("/v0/beads/context")) {
      response.setHeader("content-type", "application/json");
      response.end(
        JSON.stringify({
          api_version: "v0",
          bd_version: "1.3.4",
          schema_version: 1,
          dolt_mode: "server",
          project_id: "cbe6578f-957e-4f82-acbb-698b013977bb",
          beads_dir: options.beadsDir,
          capabilities: options.capabilities ?? ["issues.list", "issues.get", "config.list"],
        }),
      );
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ code: "not_found" }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(options.port, "127.0.0.1", resolve));
  return server;
}

function versionedRunner(version = "bd version 1.3.4 (7ef2fd05e)"): DoltRunner {
  return {
    run: async (): Promise<DoltRunnerResult> => ({ exitCode: 0, stdout: version, stderr: "" }),
  };
}

interface FakeLauncher {
  readonly launcher: ServeLauncher;
  readonly calls: ServeLaunchSpec[];
  readonly signals: NodeJS.Signals[];
  exitLatest(): void;
}

function fakeLauncher(onLaunch?: () => void): FakeLauncher {
  const calls: ServeLaunchSpec[] = [];
  const signals: NodeJS.Signals[] = [];
  interface FakeProcess {
    exited: boolean;
    listeners: Array<() => void>;
  }
  let state: FakeProcess = { exited: false, listeners: [] };
  const launcher: ServeLauncher = {
    launch(spec) {
      calls.push(spec);
      state = { exited: false, listeners: [] };
      const entry = state;
      const launched: LaunchedServe = {
        pid: 4_242,
        get exited() {
          return entry.exited;
        },
        kill(signal) {
          signals.push(signal);
          entry.exited = true;
          for (const listener of entry.listeners.splice(0)) listener();
        },
        onExit(listener) {
          entry.listeners.push(listener);
        },
      };
      onLaunch?.();
      return launched;
    },
  };
  return {
    launcher,
    calls,
    signals,
    exitLatest() {
      state.exited = true;
      for (const listener of state.listeners.splice(0)) listener();
    },
  };
}

function supervisorFor(
  root: string,
  baseUrl: string,
  extra: {
    readonly launcher?: ServeLauncher;
    readonly runner?: DoltRunner;
    readonly restartBackoffMs?: readonly number[];
    readonly supervisionIntervalMs?: number;
    readonly readinessTimeoutMs?: number;
  } = {},
): ServeServerSupervisor {
  const supervisor = new ServeServerSupervisor({
    workspaceId: "board",
    root,
    bdExecutable: "bd",
    baseUrl,
    ...extra,
  });
  supervisors.push(supervisor);
  return supervisor;
}

describe("bd serve endpoint lifecycle", () => {
  it("adopts a healthy endpoint and never starts a second server", async () => {
    const root = beadsRoot();
    mkdirSync(join(root, ".beads"));
    const port = await freePort();
    await startFakeServe({ port, beadsDir: join(root, ".beads") });
    const fake = fakeLauncher();

    const supervisor = supervisorFor(root, "http://127.0.0.1:" + port, { launcher: fake.launcher });
    const state = await supervisor.start();

    expect(state.phase).toBe("running");
    expect(state.owned).toBe(false);
    expect(state.healthy).toBe(true);
    expect(fake.calls).toEqual([]);

    // An adopted endpoint is not ours to stop.
    await supervisor.stop();
    expect(fake.signals).toEqual([]);
  });

  it("starts bd serve on the configured port and stops only its own server", async () => {
    const root = beadsRoot();
    mkdirSync(join(root, ".beads"));
    const port = await freePort();
    const fake = fakeLauncher(() => {
      void startFakeServe({ port, beadsDir: join(root, ".beads") });
    });

    const supervisor = supervisorFor(root, "http://127.0.0.1:" + port, {
      launcher: fake.launcher,
      runner: versionedRunner(),
    });
    const state = await supervisor.start();

    expect(state.phase).toBe("running");
    expect(state.owned).toBe(true);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].args).toEqual(["serve", "--addr", "127.0.0.1:" + port]);
    expect(fake.calls[0].cwd).toBe(root);
    expect(fake.calls[0].logFile).toBe(join(root, ".beads", "factory-bd-serve.log"));

    await supervisor.stop();
    expect(fake.signals).toContain("SIGTERM");
  });

  it("does not kill a launch whose readiness completes during disposal", async () => {
    const root = beadsRoot();
    mkdirSync(join(root, ".beads"));
    const port = await freePort();
    const fake = fakeLauncher();
    const supervisor = supervisorFor(root, "http://127.0.0.1:" + port, {
      launcher: fake.launcher,
      runner: versionedRunner(),
      readinessTimeoutMs: 25,
    });

    const starting = supervisor.start();
    for (let attempt = 0; attempt < 10 && fake.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    supervisor.dispose();

    await expect(starting).rejects.toMatchObject({ code: "health_timeout" });
    expect(fake.calls).toHaveLength(1);
    expect(fake.signals).toEqual([]);
  });

  it("refuses a port held by something that is not this store", async () => {
    const root = beadsRoot();
    mkdirSync(join(root, ".beads"));
    const port = await freePort();
    await startFakeServe({ port, beadsDir: join(root, "other", ".beads") });
    const fake = fakeLauncher();

    const supervisor = supervisorFor(root, "http://127.0.0.1:" + port, {
      launcher: fake.launcher,
      runner: versionedRunner(),
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: "port_conflict" });
    expect(fake.calls).toEqual([]);
  });

  it("fails loudly when the pinned bd has no supervised serve", async () => {
    const root = beadsRoot();
    mkdirSync(join(root, ".beads"));
    const port = await freePort();
    const fake = fakeLauncher();

    const supervisor = supervisorFor(root, "http://127.0.0.1:" + port, {
      launcher: fake.launcher,
      runner: versionedRunner("bd version 1.2.9 (old)"),
    });
    await expect(supervisor.start()).rejects.toMatchObject({ code: "serve_unsupported" });
    expect(fake.calls).toEqual([]);
  });

  it("restarts its own server after the endpoint stops answering", async () => {
    const root = beadsRoot();
    mkdirSync(join(root, ".beads"));
    const port = await freePort();
    let listening: Server | undefined;
    const fake = fakeLauncher(() => {
      listening = undefined;
      void startFakeServe({ port, beadsDir: join(root, ".beads") }).then((server) => {
        listening = server;
      });
    });

    const supervisor = supervisorFor(root, "http://127.0.0.1:" + port, {
      launcher: fake.launcher,
      runner: versionedRunner(),
      restartBackoffMs: [10],
      supervisionIntervalMs: 0,
    });
    await supervisor.start();
    expect(fake.calls).toHaveLength(1);

    // The server disappears and its process exits: the supervisor relaunches.
    listening?.close();
    fake.exitLatest();
    for (let attempt = 0; attempt < 40 && fake.calls.length < 2; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(fake.calls).toHaveLength(2);
  });
});

describe("serve endpoint configuration", () => {
  it("accepts loopback endpoints with an explicit port", () => {
    expect(parseServeEndpoint("http://127.0.0.1:7331")).toEqual({ host: "127.0.0.1", port: 7331 });
    expect(parseServeEndpoint("http://[::1]:7331")).toEqual({ host: "::1", port: 7331 });
    expect(parseServeEndpoint("http://localhost:7331")).toEqual({ host: "localhost", port: 7331 });
  });

  it("rejects anything that is not a loopback endpoint with a port", () => {
    expect(parseServeEndpoint("https://127.0.0.1:7331")).toHaveProperty("error");
    expect(parseServeEndpoint("http://10.0.0.5:7331")).toHaveProperty("error");
    expect(parseServeEndpoint("http://127.0.0.1")).toHaveProperty("error");
  });
});
