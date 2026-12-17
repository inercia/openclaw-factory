import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { registerFactoryPlugin } from "./plugin.ts";
import type { FactoryPluginHost } from "./host.ts";
import type { FactoryPromptHookHandler } from "../delivery/workflow-guidance.ts";
import type { FactoryViewerRequest } from "../gateway/register.ts";
import type { FactoryReadRequest, FactoryReadResult } from "../store/runner.ts";
import type { FactoryStoreReader } from "../store/workspaces.ts";
import type {
  FactorySchedulerCronCreate,
  FactorySchedulerCronJob,
  FactorySchedulerCronPatch,
  FactorySchedulerCronService,
} from "../scheduler/scheduler-automation-declare.ts";

type RegisteredService = Parameters<NonNullable<FactoryPluginHost["registerService"]>>[0];

class LifecycleHost implements FactoryPluginHost {
  readonly methods = new Map<string, (request: FactoryViewerRequest) => Promise<void> | void>();
  readonly services = new Map<string, RegisteredService>();
  readonly disposers: (() => void | Promise<void>)[] = [];
  readonly logs: string[] = [];
  registrationMode = "full";
  pluginConfig: Record<string, unknown>;
  runtime?: FactoryPluginHost["runtime"];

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

  constructor(pluginConfig: Record<string, unknown>) {
    this.pluginConfig = pluginConfig;
  }

  registerGatewayMethod(
    method: string,
    handler: (request: FactoryViewerRequest) => Promise<void> | void,
  ): void {
    this.methods.set(method, handler);
  }

  on(_hook: "before_prompt_build", _handler: FactoryPromptHookHandler): void {}

  registerService(service: RegisteredService): void {
    this.services.set(service.id, service);
  }

  service(id = "factory-scheduler"): RegisteredService {
    const service = this.services.get(id);
    if (!service) throw new Error(`missing service ${id}`);
    return service;
  }

  async stopRuntime(): Promise<void> {
    await Promise.all(this.disposers.map((dispose) => dispose()));
  }
}

class RetainedState {
  private readonly values = new Map<string, unknown>();

  readonly store = {
    lookup: vi.fn(async (key: string) => this.values.get(key)),
    register: vi.fn(async (key: string, value: unknown) => {
      this.values.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      this.values.delete(key);
    }),
  };
}

class LifecycleCron implements FactorySchedulerCronService {
  readonly jobs = new Map<string, FactorySchedulerCronJob>();
  failure?: string;

  async list(): Promise<FactorySchedulerCronJob[]> {
    if (this.failure) throw new Error(this.failure);
    return [...this.jobs.values()].map((job) => structuredClone(job));
  }

  async add(input: FactorySchedulerCronCreate): Promise<FactorySchedulerCronJob> {
    const job: FactorySchedulerCronJob = {
      ...structuredClone(input),
      id: `managed:${this.jobs.size + 1}`,
      state: { lastTriggerEvalAtMs: Date.now(), consecutiveErrors: 0 },
      lastRunStatus: "ok",
      lastRunAtMs: Date.now() - 1,
    };
    this.jobs.set(job.id, job);
    return structuredClone(job);
  }

  async update(id: string, patch: FactorySchedulerCronPatch): Promise<FactorySchedulerCronJob> {
    const existing = this.jobs.get(id);
    if (!existing) throw new Error(`missing automation ${id}`);
    const job = { ...existing, ...structuredClone(patch) };
    this.jobs.set(id, job);
    return structuredClone(job);
  }

  async remove(id: string): Promise<{ removed: boolean }> {
    return { removed: this.jobs.delete(id) };
  }

  managed(): FactorySchedulerCronJob {
    const jobs = [...this.jobs.values()].filter(
      (job) => job.declarationKey === "factory:scheduler",
    );
    if (jobs.length !== 1) throw new Error(`expected one managed automation, found ${jobs.length}`);
    return jobs[0]!;
  }
}

interface ScheduledRun {
  readonly id: string;
  readonly run: () => void | Promise<unknown>;
  readonly everyMs?: number;
  cancelled: boolean;
}

class LifecycleTimer {
  readonly signal = new AbortController().signal;
  readonly tasks: ScheduledRun[] = [];
  readonly stops = vi.fn(async () => {
    await this.retirement;
  });
  private retirement: Promise<void> = Promise.resolve();

  retireAfter(promise: Promise<void>): void {
    this.retirement = promise;
  }

  readonly schedule = vi.fn((input: {
    id: string;
    run: () => void | Promise<unknown>;
    everyMs?: number;
  }) => {
    const task: ScheduledRun = { ...input, cancelled: false };
    this.tasks.push(task);
    return {
      cancel: () => { task.cancelled = true; },
      stop: async () => this.stops(),
    };
  });

  task(id: string): ScheduledRun {
    const task = this.tasks.find((candidate) => candidate.id === id);
    if (!task) throw new Error(`missing timer task ${id}`);
    return task;
  }

  async fire(task: ScheduledRun): Promise<void> {
    if (!task.cancelled) await task.run();
  }
}

function lifecycleReader(root: string, listReads: { count: number }): FactoryStoreReader {
  return {
    read: async <T>(
      _workspaceId: string,
      request: FactoryReadRequest,
    ): Promise<FactoryReadResult<T>> => {
      let value: unknown = [];
      if (request.command === "where") {
        value = {
          path: join(root, ".beads"),
          database_path: join(root, ".beads", "dolt"),
          schema_version: 1,
        };
      } else if (request.command === "context") {
        value = {
          bd_version: "1.3.4",
          beads_dir: join(root, ".beads"),
          dolt_mode: "server",
          is_redirected: false,
          is_worktree: false,
          project_id: "11111111-1111-4111-8111-111111111111",
          schema_version: 1,
        };
      } else if (request.command === "version") {
        value = "bd version 1.3.4 (abcdef0)";
      } else if (request.command === "list") {
        listReads.count += 1;
      }
      return { ok: true, value: value as T, durationMs: 1 };
    },
  };
}

function pluginConfig(root: string, dispatchInterval = "1m"): Record<string, unknown> {
  return {
    executable: "bd",
    workspaces: { dev: root },
    scheduler: {
      enabled: true,
      capacity: 2,
      pollIntervalMs: 5_000,
      agentId: "programador",
      dispatchInterval,
    },
  };
}

function runtimeFixture(config: Record<string, unknown>, state: RetainedState): FactoryPluginHost["runtime"] {
  return {
    config: {
      current: () => ({
        agents: {
          entries: { programador: {} },
          defaults: { systemAgent: { agentId: "programador" } },
        },
        plugins: { entries: { factory: { config } } },
      }),
    },
    state: {
      openKeyedStoreV2: vi.fn(() => state.store),
    },
    agent: {
      session: {
        listSessionEntries: vi.fn(() => []),
        getSessionEntryAsync: vi.fn(async () => undefined),
        prepareSessionEntryPatch: vi.fn(async () => ({})),
      },
    },
    subagent: {
      run: vi.fn(async () => ({ runId: "run:smoke", sessionKey: "agent:programador:smoke" })),
      waitForRun: vi.fn(async () => ({ status: "ok" })),
    },
    worktrees: {
      resolveCheckoutRoot: vi.fn(async () => join(tmpdir(), "factory-lifecycle-worktrees")),
      create: vi.fn(async () => ({
        id: "smoke",
        path: join(tmpdir(), "factory-lifecycle-worktrees", "smoke"),
        branch: "openclaw/smoke",
      })),
    },
  } as unknown as FactoryPluginHost["runtime"];
}

function call(
  host: LifecycleHost,
  method: string,
  params: Record<string, unknown>,
  scopes: readonly string[] = ["operator.read"],
): Promise<{ ok: boolean; payload?: any; error?: { code: string; message: string } }> {
  const handler = host.methods.get(method);
  if (!handler) throw new Error(`missing method ${method}`);
  return new Promise((resolve) => {
    void handler({
      params,
      client: { connect: { scopes: [...scopes] } },
      respond: (ok, payload, error) => resolve({ ok, payload, error }),
    });
  });
}

async function settles(promise: Promise<unknown>): Promise<boolean> {
  return Promise.race([
    promise.then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 10)),
  ]);
}

describe("scheduler lifecycle smoke", () => {
  it("keeps a live scheduler bound across repeated preparation-only loads", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "factory-scheduler-preparation-")), "workspace");
    mkdirSync(join(root, ".beads"), { recursive: true });
    const state = new RetainedState();
    const cron = new LifecycleCron();
    const listReads = { count: 0 };
    const reader = lifecycleReader(root, listReads);
    const liveConfig = pluginConfig(root);
    const liveHost = new LifecycleHost(liveConfig);
    liveHost.runtime = runtimeFixture(liveConfig, state);
    const liveRuntime = registerFactoryPlugin(liveHost, { reader });
    const timer = new LifecycleTimer();
    await liveHost.service().start({ scheduler: timer, getCron: () => cron });
    await call(liveHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const preparedConfig = pluginConfig(join(root, `prepared-${attempt}`));
      const preparationHost = new LifecycleHost(preparedConfig);
      preparationHost.registrationMode = attempt % 2 === 0 ? "tool-discovery" : "discovery";
      preparationHost.runtime = runtimeFixture(preparedConfig, state);
      registerFactoryPlugin(preparationHost, { reader });
      expect(preparationHost.methods.size).toBe(0);
      expect(preparationHost.services.size).toBe(0);
      expect(preparationHost.logs).toEqual([]);
    }

    const runtimeLessHost = new LifecycleHost(pluginConfig(join(root, "runtime-less")));
    registerFactoryPlugin(runtimeLessHost, { reader });
    expect(runtimeLessHost.methods.size).toBe(0);
    expect(runtimeLessHost.services.size).toBe(0);
    expect(runtimeLessHost.logs).toEqual([]);

    const status = await call(liveHost, "factory.scheduler.status", { workspaceId: "dev" });
    const started = await call(liveHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);
    const automation = await call(liveHost, "factory.scheduler.automation.check", {
      workspaceId: "dev",
    });
    const viewer = await call(liveHost, "factory.viewer.workspaces.list", {});
    expect(status.payload.scheduler).toMatchObject({ state: "playing", workspaceId: "dev" });
    expect(started.payload.scheduler).toMatchObject({ state: "playing" });
    expect(automation.payload.automation).toMatchObject({ state: "declared", health: "healthy" });
    expect(viewer.payload.workspaces).toEqual([
      expect.objectContaining({ id: "dev" }),
    ]);
    expect(timer.tasks.filter((task) => task.id === "factory-scheduler-tick")).toHaveLength(1);
    expect(liveHost.logs.join("\n")).not.toContain("service is not started");

    await liveHost.service().stop!();
    await liveRuntime.stop();
  });

  it("publishes a successor only after its scheduler service starts", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "factory-scheduler-registration-")), "workspace");
    mkdirSync(join(root, ".beads"), { recursive: true });
    const state = new RetainedState();
    const cron = new LifecycleCron();
    const reader = lifecycleReader(root, { count: 0 });
    const config = pluginConfig(root);

    const firstHost = new LifecycleHost(config);
    firstHost.runtime = runtimeFixture(config, state);
    const firstRuntime = registerFactoryPlugin(firstHost, { reader });
    const firstTimer = new LifecycleTimer();
    await firstHost.service().start({ scheduler: firstTimer, getCron: () => cron });
    await call(firstHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);

    const failedHost = new LifecycleHost(config);
    failedHost.runtime = runtimeFixture(config, state);
    const failedRuntime = registerFactoryPlugin(failedHost, { reader });
    const beforeFailedStart = await call(failedHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(beforeFailedStart.payload.scheduler).toMatchObject({ state: "playing" });

    const failedTimer = new LifecycleTimer();
    vi.spyOn(failedTimer, "schedule").mockImplementationOnce(() => {
      throw new Error("successor timer failed to start");
    });
    await expect(failedHost.service().start({
      scheduler: failedTimer,
      getCron: () => cron,
    })).rejects.toThrow("successor timer failed to start");
    const afterFailedStart = await call(failedHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(afterFailedStart.payload.scheduler).toMatchObject({ state: "playing" });
    expect(firstTimer.tasks.filter((task) => task.id === "factory-scheduler-tick" && !task.cancelled))
      .toHaveLength(1);

    const replacementConfig = pluginConfig(root, "2m");
    const replacementHost = new LifecycleHost(replacementConfig);
    replacementHost.runtime = runtimeFixture(replacementConfig, state);
    const replacementRuntime = registerFactoryPlugin(replacementHost, { reader });
    const beforeReplacementStart = await call(replacementHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(beforeReplacementStart.payload.scheduler).toMatchObject({ state: "playing" });
    await replacementHost.service().start({
      scheduler: new LifecycleTimer(),
      getCron: () => cron,
    });
    const afterReplacementStart = await call(firstHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(afterReplacementStart.payload.scheduler).toMatchObject({ state: "playing" });
    expect(firstTimer.tasks.every((task) => task.cancelled)).toBe(true);

    await replacementHost.service().stop!();
    await replacementRuntime.stop();
    await failedRuntime.stop();
    await firstRuntime.stop();
  });

  it("does not publish a fenced overlapping scheduler start", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "factory-scheduler-overlap-")), "workspace");
    mkdirSync(join(root, ".beads"), { recursive: true });
    const state = new RetainedState();
    const cron = new LifecycleCron();
    const reader = lifecycleReader(root, { count: 0 });
    const liveConfig = pluginConfig(root);
    const liveHost = new LifecycleHost(liveConfig);
    liveHost.runtime = runtimeFixture(liveConfig, state);
    const liveRuntime = registerFactoryPlugin(liveHost, { reader });
    await liveHost.service().start({ scheduler: new LifecycleTimer(), getCron: () => cron });
    await call(liveHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);

    const delayedConfig = pluginConfig(root, "2m");
    delayedConfig.workspaces = { delayed: root };
    const delayedHost = new LifecycleHost(delayedConfig);
    delayedHost.runtime = runtimeFixture(delayedConfig, state);
    const delayedRuntime = registerFactoryPlugin(delayedHost, { reader });
    let releaseRestore!: () => void;
    const restoreBlocked = new Promise<void>((resolve) => { releaseRestore = resolve; });
    state.store.lookup.mockImplementationOnce(async () => {
      await restoreBlocked;
      return undefined;
    });
    const delayedStart = delayedHost.service().start({
      scheduler: new LifecycleTimer(),
      getCron: () => cron,
    });
    await vi.waitFor(() => expect(state.store.lookup).toHaveBeenCalledTimes(2));

    const winnerConfig = pluginConfig(root, "3m");
    winnerConfig.workspaces = { winner: root };
    const winnerHost = new LifecycleHost(winnerConfig);
    winnerHost.runtime = runtimeFixture(winnerConfig, state);
    const winnerRuntime = registerFactoryPlugin(winnerHost, { reader });
    await winnerHost.service().start({ scheduler: new LifecycleTimer(), getCron: () => cron });
    releaseRestore();
    await delayedStart;

    const viewer = await call(liveHost, "factory.viewer.workspaces.list", {});
    expect(viewer.payload.workspaces).toEqual([
      expect.objectContaining({ id: "winner" }),
    ]);

    await winnerHost.service().stop!();
    await winnerRuntime.stop();
    await delayedRuntime.stop();
    await liveRuntime.stop();
  });

  it("keeps service control, automation health and one bounded tick across reload and restart", async () => {
    const root = join(mkdtempSync(join(tmpdir(), "factory-scheduler-lifecycle-")), "workspace");
    mkdirSync(join(root, ".beads"), { recursive: true });
    const state = new RetainedState();
    const cron = new LifecycleCron();
    const listReads = { count: 0 };
    const reader = lifecycleReader(root, listReads);
    const firstConfig = pluginConfig(root);
    const firstHost = new LifecycleHost(firstConfig);
    firstHost.runtime = runtimeFixture(firstConfig, state);
    const firstRuntime = registerFactoryPlugin(firstHost, { reader });

    const unpublishedStatus = await call(firstHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(unpublishedStatus).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE" },
    });
    expect((await call(firstHost, "factory.scheduler.automation.check", {
      workspaceId: "dev",
    })).error?.message).toContain("Factory runtime is not ready");
    const firstTimer = new LifecycleTimer();
    cron.failure = "automation write permission denied";
    await firstHost.service().start({ scheduler: firstTimer, getCron: () => cron });
    const declarationFailure = await call(firstHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);
    expect(declarationFailure.payload.scheduler).toMatchObject({
      state: "error",
      reason: expect.stringContaining("scheduler dispatcher provisioning failed"),
    });
    cron.failure = undefined;

    const started = await call(firstHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);
    expect(started.payload.scheduler).toMatchObject({
      state: "playing",
      automation: { state: "declared", enabled: true },
    });
    expect((await call(firstHost, "factory.scheduler.automation.check", {
      workspaceId: "dev",
    })).payload.automation).toMatchObject({ state: "declared", health: "healthy" });
    await vi.waitFor(() => expect(listReads.count).toBe(1));
    const firstTick = firstTimer.task("factory-scheduler-tick");
    await firstTimer.fire(firstTick);
    expect(listReads.count).toBe(2);
    await Promise.all([firstTimer.fire(firstTick), firstTimer.fire(firstTick)]);
    const afterFirstInterval = await call(firstHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(afterFirstInterval.payload.scheduler).toMatchObject({ lastPassAt: expect.any(String) });
    expect(listReads.count).toBe(3);
    expect(firstTimer.tasks.filter((task) => task.id === "factory-scheduler-tick")).toHaveLength(1);
    expect(cron.managed()).toMatchObject({ enabled: true });

    let releaseRetirement!: () => void;
    const retirement = new Promise<void>((resolve) => { releaseRetirement = resolve; });
    firstTimer.retireAfter(retirement);
    const reloadedConfig = pluginConfig(root, "2m");
    const reloadedHost = new LifecycleHost(reloadedConfig);
    reloadedHost.runtime = runtimeFixture(reloadedConfig, state);
    const reloadedRuntime = registerFactoryPlugin(reloadedHost, { reader });
    const reloadedTimer = new LifecycleTimer();
    const replacementStarting = reloadedHost.service().start({
      scheduler: reloadedTimer,
      getCron: () => cron,
    });
    await vi.waitFor(() => expect(firstTimer.stops).toHaveBeenCalled());
    const checkDuringHandoff = call(firstHost, "factory.scheduler.automation.check", {
      workspaceId: "dev",
    });
    expect(await settles(replacementStarting)).toBe(true);
    expect(await settles(checkDuringHandoff)).toBe(true);
    const statusDuringHandoff = await call(firstHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(statusDuringHandoff.payload.scheduler).toMatchObject({
      state: "playing",
      automation: { enabled: true },
    });
    releaseRetirement();
    await Promise.all([replacementStarting, checkDuringHandoff]);
    expect((await checkDuringHandoff).payload.automation).toMatchObject({
      state: "error",
      health: "unhealthy",
      healthReason: "inconsistent",
    });
    await reloadedTimer.fire(reloadedTimer.task("factory-scheduler-tick"));
    expect(listReads.count).toBe(4);
    await call(reloadedHost, "factory.scheduler.pause", {
      workspaceId: "dev",
    }, ["operator.read", "operator.write"]);
    const recovered = await call(reloadedHost, "factory.scheduler.start", {
      workspaceId: "dev",
      boardFilter: "",
    }, ["operator.read", "operator.write"]);
    expect(recovered.payload.scheduler).toMatchObject({
      state: "playing",
      automation: { state: "declared", health: "healthy" },
    });
    const retiredTick = firstTimer.task("factory-scheduler-tick");
    await firstTimer.fire(retiredTick);
    expect(listReads.count).toBe(4);
    expect(cron.managed().schedule?.everyMs).toBe(120_000);

    await reloadedHost.service().stop!();
    await reloadedHost.service().start({ scheduler: reloadedTimer, getCron: () => cron });
    const hotReloadTick = reloadedTimer.tasks.at(-1)!;
    await reloadedTimer.fire(hotReloadTick);
    expect(listReads.count).toBe(6);

    await reloadedHost.service().stop!();
    await reloadedRuntime.stop();
    const restartedHost = new LifecycleHost(reloadedConfig);
    restartedHost.runtime = runtimeFixture(reloadedConfig, state);
    const restartedRuntime = registerFactoryPlugin(restartedHost, { reader });
    const restartTimer = new LifecycleTimer();
    await restartedHost.service().start({ scheduler: restartTimer, getCron: () => cron });
    await restartTimer.fire(restartTimer.task("factory-scheduler-tick"));
    const restored = await call(firstHost, "factory.scheduler.status", {
      workspaceId: "dev",
    });
    expect(restored.payload.scheduler).toMatchObject({
      state: "waiting",
      workspaceId: "dev",
      automation: { state: "declared", health: "healthy" },
      capabilities: { serviceScheduler: true, backendLaunch: true },
    });
    expect(listReads.count).toBe(7);

    await restartedHost.service().stop!();
    await restartedRuntime.stop();
    await firstRuntime.stop();
  });
});
