import { describe, expect, it, vi } from "vitest";

import {
  buildFactorySchedulerAutomationJob,
  FACTORY_SCHEDULER_AUTOMATION_KEY,
  inspectFactorySchedulerAutomation,
  reconcileFactorySchedulerAutomation,
  type FactorySchedulerAutomationOptions,
  type FactorySchedulerCronJob,
  type FactorySchedulerCronService,
} from "./scheduler-automation-declare.ts";

const options: FactorySchedulerAutomationOptions = {
  enabled: true,
  agentId: "programador",
  workspaceIds: ["openclaw-beads"],
  pluginRoot: "/opt/openclaw/extensions/factory",
  group: "Factory work",
  archiveIdleMs: 60_000,
  archiveOnDeparture: true,
};

function cron(jobs: FactorySchedulerCronJob[] = []): FactorySchedulerCronService & {
  readonly jobs: FactorySchedulerCronJob[];
} {
  const state = [...jobs];
  return {
    jobs: state,
    list: vi.fn(async () => state),
    add: vi.fn(async (input) => {
      state.push({ id: "created", ...input });
      return { id: "created" };
    }),
    update: vi.fn(async (id, patch) => {
      const index = state.findIndex((job) => job.id === id);
      if (index >= 0) state[index] = { ...state[index]!, ...patch };
      return { ok: true };
    }),
    remove: vi.fn(async (id) => {
      const index = state.findIndex((job) => job.id === id);
      if (index >= 0) state.splice(index, 1);
      return { removed: index >= 0 };
    }),
  };
}

const desiredJob = (overrides: Partial<FactorySchedulerCronJob> = {}): FactorySchedulerCronJob => {
  const desired = buildFactorySchedulerAutomationJob({ ...options, agentId: "programador" });
  return {
    id: "existing",
    ...desired,
    state: { lastTriggerEvalAtMs: Date.now(), consecutiveErrors: 0 },
    ...overrides,
  };
};

describe("Factory scheduler automation declaration", () => {
  it("builds a model-free command job with an inline gate", () => {
    const job = buildFactorySchedulerAutomationJob({ ...options, agentId: "programador" });
    expect(job).toMatchObject({
      declarationKey: FACTORY_SCHEDULER_AUTOMATION_KEY,
      agentId: "programador",
      schedule: { kind: "every", everyMs: 60_000 },
      sessionTarget: "isolated",
      payload: { kind: "command", timeoutSeconds: 300 },
    });
    expect(job.payload).not.toHaveProperty("model");
    expect(job.payload.argv).toContain("/opt/openclaw/extensions/factory/dist/scheduler/dispatch.mjs");
    expect(job.payload.argv).toEqual(expect.arrayContaining(["--workspace", "openclaw-beads", "--group", "Factory work"]));
    expect(job.trigger.script).toContain("factory.scheduler.status");
    expect(job.trigger.script).toContain("--timeout 12000");
    expect(job.trigger.script).toContain("timeoutMs: 13000");
    expect(job.trigger.script).toContain("attempt < 2");
    expect(job.trigger.script).toContain("observed: \"unavailable\"");
    expect(job.trigger.script).not.toContain("message:");
    expect(job.trigger.script).not.toContain("factory-scheduler-trigger.js");
  });

  it("fires a cleanup pass while paused when durable archive work is pending", async () => {
    const script = buildFactorySchedulerAutomationJob({ ...options, agentId: "programador" }).trigger.script;
    const exec = vi.fn(async (input: { command: string }) => input.command.includes("pendingArchives")
      ? { status: "completed", exitCode: 0, aggregated: "pending" }
      : {
          status: "completed",
          exitCode: 0,
          aggregated: JSON.stringify({ scheduler: { state: "paused", pending: 0, workspaceId: "openclaw-beads" } }),
        });
    const run = new Function("exec", `return async () => { ${script} };`)(exec);
    await expect(run()).resolves.toMatchObject({
      fire: true,
      state: { observed: "cleanup", pending: 0, workspace: "openclaw-beads" },
    });
  });

  it("fires a fresh dispatch probe when an open scheduler projection is stale", async () => {
    const script = buildFactorySchedulerAutomationJob({ ...options, agentId: "programador" }).trigger.script;
    const exec = vi.fn(async (input: { command: string }) => input.command.includes("pendingArchives")
      ? { status: "completed", exitCode: 0, aggregated: "" }
      : {
          status: "completed",
          exitCode: 0,
          aggregated: JSON.stringify({ scheduler: {
            state: "playing",
            pending: 0,
            availableSlots: 0,
            workspaceId: "openclaw-beads",
          } }),
        });
    const run = new Function("exec", `return async () => { ${script} };`)(exec);
    await expect(run()).resolves.toMatchObject({
      fire: true,
      state: { observed: "playing", pending: 0, workspace: "openclaw-beads" },
    });
  });

  it("runs several workspaces in sequence through one shell", () => {
    const job = buildFactorySchedulerAutomationJob({
      ...options,
      agentId: "programador",
      workspaceIds: ["a", "b"],
    });
    expect(job.payload.argv.slice(0, 2)).toEqual(["sh", "-c"]);
    expect(job.payload.argv[2]).toContain("'--workspace' 'a'");
    expect(job.payload.argv[2]).toContain("'--workspace' 'b'");
  });

  it("retries transient plugin unavailability and then reports unavailable without firing", async () => {
    const script = buildFactorySchedulerAutomationJob({ ...options, agentId: "programador" }).trigger.script;
    const exec = vi.fn(async (input: { command: string }) => {
      if (input.command.includes("pendingArchives")) {
        return { status: "completed", exitCode: 0, aggregated: "" };
      }
      return input.command === "sleep 2"
        ? { status: "completed", exitCode: 0, aggregated: "" }
        : {
            status: "failed",
            exitCode: 1,
            aggregated: '{"error":{"code":"UNAVAILABLE","message":"PluginInstanceUnavailableError"}}',
          };
    });
    const run = new Function("exec", `return async () => { ${script} };`)(exec);
    await expect(run()).resolves.toMatchObject({
      fire: false,
      state: { observed: "unavailable", pending: 0 },
    });
    expect(exec).toHaveBeenCalledTimes(4);
  });

  it("keeps throwing for a non-transient status failure", async () => {
    const script = buildFactorySchedulerAutomationJob({ ...options, agentId: "programador" }).trigger.script;
    const exec = vi.fn(async (input: { command: string }) => input.command.includes("pendingArchives")
      ? { status: "completed", exitCode: 0, aggregated: "" }
      : { status: "failed", exitCode: 2, aggregated: "permission denied" });
    const run = new Function("exec", `return async () => { ${script} };`)(exec);
    await expect(run()).rejects.toThrow("factory.scheduler.status failed");
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it("adds the managed job when none exists", async () => {
    const service = cron();
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.add).toHaveBeenCalledTimes(1);
    expect(result.automation).toMatchObject({ state: "declared", id: "created", enabled: true });
  });

  it("updates only drift and does not send enabled", async () => {
    const service = cron([desiredJob({ description: "old" })]);
    await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.update).toHaveBeenCalledTimes(1);
    expect(service.update).toHaveBeenCalledWith("existing", { description: expect.any(String) });
    expect(service.update).not.toHaveBeenCalledWith("existing", expect.objectContaining({ enabled: true }));
  });

  it("is a no-op when the managed job already matches", async () => {
    const service = cron([desiredJob()]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.update).not.toHaveBeenCalled();
    expect(result.action).toBe("unchanged");
  });

  it("treats a persisted trigger without its final newline as healthy", async () => {
    const generated = desiredJob();
    const persisted = desiredJob({
      trigger: { script: generated.trigger!.script.replace(/\n$/, "") },
    });
    const service = cron([persisted]);

    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(result.action).toBe("unchanged");
    expect(result.automation).toMatchObject({ state: "declared", health: "healthy" });
    expect(service.update).not.toHaveBeenCalled();

    await expect(inspectFactorySchedulerAutomation({ cron: service, options })).resolves.toMatchObject({
      state: "declared",
      health: "healthy",
    });
  });

  it("repairs a substantive trigger change and reports the drift during inspection", async () => {
    const generated = desiredJob();
    const drifted = desiredJob({
      trigger: {
        script: generated.trigger!.script.replace("factory.scheduler.status", "factory.scheduler.pause"),
      },
    });
    const service = cron([drifted]);

    await expect(inspectFactorySchedulerAutomation({ cron: service, options })).resolves.toMatchObject({
      state: "error",
      health: "unhealthy",
      changedFields: ["trigger"],
    });

    await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.update).toHaveBeenCalledWith("existing", {
      trigger: { script: desiredJob().trigger.script },
    });
  });

  it("reports the latest run failure through automation status", async () => {
    const now = Date.now();
    const service = cron([desiredJob({
      lastRunStatus: "error",
      lastRunAtMs: now,
      state: { lastTriggerEvalAtMs: now - 1, consecutiveErrors: 0 },
    })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.update).not.toHaveBeenCalled();
    expect(result.automation).toMatchObject({
      state: "error",
      id: "existing",
      reason: "the latest scheduler automation run failed",
    });
  });

  it("ignores a stale run error after a newer successful trigger evaluation", async () => {
    const now = Date.now();
    const service = cron([desiredJob({
      lastRunStatus: "error",
      lastRunAtMs: now - 2_000,
      state: { triggerState: { at: now - 1_000 }, consecutiveErrors: 0 },
    })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(result.automation.state).toBe("declared");
    expect(result.automation.health).toBe("healthy");
  });

  it("reports consecutive errors and stalled triggers as unhealthy", async () => {
    const now = Date.now();
    const failed = cron([desiredJob({
      state: { lastTriggerEvalAtMs: now, consecutiveErrors: 1 },
    })]);
    const stalled = cron([desiredJob({
      state: { lastTriggerEvalAtMs: now - 300_001, consecutiveErrors: 0 },
    })]);
    await expect(reconcileFactorySchedulerAutomation({ cron: failed, options }))
      .resolves.toMatchObject({ automation: { health: "unhealthy", healthReason: "run-failed" } });
    await expect(reconcileFactorySchedulerAutomation({ cron: stalled, options }))
      .resolves.toMatchObject({ automation: { health: "unhealthy", healthReason: "stalled" } });
  });

  it("reports missing trigger timing as unknown", async () => {
    const service = cron([desiredJob({ state: {} })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(result.automation).toMatchObject({ health: "unknown", healthReason: "unreadable" });
  });

  it("keeps an actively running automation healthy during partial timing reads", async () => {
    const now = Date.now();
    const service = cron([desiredJob({
      lastRunStatus: "error",
      lastRunAtMs: now - 1,
      state: { runningAtMs: now, consecutiveErrors: 1 },
    })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(result.automation).toMatchObject({ state: "declared", health: "healthy" });
  });

  it("preserves an operator-paused job", async () => {
    const service = cron([desiredJob({ enabled: false, description: "old" })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.update).toHaveBeenCalledWith("existing", { description: expect.any(String) });
    expect(result.automation).toMatchObject({
      state: "paused-by-operator",
      id: "existing",
      enabled: false,
    });
  });

  it("restarts an auto-disabled job and reads it back", async () => {
    const service = cron([desiredJob({
      enabled: false,
      state: { autoDisabled: { reason: "consecutive-failures" } },
    })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(service.update).toHaveBeenCalledWith("existing", { enabled: true });
    expect(service.list).toHaveBeenCalledTimes(2);
    expect(result.action).toBe("restarted");
    expect(result.automation).toMatchObject({ lastAction: "restarted", enabled: true });
  });

  it("only an explicit repair re-enables an operator-paused job", async () => {
    const service = cron([desiredJob({ enabled: false })]);
    const result = await reconcileFactorySchedulerAutomation({
      cron: service,
      options: { ...options, repair: true },
    });
    expect(service.update).toHaveBeenCalledWith("existing", { enabled: true });
    expect(result.automation).toMatchObject({ lastAction: "restarted", enabled: true });
  });

  it("reports duplicate declarations without mutating them", async () => {
    const service = cron([desiredJob(), desiredJob({ id: "duplicate" })]);
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(result.automation.state).toBe("duplicate");
    expect(service.update).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
  });

  it("removes the declared family when the scheduler is disabled", async () => {
    const service = cron([desiredJob(), { id: "other", declarationKey: "somewhere:else" }]);
    await reconcileFactorySchedulerAutomation({
      cron: service,
      options: { ...options, enabled: false, removeManaged: true },
    });
    expect(service.remove).toHaveBeenCalledWith("existing");
    expect(service.jobs.map((job) => job.id)).toEqual(["other"]);
  });

  it("leaves the managed job alone when enabled is not explicitly false", async () => {
    const service = cron([desiredJob()]);
    await reconcileFactorySchedulerAutomation({
      cron: service,
      options: { ...options, enabled: false },
    });
    expect(service.remove).not.toHaveBeenCalled();
  });

  it("reports a missing configured or ambient owner", async () => {
    const service = cron();
    const result = await reconcileFactorySchedulerAutomation({
      cron: service,
      options: { ...options, agentId: undefined },
    });
    expect(result.automation.state).toBe("owner-required");
    expect(service.add).not.toHaveBeenCalled();
  });

  it("reports AGENT_SELECTION_REQUIRED as owner-required", async () => {
    const service = cron();
    service.add = vi.fn(async () => {
      throw Object.assign(new Error("choose an agent"), { code: "AGENT_SELECTION_REQUIRED" });
    }) as typeof service.add;
    const result = await reconcileFactorySchedulerAutomation({ cron: service, options });
    expect(result.automation.state).toBe("owner-required");
  });

  it("reports a missing cron capability without throwing", async () => {
    const result = await reconcileFactorySchedulerAutomation({ cron: null, options });
    expect(result.automation.state).toBe("unavailable");
  });
});

describe("Factory scheduler automation fresh inspection", () => {
  const inspectOptions = { agentId: "programador", enabled: true };

  const expectNoMutation = (service: ReturnType<typeof cron>) => {
    expect(service.add).not.toHaveBeenCalled();
    expect(service.update).not.toHaveBeenCalled();
    expect(service.remove).not.toHaveBeenCalled();
  };

  it("reports a healthy declared job from one list call and never mutates", async () => {
    const service = cron([desiredJob()]);
    const result = await inspectFactorySchedulerAutomation({ cron: service, options: inspectOptions });
    expect(result).toMatchObject({
      state: "declared",
      health: "healthy",
      id: "existing",
      enabled: true,
    });
    expect(service.list).toHaveBeenCalledTimes(1);
    expect(service.list).toHaveBeenCalledWith({ includeDisabled: true });
    expectNoMutation(service);
  });

  it("reports a missing declaration without declaring one", async () => {
    const service = cron();
    const result = await inspectFactorySchedulerAutomation({ cron: service, options: inspectOptions });
    expect(result).toMatchObject({ state: "missing" });
    expect(service.list).toHaveBeenCalledTimes(1);
    expectNoMutation(service);
  });

  it("reports an operator-paused job as disabled without re-enabling it", async () => {
    const service = cron([desiredJob({ enabled: false })]);
    const result = await inspectFactorySchedulerAutomation({ cron: service, options: inspectOptions });
    expect(result).toMatchObject({
      state: "paused-by-operator",
      health: "disabled",
      id: "existing",
      enabled: false,
    });
    expectNoMutation(service);
  });

  it("reports a declaration/configuration mismatch without mutating it", async () => {
    const service = cron([desiredJob({ schedule: { kind: "every", everyMs: 120_000 } })]);
    const result = await inspectFactorySchedulerAutomation({
      cron: service,
      options,
    });

    expect(result).toMatchObject({
      state: "error",
      health: "unhealthy",
      healthReason: "inconsistent",
      reason: "the scheduler automation declaration differs from the managed configuration",
      changedFields: ["schedule"],
    });
    expectNoMutation(service);
  });

  it("reports duplicate declarations without removing them", async () => {
    const service = cron([desiredJob(), desiredJob({ id: "duplicate" })]);
    const result = await inspectFactorySchedulerAutomation({ cron: service, options: inspectOptions });
    expect(result.state).toBe("duplicate");
    expect(result.reason).toContain("duplicate");
    expectNoMutation(service);
  });

  it("reports a missing owner without adding a job", async () => {
    const service = cron();
    const result = await inspectFactorySchedulerAutomation({
      cron: service,
      options: { ...inspectOptions, agentId: undefined },
    });
    expect(result.state).toBe("owner-required");
    expectNoMutation(service);
  });

  it("reports failed runs and stalled triggers with the same health reasons", async () => {
    const now = Date.now();
    const failed = cron([desiredJob({
      state: { lastTriggerEvalAtMs: now, consecutiveErrors: 1 },
    })]);
    const stalled = cron([desiredJob({
      state: { lastTriggerEvalAtMs: now - 300_001, consecutiveErrors: 0 },
    })]);
    await expect(inspectFactorySchedulerAutomation({
      cron: failed,
      options: inspectOptions,
      nowMs: now,
    })).resolves.toMatchObject({ state: "error", health: "unhealthy", healthReason: "run-failed" });
    await expect(inspectFactorySchedulerAutomation({
      cron: stalled,
      options: inspectOptions,
      nowMs: now,
    })).resolves.toMatchObject({ state: "error", health: "unhealthy", healthReason: "stalled" });
    expectNoMutation(failed);
    expectNoMutation(stalled);
  });

  it("reports an unavailable host and an explicitly disabled scheduler", async () => {
    await expect(inspectFactorySchedulerAutomation({ cron: null, options: inspectOptions }))
      .resolves.toMatchObject({ state: "unavailable" });
    const service = cron([desiredJob()]);
    await expect(inspectFactorySchedulerAutomation({
      cron: service,
      options: { ...inspectOptions, enabled: false },
    })).resolves.toMatchObject({ state: "unavailable" });
    expect(service.list).not.toHaveBeenCalled();
  });

  it("throws when the list read fails so the caller keeps its last known state", async () => {
    const service = cron();
    service.list = vi.fn(async () => {
      throw new Error("cron.list unavailable");
    }) as typeof service.list;
    await expect(inspectFactorySchedulerAutomation({ cron: service, options: inspectOptions }))
      .rejects.toThrow("cron.list unavailable");
    expectNoMutation(service);
  });
});
