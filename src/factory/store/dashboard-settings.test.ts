import { describe, expect, it } from "vitest";

import type { FactoryRepository } from "./repository.ts";
import type { FactoryReadRequest, FactoryReadResult } from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";
import {
  createDashboardSettingsService,
  parseDashboardSettings,
  planDashboardSettingsUpdate,
  type DashboardSettingsValidators,
} from "./dashboard-settings.ts";
import {
  readDeferralsConfig,
  readNudgeTimingConfig,
  readPromptsConfig,
  readSessionsConfig,
} from "../plugin/plugin.ts";

const validators: DashboardSettingsValidators = {
  prompts: (raw) => readPromptsConfig(raw),
  sessions: (raw) => readSessionsConfig(raw),
  nudge: (raw) => readNudgeTimingConfig(raw),
  deferrals: (raw) => readDeferralsConfig(raw),
};

function repositoryWith(config: Record<string, unknown>) {
  const configState = { ...config };
  const writes: FactoryWriteRequest[] = [];
  const repository = {
    read: async <T>(
      _workspaceId: string,
      request: FactoryReadRequest,
    ): Promise<FactoryReadResult<T>> => {
      expect(request).toEqual({ command: "config" });
      return { ok: true, value: { ...configState } as T, durationMs: 1 };
    },
    write: async (_workspaceId: string, request: FactoryWriteRequest) => {
      writes.push(request);
      if (request.kind !== "config") throw new Error("unexpected write");
      if (request.action === "unset") delete configState[request.key];
      else configState[request.key] = request.value!;
      return { ok: true as const, value: {}, durationMs: 1 };
    },
  } as unknown as FactoryRepository;
  return { repository, configState, writes };
}

const plugin = {
  prompts: { startWork: "plugin start", resumeWork: "plugin resume" },
  sessions: {
    group: "plugin-group",
    wakeUpEnabled: true,
    archiveOnDeparture: true,
    archiveOnDepartureIdleMs: 60_000,
    openAfterStart: true,
    worktree: "off" as const,
  },
  schedulerCapacity: 2,
  nudge: { idleMinutes: 10, inProgressMinutes: 20 },
  deferrals: { autoWake: true },
};

describe("dashboard settings", () => {
  it("resolves store > plugin > default per key and reports each source", () => {
    const resolved = parseDashboardSettings(
      {
        "custom.openclaw.dashboard.prompts.startWork": "store start",
        "custom.openclaw.dashboard.sessions.worktree": "auto",
        "custom.openclaw.dashboard.scheduler.capacity": "5",
      },
      plugin,
      validators,
    );

    expect(resolved.prompts).toEqual({
      startWork: "store start",
      resumeWork: "plugin resume",
    });
    expect(resolved.sessions).toMatchObject({ group: "plugin-group", worktree: "auto" });
    expect(resolved.schedulerCapacity).toBe(5);
    expect(resolved.sources["prompts.startWork"]).toBe("store");
    expect(resolved.sources["prompts.resumeWork"]).toBe("plugin");
    expect(resolved.sources["prompts.unblock"]).toBe("default");
    expect(resolved.sources["sessions.worktree"]).toBe("store");
    expect(resolved.sources["sessions.group"]).toBe("plugin");
    expect(resolved.sources["scheduler.capacity"]).toBe("store");
    expect(resolved.diagnostics).toEqual([]);
    expect(resolved.promptCatalog).toContainEqual(expect.objectContaining({
      id: "delivery.nudge",
      requiredSlots: ["nextAction"],
      visibility: "settings",
    }));
    expect(resolved.promptCatalog).toContainEqual(expect.objectContaining({
      id: "delivery.integration.direct",
      editability: "fixed",
    }));
    expect(resolved.promptCatalog.every((entry) => !("body" in entry))).toBe(true);
  });

  it("keeps the resolved output identical to the plugin config when no store value exists", () => {
    const resolved = parseDashboardSettings({}, plugin, validators);
    expect(resolved.prompts).toEqual(plugin.prompts);
    expect(resolved.sessions).toEqual(plugin.sessions);
    expect(resolved.schedulerCapacity).toBe(2);
    expect(Object.values(resolved.sources)).not.toContain("store");
    expect(resolved.sources["sessions.group"]).toBe("plugin");
    expect(resolved.sources["sessions.worktreeName"]).toBe("default");
  });

  it("reports an invalid stored value and falls back instead of coercing it", () => {
    const resolved = parseDashboardSettings(
      {
        "custom.openclaw.dashboard.sessions.worktree": "always",
        "custom.openclaw.dashboard.prompts.startWork": 7,
      },
      plugin,
      validators,
    );
    expect(resolved.sessions).toMatchObject({ worktree: "off" });
    expect(resolved.prompts).toMatchObject({ startWork: "plugin start" });
    expect(resolved.diagnostics).toHaveLength(2);
    expect(resolved.diagnostics.join(" ")).toContain("sessions.worktree");
    expect(resolved.sources["sessions.worktree"]).toBe("plugin");
  });

  it("treats an unsupported schemaVersion as unreadable and keeps defaults", () => {
    const resolved = parseDashboardSettings(
      {
        "custom.openclaw.dashboard.schemaVersion": "2",
        "custom.openclaw.dashboard.scheduler.capacity": "9",
      },
      plugin,
      validators,
    );
    expect(resolved.schedulerCapacity).toBe(2);
    expect(resolved.diagnostics).toContain(
      "Dashboard settings schemaVersion is unsupported; documented defaults were used",
    );
  });

  it("sets, clears and preserves unknown keys through the service", async () => {
    const state = repositoryWith({
      "custom.openclaw.dashboard.foreign": "owned-elsewhere",
      "custom.openclaw.store.name": "still mine",
    });
    const service = createDashboardSettingsService({
      repository: state.repository,
      plugin,
      validators,
    });

    const updated = await service.update("store", {
      prompts: { startWork: "store start", resumeWork: null },
      sessions: { worktree: "required", worktreeBaseRef: "main" },
      scheduler: { capacity: 4 },
    });
    expect(updated.prompts).toEqual({ startWork: "store start", resumeWork: "plugin resume" });
    expect(updated.sessions).toMatchObject({ worktree: "required", worktreeBaseRef: "main" });
    expect(updated.schedulerCapacity).toBe(4);
    expect(state.configState).toMatchObject({
      "custom.openclaw.dashboard.schemaVersion": "1",
      "custom.openclaw.dashboard.foreign": "owned-elsewhere",
      "custom.openclaw.store.name": "still mine",
      "custom.openclaw.dashboard.prompts.startWork": "store start",
      "custom.openclaw.dashboard.sessions.worktree": "required",
      "custom.openclaw.dashboard.scheduler.capacity": "4",
    });
    expect(state.configState).not.toHaveProperty("custom.openclaw.dashboard.prompts.resumeWork");

    const inherited = await service.update("store", {
      prompts: { startWork: null },
      sessions: null,
      scheduler: null,
    });
    expect(inherited.prompts).toEqual(plugin.prompts);
    expect(inherited.sessions).toEqual(plugin.sessions);
    expect(inherited.schedulerCapacity).toBe(2);
    expect(state.configState["custom.openclaw.dashboard.foreign"]).toBe("owned-elsewhere");
  });

  it("persists, resolves and resets every visible prompt template with source reporting", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({ repository: state.repository, plugin, validators });
    const prompts = {
      startWork: "board start",
      unblock: "board unblock",
      resumeWork: "board resume",
      discuss: "board discuss",
      deliveryNudge: "board nudge {{nextAction}}",
    };

    const updated = await service.update("store", { prompts });
    expect(updated.prompts).toMatchObject(prompts);
    for (const key of Object.keys(prompts)) {
      const field = key as keyof typeof prompts;
      expect(state.configState[`custom.openclaw.dashboard.prompts.${field}`]).toBe(prompts[field]);
      expect(updated.sources[`prompts.${field}`]).toBe("store");
    }

    const inherited = await service.update("store", { prompts: null });
    expect(inherited.prompts).toMatchObject({
      startWork: "plugin start",
      resumeWork: "plugin resume",
    });
    expect(inherited.prompts).not.toHaveProperty("discuss");
    expect(inherited.prompts).not.toHaveProperty("deliveryNudge");
    for (const key of Object.keys(prompts)) {
      expect(state.configState).not.toHaveProperty(`custom.openclaw.dashboard.prompts.${key}`);
    }
  });

  it("persists the scheduler cleanup opt-in and defaults off", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({ repository: state.repository, plugin, validators });
    expect((await service.read("store")).schedulerCleanupOrphanSessions).toBe(false);
    await service.update("store", { scheduler: { cleanupOrphanSessions: true } });
    expect(state.configState["custom.openclaw.dashboard.scheduler.cleanupOrphanSessions"]).toBe("true");
    expect((await service.read("store")).schedulerCleanupOrphanSessions).toBe(true);
    await service.update("store", { scheduler: { cleanupOrphanSessions: false } });
    expect((await service.read("store")).schedulerCleanupOrphanSessions).toBe(false);
  });

  it("persists the scheduler epic closure opt-in and defaults off", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({ repository: state.repository, plugin, validators });
    expect((await service.read("store")).schedulerAutoCloseCompletedEpics).toBe(false);
    await service.update("store", { scheduler: { autoCloseCompletedEpics: true } });
    expect(state.configState["custom.openclaw.dashboard.scheduler.autoCloseCompletedEpics"]).toBe("true");
    expect((await service.read("store")).schedulerAutoCloseCompletedEpics).toBe(true);
    await service.update("store", { scheduler: { autoCloseCompletedEpics: false } });
    expect((await service.read("store")).schedulerAutoCloseCompletedEpics).toBe(false);
  });

  it("persists the dependency-unblock opt-in and resets it to the default", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({ repository: state.repository, plugin, validators });
    expect((await service.read("store")).schedulerUnblockWhenDependenciesClosed).toBe(false);

    await service.update("store", { scheduler: { unblockWhenDependenciesClosed: true } });
    expect(state.configState["custom.openclaw.dashboard.scheduler.unblockWhenDependenciesClosed"])
      .toBe("true");
    expect((await service.read("store")).schedulerUnblockWhenDependenciesClosed).toBe(true);
    expect((await service.read("store")).sources["scheduler.unblockWhenDependenciesClosed"])
      .toBe("store");

    const reset = await service.update("store", {
      scheduler: { unblockWhenDependenciesClosed: null },
    });
    expect(reset.schedulerUnblockWhenDependenciesClosed).toBe(false);
    expect(state.configState).not.toHaveProperty(
      "custom.openclaw.dashboard.scheduler.unblockWhenDependenciesClosed",
    );
  });

  it("diagnoses malformed dependency-unblock values without coercing them", () => {
    const resolved = parseDashboardSettings(
      { "custom.openclaw.dashboard.scheduler.unblockWhenDependenciesClosed": "yes" },
      plugin,
      validators,
    );
    expect(resolved.schedulerUnblockWhenDependenciesClosed).toBe(false);
    expect(resolved.sources["scheduler.unblockWhenDependenciesClosed"]).toBe("default");
    expect(resolved.diagnostics.join(" ")).toContain("scheduler.unblockWhenDependenciesClosed");
    expect(() => planDashboardSettingsUpdate(
      {},
      { scheduler: { unblockWhenDependenciesClosed: "true" } } as never,
      validators,
    )).toThrow("scheduler.unblockWhenDependenciesClosed must be a boolean");
  });

  it("defaults automatic integration on and persists explicit changes", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({ repository: state.repository, plugin, validators });
    expect((await service.read("store")).schedulerAutoIntegrate).toBe(true);
    expect((await service.update("store", { scheduler: { autoIntegrate: false } })).schedulerAutoIntegrate).toBe(false);
    expect(state.configState["custom.openclaw.dashboard.scheduler.autoIntegrate"]).toBe("false");
    expect((await service.read("store")).schedulerAutoIntegrate).toBe(false);
    expect((await service.update("store", { scheduler: { autoIntegrate: null } })).schedulerAutoIntegrate).toBe(true);
    expect(parseDashboardSettings({ "custom.openclaw.dashboard.scheduler.autoIntegrate": "invalid" }, plugin, validators).schedulerAutoIntegrate).toBe(true);
  });

  it("resolves and updates the per-dashboard deferral policy", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({
      repository: state.repository,
      plugin,
      validators,
    });
    const initial = await service.read("store");
    expect(initial.deferrals).toEqual({ autoWake: true });
    expect(initial.sources["deferrals.autoWake"]).toBe("plugin");

    const updated = await service.update("store", { deferrals: { autoWake: false } });
    expect(updated.deferrals).toEqual({ autoWake: false });
    expect(updated.sources["deferrals.autoWake"]).toBe("store");
    expect(state.configState["custom.openclaw.dashboard.deferrals.autoWake"]).toBe("false");

    const inherited = await service.update("store", { deferrals: null });
    expect(inherited.deferrals).toEqual({ autoWake: true });
    expect(inherited.sources["deferrals.autoWake"]).toBe("plugin");
    expect(state.configState).not.toHaveProperty("custom.openclaw.dashboard.deferrals.autoWake");
  });

  it("reports a malformed stored autoWake instead of coercing it", () => {
    const resolved = parseDashboardSettings(
      { "custom.openclaw.dashboard.deferrals.autoWake": "sometimes" },
      plugin,
      validators,
    );
    expect(resolved.deferrals).toEqual({ autoWake: true });
    expect(resolved.sources["deferrals.autoWake"]).toBe("plugin");
    expect(resolved.diagnostics.join(" ")).toContain("deferrals.autoWake");
  });

  it("rejects a non-boolean autoWake", () => {
    expect(() =>
      planDashboardSettingsUpdate(
        {},
        { deferrals: { autoWake: "yes" } } as never,
        validators,
      ),
    ).toThrow("deferrals.autoWake must be a boolean");
  });

  it("rejects unknown keys and invalid values without planning writes", () => {
    expect(() =>
      planDashboardSettingsUpdate({}, { prompts: { nonsense: "x" } } as never, validators),
    ).toThrow("prompts.nonsense is not editable");
    expect(() =>
      planDashboardSettingsUpdate({}, { sessions: { worktree: "always" } } as never, validators),
    ).toThrow('sessions.worktree must be "off", "auto" or "required"');
    expect(() =>
      planDashboardSettingsUpdate({}, { scheduler: { capacity: 0 } }, validators),
    ).toThrow("scheduler.capacity must be a whole number from 1 to 64");
    expect(() =>
      planDashboardSettingsUpdate({}, { prompts: { startWork: "" } }, validators),
    ).toThrow("prompts.startWork");
    expect(planDashboardSettingsUpdate({}, {}, validators)).toEqual([]);
  });

  it("validates Handlebars syntax before storing plugin or dashboard prompts", () => {
    expect(
      readPromptsConfig({
        startWork: '{{#if title}}{{title}}{{else}}missing{{/if}} {{#if (eq status "open")}}open{{/if}}',
      }).error,
    ).toBeUndefined();
    expect(readPromptsConfig({ resumeWork: "{{priority}}" }).error).toContain(
      "Unknown prompt placeholder",
    );
    expect(readPromptsConfig({ discuss: "{{#each title}}x{{/each}}" }).error).toContain(
      "Unsupported prompt helper: each",
    );
    expect(readPromptsConfig({ unblock: "{{> secret}}" }).error).toContain(
      "Unsupported prompt syntax: PartialStatement",
    );
    expect(readPromptsConfig({ startWork: "{{#if title}}x" }).error).toContain(
      "Malformed prompt template",
    );
    expect(readPromptsConfig({ deliveryNudge: "Custom nudge" }).error).toContain(
      "unconditional {{nextAction}} protected slot",
    );
    expect(readPromptsConfig({ deliveryNudge: "{{#if blocker}}{{nextAction}}{{/if}}" }).error)
      .toContain("unconditional {{nextAction}} protected slot");
    expect(readPromptsConfig({ deliveryNudge: "Action: {{nextAction}}" }).error).toBeUndefined();
    expect(readPromptsConfig({ wakeUp: "Wake this ticket" }).error).toContain(
      "unconditional {{ticketId}} protected slot",
    );
    expect(readPromptsConfig({ wakeUp: "Wake {{actor}} {{ticketId}}" }).error).toContain(
      "Unknown prompt placeholder: {{actor}}",
    );
    expect(readPromptsConfig({ wakeUp: "Wake {{ticketId}}" }).error).toBeUndefined();
    expect(readPromptsConfig({ verification: "Verify {{ticketId}}" }).error).toContain(
      "unconditional {{sha}} protected slot",
    );
    expect(readPromptsConfig({ verification: "Verify {{ticketId}} {{sha}}" }).error)
      .toBeUndefined();

    expect(() =>
      planDashboardSettingsUpdate(
        {},
        { prompts: { startWork: "{{#if title}}{{unknown}}{{/if}}" } },
        validators,
      ),
    ).toThrow("Unknown prompt placeholder");
    expect(() =>
      planDashboardSettingsUpdate(
        {},
        { prompts: { actions: [{ title: "Safe", text: "{{lookup title}}", confirm: false }] } },
        validators,
      ),
    ).toThrow("Unsupported prompt helper: lookup");
  });

  it("persists nudge timing overrides and inherits the plugin thresholds", async () => {
    const state = repositoryWith({});
    const service = createDashboardSettingsService({ repository: state.repository, plugin, validators });
    const initial = await service.read("store");
    expect(initial.nudge).toEqual({ idleMinutes: 10, inProgressMinutes: 20 });
    expect(initial.sources["scheduler.nudgeIdleMinutes"]).toBe("plugin");
    expect(initial.sources["scheduler.nudgeInProgressMinutes"]).toBe("plugin");

    const updated = await service.update("store", { scheduler: { nudgeIdleMinutes: 5 } });
    expect(updated.nudge).toEqual({ idleMinutes: 5, inProgressMinutes: 20 });
    expect(updated.sources["scheduler.nudgeIdleMinutes"]).toBe("store");
    expect(state.configState["custom.openclaw.dashboard.scheduler.nudgeIdleMinutes"]).toBe("5");

    await service.update("store", { scheduler: { nudgeInProgressMinutes: 45 } });
    expect((await service.read("store")).nudge).toEqual({ idleMinutes: 5, inProgressMinutes: 45 });

    const inherited = await service.update("store", { scheduler: null });
    expect(inherited.nudge).toEqual({ idleMinutes: 10, inProgressMinutes: 20 });
    expect(inherited.sources["scheduler.nudgeIdleMinutes"]).toBe("plugin");
    expect(state.configState).not.toHaveProperty(
      "custom.openclaw.dashboard.scheduler.nudgeIdleMinutes",
    );
    expect(state.configState).not.toHaveProperty(
      "custom.openclaw.dashboard.scheduler.nudgeInProgressMinutes",
    );
  });

  it("reports a malformed stored nudge threshold instead of coercing it", () => {
    const resolved = parseDashboardSettings(
      {
        "custom.openclaw.dashboard.scheduler.nudgeIdleMinutes": "soon",
        "custom.openclaw.dashboard.scheduler.nudgeInProgressMinutes": "90",
      },
      plugin,
      validators,
    );
    expect(resolved.nudge).toEqual({ idleMinutes: 10, inProgressMinutes: 90 });
    expect(resolved.sources["scheduler.nudgeIdleMinutes"]).toBe("plugin");
    expect(resolved.sources["scheduler.nudgeInProgressMinutes"]).toBe("store");
    expect(resolved.diagnostics.join(" ")).toContain("scheduler.nudge.idleMinutes");
  });

  it("rejects invalid or unknown nudge timing keys without planning writes", () => {
    expect(() =>
      planDashboardSettingsUpdate({}, { scheduler: { nudgeIdleMinutes: -1 } }, validators),
    ).toThrow("scheduler.nudge.idleMinutes");
    expect(() =>
      planDashboardSettingsUpdate({}, { scheduler: { nudgeInProgressMinutes: 525_601 } }, validators),
    ).toThrow("scheduler.nudge.inProgressMinutes");
    expect(() =>
      planDashboardSettingsUpdate(
        {},
        { scheduler: { nudgeMaxPerTicket: 3 } } as never,
        validators,
      ),
    ).toThrow("scheduler.nudgeMaxPerTicket is not editable");
  });

  it("reads through the service without writing anything", async () => {
    const state = repositoryWith({ "custom.openclaw.dashboard.scheduler.capacity": "3" });
    const service = createDashboardSettingsService({
      repository: state.repository,
      plugin,
      validators,
    });
    const resolved = await service.read("store");
    expect(resolved.schedulerCapacity).toBe(3);
    expect(resolved.sources["scheduler.capacity"]).toBe("store");
    expect(state.writes).toEqual([]);
  });
});
