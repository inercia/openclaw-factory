import { describe, expect, it } from "vitest";

import {
  readDeferralsConfig,
  readFactoryPluginConfig,
  readNudgeTimingConfig,
  readPromptsConfig,
  readSessionsConfig,
} from "./config.ts";
import { isPromptPluginContext } from "../../shared/prompt-context.ts";
import { buildPromptPluginContext } from "./prompt-plugin-context.ts";
import { createDashboardSettingsService } from "../store/dashboard-settings.ts";
import type { FactoryRepository } from "../store/repository.ts";

describe("prompt plugin context", () => {
  it("builds effective defaults without exposing host configuration", () => {
    const parsed = readFactoryPluginConfig({
      executable: "/private/bin/bd",
      workspaces: { visible: "/private/store/visible" },
      store: {
        dolt: { host: "127.0.0.1", port: 3307, executable: "/private/bin/dolt" },
      },
      writes: {
        enabled: true,
        outboxFile: "/private/outbox.jsonl",
        workspaces: ["visible"],
      },
      scheduler: {
        enabled: true,
        capacity: 4,
        workspaces: ["visible"],
        agentId: "private-router-agent",
      },
      token: "top-secret-token",
    });
    expect(parsed.error).toBeUndefined();
    const context = buildPromptPluginContext(parsed.config!);

    expect(isPromptPluginContext(context)).toBe(true);
    expect(context.delivery.defaults).toMatchObject({
      integrationMode: "direct_merge",
      targetBranch: "main",
      review: { required: false, reviewer: "both", agent: null },
      integration: { handoff: "staged", recovery: "agent", agent: null },
    });
    expect(context.sessions).toMatchObject({
      wakeUpEnabled: true,
      archiveOnDeparture: true,
      worktree: "off",
      worktreeBaseRef: null,
    });
    expect(context.scheduler).toMatchObject({
      enabled: true,
      capacity: 4,
      dispatchInterval: null,
      workspaces: ["visible"],
    });
    expect(context.prompts.actionCount).toBeGreaterThan(0);

    const serialized = JSON.stringify(context);
    expect(serialized).not.toContain("/private");
    expect(serialized).not.toContain("127.0.0.1");
    expect(serialized).not.toContain("private-router-agent");
    expect(serialized).not.toContain("top-secret-token");
    expect(serialized).not.toContain('"token"');
  });

  it("represents configured plugin-only values independently of store policy", () => {
    const parsed = readFactoryPluginConfig({
      delivery: {
        defaults: {
          integrationMode: "pull_request",
          targetBranch: "release",
          review: { required: true, reviewer: "human", independent: true, maxRounds: 7 },
          pullRequest: { merge: "automatic", method: "squash" },
        },
        reconciler: { mode: "apply", maxTransitionsPerPass: 8 },
      },
      sessions: { group: "Factory", worktree: "required", worktreeBaseRef: "origin/main" },
      scheduler: {
        enabled: true,
        capacity: 6,
        pollIntervalMs: 12_000,
        dispatchInterval: "2m",
        nudge: {
          enabled: false,
          idleMinutes: 20,
          inProgressMinutes: 40,
          maxPerTicket: 3,
          cooldownMinutes: 45,
        },
      },
      deferrals: { autoWake: false, pollIntervalMs: 90_000 },
      prompts: { startWork: "Start {{ticketId}} for {{plugin.scheduler.capacity}}" },
    });
    expect(parsed.error).toBeUndefined();
    const context = buildPromptPluginContext(parsed.config!);

    expect(context.delivery.defaults.integrationMode).toBe("pull_request");
    expect(context.delivery.defaults.targetBranch).toBe("release");
    expect(context.delivery.defaults.review.required).toBe(true);
    expect(context.delivery.reconciler).toEqual({ mode: "apply", maxTransitionsPerPass: 8 });
    expect(context.sessions.worktree).toBe("required");
    expect(context.nudge).toEqual({
      enabled: false,
      idleMinutes: 20,
      inProgressMinutes: 40,
      maxPerTicket: 3,
      cooldownMinutes: 45,
    });
    expect(context.deferrals).toEqual({ autoWake: false, pollIntervalMs: 90_000 });
    expect(context.prompts.startWorkConfigured).toBe(true);
    expect(context.prompts.unblockConfigured).toBe(false);
    expect(JSON.stringify(context)).not.toContain("Start {{ticketId}}");
  });

  it("publishes the same contract to browser dashboard previews", async () => {
    const parsed = readFactoryPluginConfig({ scheduler: { enabled: true, capacity: 3 } });
    const promptPlugin = buildPromptPluginContext(parsed.config!);
    const repository = {
      read: async () => ({ ok: true as const, value: {} }),
    } as unknown as FactoryRepository;
    const service = createDashboardSettingsService({
      repository,
      promptPlugin,
      validators: {
        prompts: readPromptsConfig,
        sessions: readSessionsConfig,
        nudge: readNudgeTimingConfig,
        deferrals: readDeferralsConfig,
      },
    });

    const settings = await service.read("openclaw-beads");
    expect(settings.promptContext?.plugin).toEqual(promptPlugin);
    expect(settings.promptContext?.plugin.scheduler.capacity).toBe(3);
  });
});
