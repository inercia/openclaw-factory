import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  registerFactoryPlugin,
  readFactoryPluginConfig,
  readLiveArchivePolicy,
  readLiveAutoWake,
  readSchedulerCards,
  type FactoryPluginHost,
} from "./plugin.ts";
import type { FactoryPromptHookHandler } from "../delivery/workflow-guidance.ts";
import { FactoryReadError, type FactoryReadRequest, type FactoryReadResult } from "../store/runner.ts";
import type { FactoryViewerRequest, FactoryStoreReader } from "../store/workspaces.ts";
import type { FactorySnapshotService, SnapshotView } from "../store/snapshots.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { DoltServerSupervisor } from "../store/dolt-server.ts";
import type { FactoryStoreClient } from "../store/store-client.ts";

let scratch: string;

class FakeHost implements FactoryPluginHost {
  readonly methods: { method: string; scope?: string; handler: (request: FactoryViewerRequest) => Promise<void> | void }[] = [];
  readonly disposers: (() => void | Promise<void>)[] = [];
  readonly logs: string[] = [];
  readonly controlUiDescriptors: unknown[] = [];
  readonly session = {
    controls: {
      registerControlUiDescriptor: (descriptor: unknown) => { this.controlUiDescriptors.push(descriptor); },
    },
  };
  readonly hooks: { hook: string; handler: FactoryPromptHookHandler }[] = [];
  readonly services: Array<{
    id: string;
    start: (ctx: any) => void | Promise<void>;
    stop?: (ctx?: any) => void | Promise<void>;
  }> = [];
  registrationMode = "full";
  pluginConfig: Record<string, unknown> = {};
  runtime: FactoryPluginHost["runtime"] = {} as FactoryPluginHost["runtime"];

  readonly logger = {
    info: (message: string) => this.logs.push(`info:${message}`),
    warn: (message: string) => this.logs.push(`warn:${message}`),
  };

  readonly lifecycle = {
    onDispose: (dispose: () => void | Promise<void>) => {
      this.disposers.push(dispose);
      return () => undefined;
    },
  };

  registerGatewayMethod(
    method: string,
    handler: (request: FactoryViewerRequest) => Promise<void> | void,
    options?: { scope?: string },
  ): void {
    this.methods.push({ method, scope: options?.scope, handler });
  }

  on(hook: "before_prompt_build", handler: FactoryPromptHookHandler): void {
    this.hooks.push({ hook, handler });
  }

  registerTool(): void {
    throw new Error("registerTool must not be called after the read-only cutover");
  }

  registerCli(): void {
    throw new Error("registerCli must not be called after the read-only cutover");
  }

  registerService(service: { id: string; apiVersion: 2; start: () => unknown; stop?: () => unknown }): void {
    this.services.push(service as (typeof this.services)[number]);
  }
}

function stubReader(): FactoryStoreReader {
  const fail = (code: string): FactoryReadResult<never> => ({
    ok: false,
    error: new FactoryReadError(code as never, code),
    durationMs: 1,
  });
  return {
    read: async <T>(_workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> => {
      if (request.command === "version") return { ok: true, value: "bd version 1.3.4 (abcdef0)" as T, durationMs: 1 };
      return fail("command_failed") as FactoryReadResult<T>;
    },
  };
}

function callMethod(
  host: FakeHost,
  method: string,
  params: Record<string, unknown> = {},
): Promise<{ ok: boolean; payload?: unknown; error?: { code: string; message: string } }> {
  const entry = host.methods.find((candidate) => candidate.method === method)!;
  return new Promise((resolve) => {
    void entry.handler({
      params,
      client: { connect: { scopes: ["operator.read"] } },
      respond: (ok, payload, error) => resolve({ ok, payload, error }),
    });
  });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "factory-plugin-"));
});

it("returns no scheduler cards while a watcher refresh is pending", async () => {
  const cached = {
    workspaceId: "alpha",
    generation: 3,
    capturedAt: "2026-11-25T18:00:00.000Z",
    refreshedAt: "2026-11-25T18:00:00.000Z",
    health: "stale",
    source: "cache",
    ageMs: 10,
    boards: [],
    unfiled: [],
    diagnostics: [],
    readyIds: ["unsafe"],
  } satisfies SnapshotView;
  const onRead = vi.fn();
  const snapshots = {
    refresh: vi.fn(async () => cached),
  } as unknown as FactorySnapshotService;

  await expect(readSchedulerCards(snapshots, "alpha", onRead)).resolves.toEqual([]);
  expect(onRead).toHaveBeenCalledWith(cached);
});

describe("read-only plugin runtime", () => {
  it("wires scheduler automation reconciliation into the service registration", () => {
    const source = readFileSync(new URL("./lifecycle.ts", import.meta.url), "utf8");
    expect(source).toContain("reconcileFactorySchedulerAutomation");
    expect(source).toContain('configPrefixes: ["plugins.entries.factory.config"]');
  });

  it("reads authoritative ticket state for phase dispatch instead of the board snapshot", () => {
    const source = readFileSync(new URL("./service-composition.ts", import.meta.url), "utf8");
    expect(source).toContain('repository.readFresh(workspaceId, { command: "show", id: ticketId })');
    expect(source).toContain("decodeShowPayload(result.value)");
  });

  it("registers the viewer and explicit store-adoption methods", () => {
    const root = join(scratch, "workspace");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: { dev: root } };

    const runtime = registerFactoryPlugin(host, { reader: stubReader() });

    expect(host.methods.map((entry) => entry.method).sort()).toEqual([
      "factory.stores.adopt",
      "factory.stores.candidates.list",
      "factory.stores.forget",
      "factory.stores.ignore",
      "factory.viewer.boards.list",
      "factory.viewer.delivery.integration.preview",
      "factory.viewer.delivery.read",
      "factory.viewer.delivery.requirements",
      "factory.viewer.delivery.requirements.bulk",
      "factory.viewer.delivery.sourceCandidates",
      "factory.viewer.delivery.status",
      "factory.viewer.issues.assignCascadePlan",
      "factory.viewer.issues.children",
      "factory.viewer.issues.comments",
      "factory.viewer.issues.read",
      "factory.viewer.issues.resolveLinks",
      "factory.viewer.readPath.stats",
      "factory.viewer.repositories.list",
      "factory.viewer.scheduler.orders",
      "factory.viewer.snapshot.read",
      "factory.viewer.snapshot.refresh",
      "factory.viewer.startup.preflight",
      "factory.viewer.workspaces.list",
      "factory.viewer.worktrees.inspect",
    ]);
    expect(host.methods.filter((entry) => entry.method.startsWith("factory.viewer.")).every(
      (entry) => entry.scope === "operator.read",
    )).toBe(true);
    expect(host.methods.filter((entry) => entry.method !== "factory.stores.candidates.list" && entry.method.startsWith("factory.stores.")).every(
      (entry) => entry.scope === "operator.write",
    )).toBe(true);
    expect(runtime.config).toMatchObject({ executable: "bd", workspaces: { dev: root } });
  });

  it("composes first-use bootstrap only on a host with config mutation support", async () => {
    const unsupported = new FakeHost();
    unsupported.pluginConfig = { workspaces: {} };
    registerFactoryPlugin(unsupported, { reader: stubReader() });

    expect(unsupported.methods.some((entry) => entry.method === "factory.stores.bootstrap")).toBe(false);
    const unsupportedCapability = await callMethod(
      unsupported,
      "factory.viewer.workspaces.list",
    );
    expect(unsupportedCapability.payload).not.toHaveProperty("bootstrap");

    const supported = new FakeHost();
    supported.pluginConfig = { workspaces: {} };
    supported.runtime = {
      config: {
        mutateConfigFile: vi.fn(async () => ({ nextConfig: {} })),
      },
    } as FactoryPluginHost["runtime"];
    registerFactoryPlugin(supported, { reader: stubReader() });

    expect(supported.methods.find((entry) => entry.method === "factory.stores.bootstrap")).toMatchObject({
      scope: "operator.admin",
    });
    const supportedCapability = await callMethod(supported, "factory.viewer.workspaces.list");
    expect(supportedCapability.payload).toMatchObject({ bootstrap: { available: true } });
  });

  it("returns live repository discovery boundaries and scan evidence", async () => {
    const boardRoot = join(scratch, "board");
    const agentRoot = join(scratch, "agent-workspace");
    const primary = join(agentRoot, "primary");
    const boardNested = join(boardRoot, "not-a-selectable-child");
    const linked = join(agentRoot, "linked");
    for (const path of [boardRoot, agentRoot, primary, boardNested, linked]) {
      mkdirSync(path, { recursive: true });
    }
    for (const path of [boardRoot, primary]) mkdirSync(join(path, ".git"));
    writeFileSync(join(linked, ".git"), "gitdir: elsewhere\n");
    const ignored = join(linked, "nested");
    mkdirSync(join(ignored, ".git"), { recursive: true });
    mkdirSync(join(agentRoot, "runtime", "ignored", ".git"), { recursive: true });
    mkdirSync(join(agentRoot, ".openclaw", "ignored", ".git"), { recursive: true });

    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: { dev: boardRoot } };
    host.runtime = {
      config: { current: () => ({ agents: { defaults: { workspace: agentRoot } } }) },
    } as unknown as FactoryPluginHost["runtime"];
    registerFactoryPlugin(host, { reader: stubReader() });

    const response = await callMethod(host, "factory.viewer.repositories.list", {
      workspaceId: "dev",
    });
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      boardRepositoryPath: boardRoot,
      repositories: [{ path: primary }],
      truncated: false,
      depthReached: 1,
    });
    expect(response.payload).toMatchObject({
      directoriesVisited: expect.any(Number),
      elapsedMs: expect.any(Number),
      scannedAt: expect.any(String),
    });
  });

  it("registers the Factory Control UI tab on a live host", () => {
    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: {} };

    registerFactoryPlugin(host, { reader: stubReader() });

    expect(host.controlUiDescriptors).toEqual([{
      surface: "tab",
      id: "factory",
      label: "Factory",
      slug: "factory",
      icon: "factory",
      group: "control",
      requiredScopes: ["operator.read"],
    }]);
  });

  it("routes a retained gateway method to the replacement runtime", async () => {
    const oldRoot = join(scratch, "old-workspace");
    const nextRoot = join(scratch, "next-workspace");
    mkdirSync(oldRoot);
    mkdirSync(nextRoot);
    const oldHost = new FakeHost();
    oldHost.pluginConfig = { executable: "bd", workspaces: { old: oldRoot } };
    registerFactoryPlugin(oldHost, { reader: stubReader() });

    const nextHost = new FakeHost();
    nextHost.pluginConfig = { executable: "bd", workspaces: { next: nextRoot } };
    registerFactoryPlugin(nextHost, { reader: stubReader() });

    const response = await callMethod(oldHost, "factory.viewer.workspaces.list");
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      workspaces: [expect.objectContaining({ id: "next", name: "next-workspace" })],
    });
  });

  it("keeps the previous generation published when replacement composition fails", async () => {
    const oldRoot = join(scratch, "live-workspace");
    const nextRoot = join(scratch, "failed-workspace");
    mkdirSync(oldRoot);
    mkdirSync(nextRoot);
    const oldHost = new FakeHost();
    oldHost.pluginConfig = { executable: "bd", workspaces: { live: oldRoot } };
    const oldRuntime = registerFactoryPlugin(oldHost, { reader: stubReader() });

    const failedHost = new FakeHost();
    failedHost.pluginConfig = { executable: "bd", workspaces: { failed: nextRoot } };
    failedHost.registerService = () => {
      throw new Error("service registration interrupted");
    };

    expect(() => registerFactoryPlugin(failedHost, { reader: stubReader() }))
      .toThrow("service registration interrupted");

    const response = await callMethod(oldHost, "factory.viewer.workspaces.list");
    expect(response).toMatchObject({
      ok: true,
      payload: { workspaces: [expect.objectContaining({ id: "live" })] },
    });
    expect(oldHost.hooks.find((entry) => entry.hook === "before_prompt_build")!.handler(
      { prompt: "work the ticket" }, { workspaceDir: oldRoot },
    )).toMatchObject({ appendSystemContext: expect.stringContaining("packaged `factory` skill") });
    await oldRuntime.stop();
  });

  it("ignores stale retirement after duplicate recovery publishes a newer generation", async () => {
    const firstRoot = join(scratch, "first-recovery");
    const secondRoot = join(scratch, "second-recovery");
    mkdirSync(firstRoot);
    mkdirSync(secondRoot);
    const firstHost = new FakeHost();
    firstHost.pluginConfig = { executable: "bd", workspaces: { first: firstRoot } };
    const firstRuntime = registerFactoryPlugin(firstHost, { reader: stubReader() });
    const secondHost = new FakeHost();
    secondHost.pluginConfig = { executable: "bd", workspaces: { second: secondRoot } };
    const secondRuntime = registerFactoryPlugin(secondHost, { reader: stubReader() });

    await firstRuntime.stop();
    const response = await callMethod(firstHost, "factory.viewer.workspaces.list");
    expect(response).toMatchObject({
      ok: true,
      payload: { workspaces: [expect.objectContaining({ id: "second" })] },
    });
    expect(firstHost.hooks[0]!.handler({ prompt: "work the ticket" }, { workspaceDir: firstRoot }))
      .toBeUndefined();
    await secondRuntime.stop();
  });

  it("returns one explicit not-ready state after publication retires without replacement", async () => {
    const root = join(scratch, "retired-workspace");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: { retired: root } };
    const runtime = registerFactoryPlugin(host, { reader: stubReader() });

    await runtime.stop();
    const response = await callMethod(host, "factory.viewer.workspaces.list");
    expect(response).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("Factory runtime is not ready"),
      },
    });
  });

  it("ignores an invalidated endpoint store flight after runtime replacement", async () => {
    const root = join(scratch, "reload-workspace");
    mkdirSync(join(root, ".beads"), { recursive: true });
    const context = {
      bd_version: "1.3.4",
      beads_dir: join(root, ".beads"),
      dolt_mode: "server",
      is_redirected: false,
      is_worktree: false,
      project_id: "11111111-1111-4111-8111-111111111111",
      schema_version: 1,
    };
    const client = {
      transport: {
        kind: "cli",
        capabilities: { reads: true, writes: true, changeStream: false, concurrentAccess: false },
      },
      read: vi.fn(async <T,>(_workspaceId: string, request: FactoryReadRequest) => ({
        ok: true as const,
        value: (request.command === "where"
          ? { path: join(root, ".beads") }
          : context) as T,
        durationMs: 1,
      })),
      write: vi.fn(),
      probe: vi.fn(),
    } as unknown as FactoryStoreClient;
    let rejectLookup!: (error: Error) => void;
    const lookup = vi.fn(() => new Promise<unknown>((_resolve, reject) => {
      rejectLookup = reject;
    }));
    const oldHost = new FakeHost();
    oldHost.runtime = {
      state: {
        openKeyedStoreV2: vi.fn(() => ({
          lookup,
          register: vi.fn(async () => undefined),
        })),
      },
    } as unknown as FactoryPluginHost["runtime"];
    oldHost.pluginConfig = { executable: "bd", workspaces: { old: root } };
    const oldRuntime = registerFactoryPlugin(oldHost, {
      client,
      doltServerFactory: () => ({
        start: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        dispose: vi.fn(),
        state: vi.fn(() => ({ phase: "running" })),
      }) as unknown as DoltServerSupervisor,
    });
    for (let attempt = 0; attempt < 40 && lookup.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(lookup).toHaveBeenCalledTimes(1);

    const nextHost = new FakeHost();
    nextHost.pluginConfig = {
      executable: "bd",
      workspaces: { next: root },
      store: { transport: "cli" },
    };
    registerFactoryPlugin(nextHost, { reader: stubReader() });
    rejectLookup(new Error('Plugin "factory" runtime is no longer active.'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    const response = await callMethod(oldHost, "factory.viewer.workspaces.list");
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      workspaces: [expect.objectContaining({ id: "next" })],
    });
    expect(oldHost.logs.some((line) => line.includes("runtime is no longer active"))).toBe(false);
    await oldRuntime.stop();
  });

  it("starts managed transport only after the service publishes its generation", async () => {
    const root = join(scratch, "delayed-transport");
    mkdirSync(root);
    const start = vi.fn(async () => undefined);
    const host = new FakeHost();
    host.pluginConfig = {
      executable: "bd",
      workspaces: { delayed: root },
      scheduler: { enabled: true },
    };
    const runtime = registerFactoryPlugin(host, {
      reader: stubReader(),
      doltServerFactory: () => ({
        start,
        stop: vi.fn(async () => undefined),
        dispose: vi.fn(),
        state: vi.fn(() => ({ phase: "running" })),
      }) as unknown as DoltServerSupervisor,
    });

    expect(start).not.toHaveBeenCalled();
    const service = host.services.find((entry) => entry.id === "factory-scheduler");
    expect(service).toBeDefined();
    await service!.start({});
    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    await runtime.stop();
  });

  it("retries failed managed transport startup from preflight without stopping a live server on reload", async () => {
    const root = join(scratch, "recoverable-transport");
    mkdirSync(join(root, ".beads"), { recursive: true });
    const start = vi.fn()
      .mockRejectedValueOnce(new Error("bd unavailable"))
      .mockResolvedValue({ phase: "running", healthy: true, port: 37999 });
    const stop = vi.fn(async () => undefined);
    const dispose = vi.fn();
    const checkHealth = vi.fn(async () => ({ healthy: true, port: 37999 }));
    const client = {
      transport: {
        kind: "cli",
        capabilities: { reads: true, writes: true, changeStream: false, concurrentAccess: false },
      },
      read: vi.fn(async <T,>(_workspaceId: string, request: FactoryReadRequest) => ({
        ok: true as const,
        value: (request.command === "version"
          ? "bd version 1.3.4 (abcdef0)"
          : request.command === "where"
            ? { path: join(root, ".beads") }
            : {
                bd_version: "1.3.4",
                beads_dir: join(root, ".beads"),
                dolt_mode: "server",
                is_redirected: false,
                is_worktree: false,
                project_id: "11111111-1111-4111-8111-111111111111",
                schema_version: 1,
              }) as T,
        durationMs: 1,
      })),
      write: vi.fn(),
      probe: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as FactoryStoreClient;
    const host = new FakeHost();
    host.pluginConfig = {
      executable: "bd",
      workspaces: { recoverable: root },
      store: {
        dolt: { executable: join(process.cwd(), "src/factory/test-support/fake-dolt.mjs") },
      },
    };
    const runtime = registerFactoryPlugin(host, {
      client,
      doltServerFactory: () => ({
        start,
        stop,
        dispose,
        checkHealth,
        state: vi.fn(() => ({ phase: "running", healthy: true, port: 37999 })),
      }) as unknown as DoltServerSupervisor,
    });

    await vi.waitFor(() => expect(start).toHaveBeenCalledTimes(1));
    const preflight = await callMethod(host, "factory.viewer.startup.preflight", {
      workspaceId: "recoverable",
      refresh: true,
    });
    expect(preflight.ok).toBe(true);
    expect(preflight.payload).toMatchObject({ ok: true, workspaceId: "recoverable" });
    expect(start).toHaveBeenCalledTimes(2);
    expect(checkHealth).toHaveBeenCalledWith(true);

    await runtime.stop();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
  });

  it("opens retained reconciler confirmation state beside the scheduler store", () => {
    const root = join(scratch, "reconciler-state");
    mkdirSync(root);
    const openKeyedStoreV2 = vi.fn(() => ({
      lookup: vi.fn(async () => undefined),
      register: vi.fn(async () => undefined),
    }));
    const host = new FakeHost();
    host.runtime = { state: { openKeyedStoreV2 } } as unknown as FactoryPluginHost["runtime"];
    host.pluginConfig = {
      workspaces: { alpha: root },
      scheduler: { enabled: true },
    };
    registerFactoryPlugin(host, { reader: stubReader() });
    expect(openKeyedStoreV2).toHaveBeenCalledWith({
      namespace: "factory-reconciler",
      retention: "retained",
    });
  });

  it("keeps auto-provisioned HTTP reads across consecutive runtime reloads", async () => {
    const root = join(scratch, "reload-http-workspace");
    const beadsDir = join(root, ".beads");
    mkdirSync(beadsDir, { recursive: true });
    const requested: string[] = [];
    const server = createServer((request, response) => {
      const path = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      requested.push(path);
      response.setHeader("content-type", "application/json");
      if (path === "/healthz") {
        response.end(JSON.stringify({ ok: true }));
      } else if (path === "/v0/beads/context") {
        response.end(JSON.stringify({
          api_version: "v0",
          bd_version: "1.3.4",
          project_id: "11111111-1111-4111-8111-111111111111",
          schema_version: 1,
          dolt_mode: "server",
          database: "ob",
          beads_dir: beadsDir,
          capabilities: [
            "issues.list", "issues.get", "ready.list", "config.list", "events.watch",
          ],
        }));
      } else if (path === "/v0/beads/issues" || path === "/v0/beads/ready") {
        response.end(JSON.stringify({ items: [] }));
      } else if (path === "/v0/beads/config") {
        response.end(JSON.stringify({}));
      } else {
        response.statusCode = 404;
        response.end(JSON.stringify({ code: "not_found" }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const records = new Map<string, unknown>();
    const generations: Array<{ runtime: ReturnType<typeof registerFactoryPlugin>; active: { value: boolean }; host: FakeHost }> = [];
    const client = {
      transport: {
        kind: "cli",
        capabilities: { reads: true, writes: true, changeStream: false, concurrentAccess: false },
      },
      read: vi.fn(async <T,>(_workspaceId: string, request: FactoryReadRequest) => ({
        ok: true as const,
        value: (request.command === "where"
          ? { path: beadsDir }
          : request.command === "version"
            ? "bd version 1.3.4 (abcdef0)"
            : {
                bd_version: "1.3.4",
                beads_dir: beadsDir,
                project_id: "11111111-1111-4111-8111-111111111111",
                schema_version: 1,
                dolt_mode: "server",
                database: "ob",
                is_redirected: false,
                is_worktree: false,
              }) as T,
        durationMs: 1,
      })),
      write: vi.fn(),
      probe: vi.fn(),
      close: vi.fn(async () => undefined),
    } as unknown as FactoryStoreClient;

    try {
      for (let generation = 1; generation <= 3; generation += 1) {
        for (const previous of generations) previous.active.value = false;
        const active = { value: true };
        const store = {
          lookup: async (key: string) => {
            if (!active.value) throw new Error('Plugin "factory" runtime is no longer active.');
            return records.get(key);
          },
          register: async (key: string, value: unknown) => {
            if (!active.value) throw new Error('Plugin "factory" runtime is no longer active.');
            records.set(key, value);
          },
          entries: async () => [...records].map(([key, value]) => ({ key, value })),
        };
        const host = new FakeHost();
        host.runtime = { state: { openKeyedStoreV2: vi.fn(() => store) } } as unknown as FactoryPluginHost["runtime"];
        host.pluginConfig = {
          executable: "bd",
          workspaces: { reload: root },
          scheduler: { enabled: false },
          store: {
            transport: "auto",
            http: { baseUrls: {}, portBase: port, portWindow: 1, serve: { enabled: true } },
          },
        };
        const runtime = registerFactoryPlugin(host, {
          client,
          doltServerFactory: () => ({
            start: vi.fn(async () => undefined),
            stop: vi.fn(async () => undefined),
            dispose: vi.fn(),
            state: vi.fn(() => ({ phase: "running", healthy: true })),
          }) as unknown as DoltServerSupervisor,
        });
        generations.push({ runtime, active, host });
        await vi.waitFor(() => expect(
          host.logs.some((line) => line.includes("adopted the running bd serve endpoint")),
        ).toBe(true));

        const before = requested.filter((path) => path === "/v0/beads/issues").length;
        const response = await callMethod(host, "factory.viewer.snapshot.refresh", {
          workspaceId: "reload",
        });
        expect(response.ok, JSON.stringify(response.error)).toBe(true);
        await vi.waitFor(() => expect(
          requested.filter((path) => path === "/v0/beads/issues").length,
          JSON.stringify({ generation, requested, logs: host.logs }),
        ).toBeGreaterThan(before));
        expect(host.logs.some((line) => line.includes("runtime is no longer active"))).toBe(false);
        if (generation > 1) await generations[generation - 2]!.runtime.stop();
      }
    } finally {
      await Promise.all(generations.map(({ runtime }) => runtime.stop()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("serves recovery source candidates from the workspace worktrees", async () => {
    const repositoryRoot = join(scratch, "primary");
    mkdirSync(repositoryRoot, { recursive: true });
    const git = (...args: string[]) => execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args],
      { cwd: repositoryRoot, encoding: "utf8" },
    ).trim();
    git("init", "-q");
    writeFileSync(join(repositoryRoot, "README.md"), "# fixture\n");
    git("add", "README.md");
    git("commit", "-q", "-m", "initial");
    git("worktree", "add", "-q", "-b", "openclaw/fx-test.1", join(scratch, "worktree"));

    const row = {
      id: "fx-test.1",
      status: "in_progress",
      assignee: "agent",
      issue_type: "task",
      metadata: { "factory.repo": repositoryRoot, worktreeMode: "managed" },
    };
    const read = async (_workspaceId: string, request: { command: string }) => ({
      ok: true as const,
      durationMs: 1,
      value: request.command === "show" ? [row] : [],
    });
    const repository = {
      read,
      body: async (workspaceId: string, issueId: string) => ({
        show: await read(workspaceId, { command: "show", id: issueId }),
      }),
      comments: async () => ({ ok: true, durationMs: 1, value: [] }),
      children: async () => ({ ok: true, durationMs: 1, value: [] }),
      delivery: async (_workspaceId: string, _issueId: string, _part: string, load: () => Promise<unknown>) => load(),
      observeSnapshot: () => undefined,
      observeChanges: () => () => undefined,
      cacheStats: () => [],
    } as unknown as FactoryRepository;
    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: { dev: repositoryRoot } };

    registerFactoryPlugin(host, { repository });

    const response = await callMethod(host, "factory.viewer.delivery.sourceCandidates", {
      workspaceId: "dev",
      issueId: "fx-test.1",
    });

    expect(response).toMatchObject({ ok: true, payload: { branch: "openclaw/fx-test.1" } });
    expect((response.payload as { candidates: unknown[] }).candidates).toEqual([
      expect.objectContaining({ branch: "openclaw/fx-test.1", dirty: false }),
    ]);
  });

  it("injects workflow guidance only in turns that can reach the store", () => {
    const root = join(scratch, "workspace");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: { dev: root } };

    registerFactoryPlugin(host, { reader: stubReader() });

    expect(host.hooks.map((entry) => entry.hook)).toEqual([
      "before_tool_call", "before_tool_call", "before_prompt_build", "cron_changed",
    ]);
    const handler = host.hooks.find((entry) => entry.hook === "before_prompt_build")!.handler;
    expect(handler({ prompt: "work the ticket" }, { workspaceDir: root })).toMatchObject({
      appendSystemContext: expect.stringContaining("packaged `factory` skill"),
    });
    expect(handler({ prompt: "unrelated" }, { workspaceDir: join(scratch, "elsewhere") })).toBeUndefined();
  });

  it("uses a default-root expansion for workspace-aware workflow guidance", () => {
    const defaultRoot = join(scratch, "stores");
    const root = join(defaultRoot, "dev");
    mkdirSync(root, { recursive: true });
    const host = new FakeHost();
    host.pluginConfig = {
      executable: "bd",
      workspaces: { dev: "dev" },
      store: { defaultRoot },
    };

    registerFactoryPlugin(host, { reader: stubReader() });

    const handler = host.hooks.find((entry) => entry.hook === "before_prompt_build")!.handler;
    expect(handler({ prompt: "work the bead" }, { workspaceDir: root }))
      .toMatchObject({ appendSystemContext: expect.stringContaining("packaged `factory` skill") });
  });

  it("offers validated discovered stores from an explicitly configured root", async () => {
    const root = join(scratch, "stores");
    const first = join(root, "alpha");
    const second = join(root, "beta");
    mkdirSync(join(first, ".beads"), { recursive: true });
    mkdirSync(join(second, ".beads"), { recursive: true });
    const host = new FakeHost();
    host.pluginConfig = {
      workspaces: { container: root },
      store: { discovery: { enabled: true, mode: "direct" } },
    };
    const projects = [
      "aaaaaaaa-1111-4111-8111-111111111111",
      "bbbbbbbb-1111-4111-8111-111111111111",
    ];
    const reader: FactoryStoreReader = {
      read: async <T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> => {
        if (workspaceId === "container") {
          return { ok: false, error: new FactoryReadError("command_failed", "container"), durationMs: 1 };
        }
        const index = Number(workspaceId.slice("discovery-".length));
        const storeRoot = index === 0 ? first : second;
        const value = request.command === "where"
          ? { path: join(storeRoot, ".beads"), database_path: join(storeRoot, ".beads", "db"), schema_version: 1 }
          : {
              bd_version: "1.3.4",
              beads_dir: join(storeRoot, ".beads"),
              dolt_mode: "server",
              is_redirected: false,
              is_worktree: false,
              project_id: projects[index],
              schema_version: 1,
            };
        return { ok: true, value: value as T, durationMs: 1 };
      },
    };
    registerFactoryPlugin(host, { reader });

    const response = await callMethod(host, "factory.viewer.workspaces.list");
    expect(response.ok).toBe(true);
    expect((response.payload as { workspaces: unknown[] }).workspaces).toEqual([
      expect.objectContaining({ id: "container", name: "stores" }),
    ]);
    const candidates = await callMethod(host, "factory.stores.candidates.list");
    expect(candidates.ok).toBe(true);
    expect((candidates.payload as { candidates: unknown[] }).candidates).toEqual([
      expect.objectContaining({ workspaceId: "alpha", canonicalPath: first, state: "pending" }),
      expect.objectContaining({ workspaceId: "beta", canonicalPath: second, state: "pending" }),
    ]);
  });

  it("fails closed with CONFIGURATION_REQUIRED on invalid config", async () => {
    const host = new FakeHost();
    host.pluginConfig = { workspaces: { dev: "relative/path" } };

    registerFactoryPlugin(host, { reader: stubReader() });

    expect(host.methods).toHaveLength(22);
    const response = await callMethod(host, "factory.viewer.workspaces.list");
    expect(response.ok).toBe(false);
    expect(response.error?.code).toBe("CONFIGURATION_REQUIRED");
    expect(host.logs.some((line) => line.startsWith("warn:factory:"))).toBe(true);
  });

  it("does not register anything in cli-metadata mode", () => {
    const host = new FakeHost();
    host.registrationMode = "cli-metadata";
    registerFactoryPlugin(host, { reader: stubReader() });
    expect(host.methods).toEqual([]);
  });

  it.each(["discovery", "tool-discovery"])(
    "does not publish or register services in %s mode",
    (registrationMode) => {
      const host = new FakeHost();
      host.registrationMode = registrationMode;
      host.pluginConfig = {
        executable: "bd",
        workspaces: { dev: scratch },
        scheduler: { enabled: true },
      };

      const runtime = registerFactoryPlugin(host, { reader: stubReader() });

      expect(runtime.config).toBeUndefined();
      expect(host.methods).toEqual([]);
      expect(host.services).toEqual([]);
      expect(host.disposers).toEqual([]);
      expect(host.logs).toEqual([]);
    },
  );

  it("does not publish a full registration without a live runtime", () => {
    const host = new FakeHost();
    host.runtime = undefined;
    host.pluginConfig = {
      executable: "bd",
      workspaces: { dev: scratch },
      scheduler: { enabled: true },
    };

    registerFactoryPlugin(host, { reader: stubReader() });

    expect(host.methods).toEqual([]);
    expect(host.services).toEqual([]);
    expect(host.disposers).toEqual([]);
    expect(host.logs).toEqual([]);
  });

  it("declares reload turn handover, and disposes everything a handover interrupts", async () => {
    // The Gateway hands a running turn to the new generation at its next step
    // only when the manifest declares it (docs/plugins/sdk-runtime.md): a plugin
    // that keeps no per-turn state and releases what it started may claim it.
    const manifest = JSON.parse(
      readFileSync(new URL("../../../openclaw.plugin.json", import.meta.url), "utf8"),
    ) as { reload?: { turnHandover?: boolean } };
    expect(manifest.reload?.turnHandover).toBe(true);

    const root = join(scratch, "workspace-handover");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = { workspaces: { dev: root } };
    const runtime = registerFactoryPlugin(host, { reader: stubReader() });
    // A handover disposes mid-turn: the stop must settle and be repeatable.
    expect(host.disposers).toHaveLength(1);
    await Promise.all([runtime.stop(), host.disposers[0]!(), runtime.stop()]);
  });

  it("stops the snapshot service and runner on dispose", async () => {
    const root = join(scratch, "workspace-dispose");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = { workspaces: { dev: root } };

    const runtime = registerFactoryPlugin(host, { reader: stubReader() });
    expect(host.disposers).toHaveLength(1);

    await runtime.stop();
    await runtime.stop(); // idempotent
    await host.disposers[0]!();
  });

  it("defaults the executable and rejects malformed config values", () => {
    expect(readFactoryPluginConfig({}).config).toMatchObject({
      executable: "bd",
      workspaces: {},
      deliveryDefaults: {
        integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged" },
      },
      deliveryReconciler: { mode: "off", maxTransitionsPerPass: 3 },
      deliveryGithub: { botAllowlist: [] },
      deferrals: { autoWake: true, pollIntervalMs: 60_000 },
    });
    expect(readFactoryPluginConfig({
      delivery: { github: { botAllowlist: ["dependabot[bot]", "dependabot[bot]"] } },
    }).config?.deliveryGithub).toEqual({
      botAllowlist: ["dependabot[bot]"], maxCallsPerPass: 10, delegatedPollIntervalMinutes: 15,
    });
    expect(readFactoryPluginConfig({
      delivery: { github: { maxCallsPerPass: 50 } },
    }).config?.deliveryGithub.maxCallsPerPass).toBe(50);
    expect(readFactoryPluginConfig({
      delivery: { github: { botAllowlist: [""] } },
    }).error).toMatch(/delivery\.github\.botAllowlist/);
    expect(readFactoryPluginConfig({
      delivery: { github: { unknown: true } },
    }).error).toMatch(/delivery\.github\.unknown/);
    for (const maxCallsPerPass of [0, 51, 1.5, "10"]) {
      expect(readFactoryPluginConfig({
        delivery: { github: { maxCallsPerPass } },
      }).error).toMatch(/delivery\.github\.maxCallsPerPass/);
    }
    expect(readFactoryPluginConfig({
      delivery: { github: { delegatedPollIntervalMinutes: 30 } },
    }).config?.deliveryGithub.delegatedPollIntervalMinutes).toBe(30);
    for (const delegatedPollIntervalMinutes of [0, 1441, 1.5, "15"]) {
      expect(readFactoryPluginConfig({
        delivery: { github: { delegatedPollIntervalMinutes } },
      }).error).toMatch(/delivery\.github\.delegatedPollIntervalMinutes/);
    }
    expect(readFactoryPluginConfig({ deferrals: {} }).config?.deferrals).toEqual({
      autoWake: true,
      pollIntervalMs: 60_000,
    });
    expect(readFactoryPluginConfig({ deferrals: { autoWake: false, pollIntervalMs: 10_000 } })
      .config?.deferrals).toEqual({ autoWake: false, pollIntervalMs: 10_000 });
    expect(readFactoryPluginConfig({ deferrals: { autoWake: "yes" } }).error).toMatch(
      /deferrals\.autoWake/,
    );
    expect(readFactoryPluginConfig({ deferrals: { pollIntervalMs: 9_999 } }).error).toMatch(
      /deferrals\.pollIntervalMs/,
    );
    expect(readFactoryPluginConfig({ executable: "  " }).config?.executable).toBe("bd");
    expect(readFactoryPluginConfig({ executable: 5 }).error).toMatch(/executable/);
    expect(readFactoryPluginConfig({ workspaces: [] }).error).toMatch(/workspaces/);
    expect(readFactoryPluginConfig({ workspaces: { dev: "" } }).error).toMatch(/absolute root/);
    expect(readFactoryPluginConfig({ pollIntervalMs: 10 }).error).toMatch(/pollIntervalMs/);
    expect(readFactoryPluginConfig({}).config?.watch).toEqual({ enabled: true });
    expect(readFactoryPluginConfig({ watch: {} }).config?.watch).toEqual({ enabled: true });
    expect(readFactoryPluginConfig({ watch: { enabled: false } }).config?.watch).toEqual({
      enabled: false,
    });
    expect(readFactoryPluginConfig({ watch: { enabled: "no" } }).error).toMatch(/watch.enabled/);
    expect(readFactoryPluginConfig({ watch: [] }).error).toMatch(/watch must be an object/);
    expect(
      readFactoryPluginConfig({
        workspaces: { dev: "/tmp" },
        writes: { enabled: true, outboxFile: "relative.jsonl" },
      }).error,
    ).toMatch(/absolute/);
    const outbox = readFactoryPluginConfig({
      workspaces: { dev: "/tmp" },
      writes: { enabled: true, outboxFile: "/tmp/factory-outbox.jsonl" },
    });
    expect(outbox.config?.writes?.outboxFile).toBe("/tmp/factory-outbox.jsonl");
    const noOutbox = readFactoryPluginConfig({
      workspaces: { dev: "/tmp" },
      writes: { enabled: true },
    });
    expect(noOutbox.config?.writes?.outboxFile).toBeUndefined();
  });

  it("defaults writes to the CLI and rejects an HTTP opt-in without an endpoint", () => {
    const endpoint = { baseUrls: { dev: "http://127.0.0.1:7331" } };
    expect(readFactoryPluginConfig({
      executable: "bd",
      workspaces: { dev: "/tmp" },
      store: { transport: "http", http: endpoint },
    }).config?.store).toEqual({
      transport: "http",
      writeTransport: "cli",
      http: { ...endpoint, portBase: 7331, portWindow: 100, serve: { enabled: true } },
    });
    expect(readFactoryPluginConfig({
      executable: "bd",
      workspaces: { dev: "/tmp" },
      store: { transport: "http", writeTransport: "http", http: endpoint },
    }).config?.store?.writeTransport).toBe("http");
    expect(readFactoryPluginConfig({
      executable: "bd",
      workspaces: { dev: "/tmp" },
      store: { writeTransport: "stdio" },
    }).error).toMatch(/store\.writeTransport/);
    // HTTP writes are an explicit opt-in; an omitted read transport inherits
    // the auto default and keeps the CLI fallback.
    expect(readFactoryPluginConfig({
      executable: "bd",
      workspaces: { dev: "/tmp" },
      store: { writeTransport: "http", http: endpoint },
    }).config?.store).toMatchObject({
      transport: "auto",
      writeTransport: "http",
      http: endpoint,
    });
  });

  it("reports the CLI fallback until default auto provisioning binds HTTP", () => {
    const root = join(scratch, "workspace");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = { executable: "bd", workspaces: { dev: root } };

    registerFactoryPlugin(host, { reader: stubReader() });

    expect(host.logs.some((line) => line.startsWith("info:factory: store transport cli ("))).toBe(true);
    expect(host.logs).toContain("info:factory: write transport cli (read-only)");
    expect(host.logs).not.toContain("info:factory: store transport http (no capabilities, unprobed)");
  });

  it("opens endpoint persistence for default auto provisioning, but not for opt-outs", () => {
    const openKeyedStoreV2 = vi.fn(() => ({
      lookup: vi.fn(async () => undefined),
      register: vi.fn(async () => undefined),
      entries: vi.fn(async () => []),
      delete: vi.fn(async () => undefined),
    }));
    const runtime = { state: { openKeyedStoreV2 } } as unknown as FactoryPluginHost["runtime"];
    const rootA = join(scratch, "workspace-a");
    const rootB = join(scratch, "workspace-b");
    mkdirSync(rootA);
    mkdirSync(rootB);

    const automatic = new FakeHost();
    automatic.runtime = runtime;
    automatic.pluginConfig = { workspaces: { alpha: rootA, beta: rootB } };
    registerFactoryPlugin(automatic, { reader: stubReader() });
    expect(openKeyedStoreV2).toHaveBeenCalledWith({
      namespace: "factory-endpoints",
      retention: "retained",
    });

    openKeyedStoreV2.mockClear();
    const cli = new FakeHost();
    cli.runtime = runtime;
    cli.pluginConfig = { workspaces: { alpha: rootA }, store: { transport: "cli" } };
    registerFactoryPlugin(cli, { reader: stubReader() });
    expect(openKeyedStoreV2).not.toHaveBeenCalledWith({
      namespace: "factory-endpoints",
      retention: "retained",
    });

    const disabledServe = new FakeHost();
    disabledServe.runtime = runtime;
    disabledServe.pluginConfig = {
      workspaces: { alpha: rootA },
      store: { http: { baseUrls: {}, serve: { enabled: false } } },
    };
    registerFactoryPlugin(disabledServe, { reader: stubReader() });
    expect(openKeyedStoreV2).not.toHaveBeenCalledWith({
      namespace: "factory-endpoints",
      retention: "retained",
    });
  });

  it("uses HTTP reads with CLI writes from base URLs alone", async () => {
    const root = join(scratch, "workspace");
    mkdirSync(root);
    const server: Server = createServer((request, response) => {
      request.resume();
      response.setHeader("content-type", "application/json");
      if ((request.url ?? "").startsWith("/v0/beads/context")) {
        response.end(JSON.stringify({
          api_version: "v0",
          bd_version: "1.3.4",
          schema_version: 7,
          capabilities: ["issues.list", "issues.get", "issues.update", "issues.create", "issues.addComment"],
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ code: "not_found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const host = new FakeHost();
      host.pluginConfig = {
        executable: "bd",
        workspaces: { dev: root },
        writes: { enabled: true, workspaces: ["dev"] },
        store: { http: { baseUrls: { dev: `http://127.0.0.1:${port}` } } },
      };

      registerFactoryPlugin(host, { reader: stubReader() });

      // No explicit transport: base URLs select auto reads and keep the CLI
      // for mutations, which are the only path that runs bd hooks.
      expect(host.logs.some((line) => line.includes("factory: store transport http reads/cli writes"))).toBe(true);
      expect(host.logs).toContain("info:factory: write transport cli");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("keeps a read-only plugin free of writes when the server advertises them", async () => {
    const root = join(scratch, "workspace");
    mkdirSync(root);
    const requested: string[] = [];
    const server: Server = createServer((request, response) => {
      requested.push(request.url ?? "");
      request.resume();
      response.setHeader("content-type", "application/json");
      if ((request.url ?? "").startsWith("/v0/beads/context")) {
        response.end(JSON.stringify({
          api_version: "v0",
          bd_version: "1.3.4",
          schema_version: 7,
          capabilities: ["issues.list", "issues.get", "issues.update", "issues.create", "issues.addComment"],
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ code: "not_found" }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = server.address() as AddressInfo;
      const host = new FakeHost();
      host.pluginConfig = {
        executable: "bd",
        workspaces: { dev: root },
        store: {
          transport: "http",
          http: { baseUrls: { dev: `http://127.0.0.1:${port}` } },
        },
      };

      registerFactoryPlugin(host, { reader: stubReader() });

      // Store adoption is an explicit, separate decision surface, not a store
      // mutation; the write surface stays absent.
      expect(host.methods.filter((entry) => entry.method.startsWith("factory.write."))).toEqual([]);
      expect(host.methods.filter((entry) => entry.method.startsWith("factory.boards."))).toEqual([]);
      expect(host.methods.map((entry) => entry.method)).not.toContain("factory.viewer.worktrees.source");
      expect(host.logs).toContain("info:factory: write transport cli (read-only)");
      expect(host.logs).toContain("info:factory: store transport http (no capabilities, unprobed)");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("validates delivery defaults before plugin load", () => {
    expect(readFactoryPluginConfig({
      delivery: {
        defaults: {
          review: { maxRounds: 9 },
          pullRequest: { merge: "automatic", method: "squash" },
        },
      },
    }).config?.deliveryDefaults).toMatchObject({
      review: { maxRounds: 9 },
      pullRequest: { merge: "automatic", method: "squash" },
    });
    expect(readFactoryPluginConfig({
      delivery: { defaults: { integration: { execution: "manual", trigger: "explicit" } } },
    }).config?.deliveryDefaults.integration).toEqual({
      execution: "manual", trigger: "explicit", handoff: "staged",
    });
    expect(readFactoryPluginConfig({
      delivery: { defaults: { integration: { execution: "manual", trigger: "automatic" } } },
    }).error).toMatch(/automatic trigger/i);
    expect(readFactoryPluginConfig({
      delivery: { defaults: { targetBranch: "../bad" } },
    }).error).toMatch(/target_branch/i);
    expect(readFactoryPluginConfig({
      delivery: { defaults: { targetBranch: 5 } },
    }).error).toMatch(/target_branch/i);
    expect(readFactoryPluginConfig({
      delivery: { defaults: { review: { maxRounds: 21 } } },
    }).error).toMatch(/maxRounds/);
    expect(readFactoryPluginConfig({
      delivery: { defaults: { pullRequest: { method: "fast-forward" } } },
    }).error).toMatch(/pullRequest.method/);
  });

  it("validates Gateway-local delivery reconciler settings", () => {
    expect(readFactoryPluginConfig({}).config?.deliveryReconciler).toEqual({
      mode: "off",
      maxTransitionsPerPass: 3,
    });
    for (const mode of ["off", "observe", "apply"] as const) {
      expect(readFactoryPluginConfig({
        delivery: { reconciler: { mode } },
      }).config?.deliveryReconciler).toEqual({ mode, maxTransitionsPerPass: 3 });
    }
    expect(readFactoryPluginConfig({
      delivery: { reconciler: { maxTransitionsPerPass: 20 } },
    }).config?.deliveryReconciler).toEqual({ mode: "off", maxTransitionsPerPass: 20 });
    expect(readFactoryPluginConfig({
      delivery: { reconciler: { mode: "auto" } },
    }).error).toBe("delivery.reconciler.mode must be off, observe or apply");
    for (const value of [0, 21, 2.5, "3"]) {
      expect(readFactoryPluginConfig({
        delivery: { reconciler: { maxTransitionsPerPass: value } },
      }).error).toBe("delivery.reconciler.maxTransitionsPerPass must be an integer from 1 to 20");
    }
    expect(readFactoryPluginConfig({
      delivery: { reconciler: { unknown: true } },
    }).error).toMatch(/delivery\.reconciler\.unknown/);
  });

  it("defaults store discovery off and bounds every opt-in walker setting", () => {
    expect(readFactoryPluginConfig({}).config?.store).toMatchObject({
      transport: "auto",
      writeTransport: "cli",
      http: { portBase: 7331, portWindow: 100, baseUrls: {}, serve: { enabled: true } },
    });
    expect(readFactoryPluginConfig({ store: { discovery: {} } }).config?.store?.discovery).toEqual({
      enabled: false,
      mode: "direct",
      maxDepth: 3,
      maxDirectories: 2_000,
      timeoutMs: 2_000,
      ignore: [],
    });
    expect(readFactoryPluginConfig({ store: { discovery: { maxDepth: 9 } } }).error).toMatch(/maxDepth/);
    expect(readFactoryPluginConfig({ store: { discovery: { maxDirectories: 20_001 } } }).error).toMatch(/maxDirectories/);
    expect(readFactoryPluginConfig({ store: { discovery: { timeoutMs: 10_001 } } }).error).toMatch(/timeoutMs/);
    expect(readFactoryPluginConfig({ store: { discovery: { ignore: ["../escape"] } } }).error).toMatch(/ignore/);
    expect(readFactoryPluginConfig({ store: { discovery: { mode: "all" } } }).error).toMatch(/mode/);
  });

  it("requires the Dolt server, keeps it loopback-only and version-pinned", () => {
    expect(readFactoryPluginConfig({}).config?.store?.dolt).toBeUndefined();
    expect(readFactoryPluginConfig({ store: { dolt: {} } }).config?.store?.dolt).toEqual({
      host: "127.0.0.1",
      executable: "dolt",
    });
    expect(
      readFactoryPluginConfig({ store: { dolt: { port: 3307, executable: "/opt/dolt/bin/dolt" } } })
        .config?.store?.dolt,
    ).toEqual({
      host: "127.0.0.1",
      port: 3307,
      executable: "/opt/dolt/bin/dolt",
    });
    // A stale `server` value from an older config keeps working; anything else
    // names the mode that no longer exists instead of silently starting.
    expect(readFactoryPluginConfig({ store: { dolt: { mode: "server" } } }).config?.store?.dolt).toEqual({
      host: "127.0.0.1",
      executable: "dolt",
    });
    expect(readFactoryPluginConfig({ store: { dolt: { mode: "embedded" } } }).error).toMatch(
      /store\.dolt\.mode is no longer supported/,
    );
    expect(readFactoryPluginConfig({ store: { dolt: { mode: "proxied" } } }).error).toMatch(
      /store\.dolt\.mode/,
    );
    expect(readFactoryPluginConfig({ store: { dolt: { host: "0.0.0.0" } } }).error).toMatch(/loopback/);
    expect(readFactoryPluginConfig({ store: { dolt: { port: 70_000 } } }).error).toMatch(
      /store\.dolt\.port/,
    );
    expect(readFactoryPluginConfig({ store: { dolt: { executable: "  " } } }).error).toMatch(
      /store\.dolt\.executable/,
    );
    expect(readFactoryPluginConfig({ store: { dolt: "server" } }).error).toMatch(/store\.dolt/);
  });

  it("validates configurable scheduler recovery thresholds", () => {
    expect(readFactoryPluginConfig({ scheduler: { enabled: true } }).config?.scheduler).toMatchObject({
      recovery: { autoBlockOnExhaustion: true },
    });
    expect(readFactoryPluginConfig({ scheduler: { enabled: true } }).config?.scheduler?.nudge).toBeUndefined();
    expect(readFactoryPluginConfig({
      scheduler: { recovery: { autoBlockOnExhaustion: false } },
    }).config?.scheduler?.recovery).toEqual({ autoBlockOnExhaustion: false });
    expect(readFactoryPluginConfig({
      scheduler: { recovery: { autoBlockOnExhaustion: "yes" } },
    }).error).toMatch(/scheduler\.recovery\.autoBlockOnExhaustion/);
    expect(readFactoryPluginConfig({
      scheduler: { nudge: {
        enabled: false,
        idleMinutes: 5,
        inProgressMinutes: 15,
        maxPerTicket: 4,
        cooldownMinutes: 10,
      } },
    }).config?.scheduler?.nudge).toEqual({
      enabled: false,
      idleMinutes: 5,
      inProgressMinutes: 15,
      maxPerTicket: 4,
      cooldownMinutes: 10,
    });
    expect(readFactoryPluginConfig({ scheduler: { nudge: {} } }).config?.scheduler?.nudge).toEqual({
      enabled: true, idleMinutes: 15, inProgressMinutes: 30, maxPerTicket: 2, cooldownMinutes: 30,
    });
    for (const nudge of [
      { enabled: "yes" }, { idleMinutes: -1 }, { idleMinutes: 1.5 },
      { inProgressMinutes: 525_601 }, { maxPerTicket: 0 }, { cooldownMinutes: "30" },
      { unknown: true },
    ]) {
      expect(readFactoryPluginConfig({ scheduler: { nudge } }).error).toMatch(/scheduler\.nudge/);
    }
  });

  it("validates scheduler no-checkout concurrency with a conservative default", () => {
    expect(readFactoryPluginConfig({ scheduler: {} }).config?.scheduler?.noCheckout)
      .toEqual({ maxConcurrent: 1 });
    expect(readFactoryPluginConfig({ scheduler: {
      noCheckout: { maxConcurrent: 0 },
    } }).config?.scheduler?.noCheckout).toEqual({ maxConcurrent: 0 });
    for (const noCheckout of [
      "yes", { maxConcurrent: -1 }, { maxConcurrent: 1.5 },
      { maxConcurrent: 33 }, { unknown: true },
    ]) {
      expect(readFactoryPluginConfig({ scheduler: { noCheckout } }).error)
        .toMatch(/scheduler\.noCheckout/);
    }
  });

  it("defaults sessions.worktree to off and validates the opt-in", () => {
    // Omitted sessions stay omitted; the gateway applies the off default.
    expect(readFactoryPluginConfig({}).config?.sessions).toBeUndefined();
    expect(readFactoryPluginConfig({ sessions: {} }).config?.sessions?.worktree).toBe("off");
    expect(
      readFactoryPluginConfig({
        sessions: { worktree: "auto", worktreeBaseRef: "main", worktreeName: "ticket" },
      }).config?.sessions,
    ).toMatchObject({ worktree: "auto", worktreeBaseRef: "main", worktreeName: "ticket" });
    expect(readFactoryPluginConfig({ sessions: { worktree: "sometimes" } }).error).toMatch(
      /sessions\.worktree/,
    );
    expect(readFactoryPluginConfig({ sessions: { worktreeName: "Not Valid" } }).error).toMatch(
      /worktreeName/,
    );
    expect(
      readFactoryPluginConfig({ sessions: { worktreeBaseRef: "two words" } }).error,
    ).toMatch(/worktreeBaseRef/);
    // A manual Start opens its session unless the operator opts out.
    expect(readFactoryPluginConfig({ sessions: {} }).config?.sessions?.openAfterStart).toBe(true);
    expect(
      readFactoryPluginConfig({ sessions: { openAfterStart: false } }).config?.sessions
        ?.openAfterStart,
    ).toBe(false);
    expect(readFactoryPluginConfig({ sessions: { openAfterStart: "no" } }).error).toMatch(
      /sessions\.openAfterStart/,
    );
  });

  it("defaults departure archival on with a one-minute quiet window", () => {
    expect(readFactoryPluginConfig({ sessions: {} }).config?.sessions).toMatchObject({
      archiveOnDeparture: true,
      archiveOnDepartureIdleMs: 60_000,
    });
    expect(
      readFactoryPluginConfig({
        sessions: { archiveOnDeparture: false, archiveOnDepartureIdleMs: 5_000 },
      }).config?.sessions,
    ).toMatchObject({ archiveOnDeparture: false, archiveOnDepartureIdleMs: 5_000 });
  });

  it("rejects invalid departure archive settings with a clear message", () => {
    expect(
      readFactoryPluginConfig({ sessions: { archiveOnDeparture: "no" } }).error,
    ).toBe("sessions.archiveOnDeparture must be a boolean");
    for (const idleMs of [-1, 1.5, 86_400_001, "60000"]) {
      expect(
        readFactoryPluginConfig({ sessions: { archiveOnDepartureIdleMs: idleMs } }).error,
      ).toMatch(/sessions\.archiveOnDepartureIdleMs must be a whole number/);
    }
  });
});

describe("dated deferral background registration", () => {
  it("registers independently of a disabled scheduler", () => {
    const root = join(scratch, "wake-service");
    mkdirSync(root);
    const host = new FakeHost();
    host.pluginConfig = {
      workspaces: { dev: root },
      scheduler: { enabled: false },
      deferrals: { autoWake: true },
    };
    registerFactoryPlugin(host, { reader: stubReader() });
    expect(host.services.map((service) => service.id)).toEqual([
      "factory-snapshot-events",
      "factory-scheduler",
      "factory-defer-wake",
    ]);
  });

  it("reads autoWake from live settings with a loaded fallback", () => {
    const runtime = (autoWake: unknown) => ({
      config: {
        current: () => ({
          plugins: { entries: { factory: { config: { deferrals: { autoWake } } } } },
        }),
      },
    }) as unknown as NonNullable<FactoryPluginHost["runtime"]>;
    const loaded = { autoWake: true, pollIntervalMs: 60_000 };
    expect(readLiveAutoWake(runtime(false), loaded)).toBe(false);
    expect(readLiveAutoWake(runtime("yes"), loaded)).toBe(true);
  });
});

describe("live departure archive settings", () => {
  const runtime = (sessions: unknown) =>
    ({
      config: {
        current: () => ({ plugins: { entries: { factory: { config: { sessions } } } } }),
      },
    }) as unknown as NonNullable<FactoryPluginHost["runtime"]>;

  it("reads the switch per pass instead of the config loaded at startup", () => {
    const loaded = {
      group: "",
      openAfterStart: true,
      wakeUpEnabled: true,
      archiveOnDeparture: true,
      archiveOnDepartureIdleMs: 60_000,
    };
    expect(readLiveArchivePolicy(runtime({ archiveOnDeparture: false }), loaded)).toEqual({
      enabled: false,
      idleMs: 60_000,
    });
    expect(
      readLiveArchivePolicy(runtime({ archiveOnDepartureIdleMs: 5_000 }), loaded),
    ).toEqual({ enabled: true, idleMs: 5_000 });
  });

  it("falls back to the loaded settings for missing or invalid live values", () => {
    const loaded = {
      group: "",
      openAfterStart: true,
      wakeUpEnabled: true,
      archiveOnDeparture: false,
      archiveOnDepartureIdleMs: 7_000,
    };
    expect(readLiveArchivePolicy(runtime(undefined), loaded)).toEqual({
      enabled: false,
      idleMs: 7_000,
    });
    expect(
      readLiveArchivePolicy(runtime({ archiveOnDeparture: "yes", archiveOnDepartureIdleMs: -5 }), loaded),
    ).toEqual({ enabled: false, idleMs: 7_000 });
  });

  it("resolves one session group, empty when unset, and bounds the name", () => {
    expect(readFactoryPluginConfig({ sessions: {} }).config?.sessions?.group).toBe("");
    expect(readFactoryPluginConfig({}).config?.sessions).toBeUndefined();
    expect(
      readFactoryPluginConfig({ sessions: { group: "  Factory work  " } }).config?.sessions?.group,
    ).toBe("Factory work");
    // Only whitespace trims to empty, which means ungrouped.
    expect(readFactoryPluginConfig({ sessions: { group: "   " } }).config?.sessions?.group).toBe("");
    expect(readFactoryPluginConfig({ sessions: { group: 5 } }).error).toMatch(/sessions\.group/);
    expect(
      readFactoryPluginConfig({ sessions: { group: "x".repeat(41) } }).error,
    ).toMatch(/sessions\.group/);
    expect(
      readFactoryPluginConfig({ sessions: { group: "a\u0001b" } }).error,
    ).toMatch(/control characters/);
  });

  it("declares one session group key and no legacy grouping pair", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../../openclaw.plugin.json", import.meta.url), "utf8"),
    ) as {
      configSchema: {
        properties: {
          sessions: { properties: Record<string, unknown>; additionalProperties?: boolean };
        };
      };
    };
    const sessions = manifest.configSchema.properties.sessions;
    expect(Object.keys(sessions.properties).sort()).toContain("group");
    expect(sessions.properties).not.toHaveProperty("groupTicketWork");
    expect(sessions.properties).not.toHaveProperty("groupName");
    expect(sessions.additionalProperties).toBe(false);
  });
});

describe("prompt actions config", () => {
  it.each([{}, { prompts: {} }, { prompts: { startWork: "custom" } }])(
    "resolves omitted actions to the shared defaults: %j",
    async (config) => {
      const { default: defaults } = await import("../../shared/default-prompt-actions.json");
      const parsed = readFactoryPluginConfig(config);
      expect(parsed.error).toBeUndefined();
      expect(parsed.config?.prompts?.actions).toEqual(defaults);
      expect(defaults.map((action) => action.title)).toEqual(["Check status", "Decompose"]);
      expect(readFactoryPluginConfig({ prompts: { actions: defaults } }).error).toBeUndefined();
    },
  );

  it.each([undefined, {}, { actions: [] }, {
    actions: [{ title: "Custom", text: "Read {{ticketId}}" }],
  }])("advertises exactly the effective actions through capabilities: %j", async (prompts) => {
    const host = new FakeHost();
    host.pluginConfig = prompts === undefined ? {} : { prompts };
    const runtime = registerFactoryPlugin(host, { reader: stubReader() });
    const entry = host.methods.find((item) => item.method === "factory.viewer.workspaces.list")!;
    const payload = await new Promise<any>((resolve) => {
      void entry.handler({
        params: {},
        client: { connect: { scopes: ["operator.read"] } },
        respond: (ok, value) => { expect(ok).toBe(true); resolve(value); },
      });
    });
    expect(payload.prompts.actions).toEqual(runtime.config?.prompts?.actions);
    await runtime.stop();
  });

  it("allows disabling defaults without affecting other prompt overrides", () => {
    expect(readFactoryPluginConfig({ prompts: { actions: [], startWork: "custom" } })
      .config?.prompts).toEqual({ actions: [], startWork: "custom" });
  });

  it("accepts a valid list and defaults confirm to false", async () => {
    const { readFactoryPluginConfig } = await import("./plugin.ts");
    const parsed = readFactoryPluginConfig({
      prompts: {
        actions: [
          { icon: "search", title: "Check status", text: "check {{ticketId}}" },
          { title: "Second", text: "do it", confirm: true },
        ],
      },
    });
    expect(parsed.error).toBeUndefined();
    expect(parsed.config?.prompts?.actions).toEqual([
      { icon: "search", title: "Check status", text: "check {{ticketId}}", confirm: false },
      { title: "Second", text: "do it", confirm: true },
    ]);
  });

  it("rejects malformed entries", async () => {
    const { readFactoryPluginConfig } = await import("./plugin.ts");
    const bad = [
      { actions: "nope" },
      { actions: [null] },
      { actions: [{ title: "", text: "x" }] },
      { actions: [{ title: "a", text: "" }] },
      { actions: [{ title: "a", text: "x" }, { title: "a", text: "y" }] },
      { actions: [{ title: "a", text: "x", confirm: "yes" }] },
      { actions: Array.from({ length: 21 }, (_, index) => ({ title: `t${index}`, text: "x" })) },
    ];
    for (const prompts of bad) {
      const parsed = readFactoryPluginConfig({ prompts });
      expect(parsed.error, JSON.stringify(prompts).slice(0, 40)).toBeTruthy();
    }
  });
});
