import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PROMPT_SETTING_KEYS } from "../../shared/dashboard-prompt-keys.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "openclaw.plugin.json"), "utf8"));

type JsonSchema = {
  type?: string;
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  additionalProperties?: JsonSchema | boolean;
};

/** Property paths for a presentation snapshot: names, nesting and map/array shapes. */
function schemaPaths(schema: JsonSchema, prefix = ""): string[] {
  const paths: string[] = [];
  for (const [key, child] of Object.entries(schema.properties ?? {})) {
    const path = prefix + key;
    paths.push(path);
    if (child.properties) paths.push(...schemaPaths(child, path + "."));
    if (child.items?.properties) paths.push(...schemaPaths(child.items, path + "[]."));
    if (child.additionalProperties && typeof child.additionalProperties === "object") {
      paths.push(path + ".*");
    }
  }
  return paths;
}

const CONFIG_PATHS = [
  "executable",
  "workspaces",
  "workspaces.*",
  "delivery",
  "delivery.defaults",
  "delivery.defaults.integrationMode",
  "delivery.defaults.targetBranch",
  "delivery.defaults.review",
  "delivery.defaults.review.required",
  "delivery.defaults.review.reviewer",
  "delivery.defaults.review.independent",
  "delivery.defaults.review.maxRounds",
  "delivery.defaults.cleanup",
  "delivery.defaults.cleanup.afterIntegration",
  "delivery.defaults.integration",
  "delivery.defaults.integration.execution",
  "delivery.defaults.integration.trigger",
  "delivery.defaults.integration.handoff",
  "delivery.reconciler",
  "delivery.reconciler.mode",
  "delivery.reconciler.maxTransitionsPerPass",
  "delivery.github",
  "delivery.github.botAllowlist",
  "delivery.github.maxCallsPerPass",
  "delivery.defaults.pullRequest",
  "delivery.defaults.pullRequest.merge",
  "delivery.defaults.pullRequest.method",
  "pollIntervalMs",
  "watch",
  "watch.enabled",
  "deferrals",
  "deferrals.autoWake",
  "deferrals.pollIntervalMs",
  "writes",
  "writes.enabled",
  "writes.allowDelete",
  "writes.workspaces",
  "writes.repairAssignees",
  "sessions",
  "sessions.group",
  "sessions.openAfterStart",
  "sessions.wakeUpEnabled",
  "sessions.archiveOnDeparture",
  "sessions.archiveOnDepartureIdleMs",
  "sessions.worktree",
  "sessions.worktreeBaseRef",
  "sessions.worktreeName",
  "columns",
  "columns.hidePinnedAndHookedWhenEmpty",
  "columns.autoCollapseEmpty",
  "prompts",
  "prompts.startWork",
  "prompts.unblock",
  "prompts.resumeWork",
  "prompts.discuss",
  "prompts.deliveryNudge",
  "prompts.wakeUp",
  "prompts.verification",
  "prompts.actions",
  "prompts.actions[].icon",
  "prompts.actions[].title",
  "prompts.actions[].text",
  "prompts.actions[].confirm",
  "store",
  "store.defaultRoot",
  "store.transport",
  "store.writeTransport",
  "store.http",
  "store.http.baseUrls",
  "store.http.baseUrls.*",
  "store.http.portBase",
  "store.http.portWindow",
  "store.http.actor",
  "store.http.timeoutMs",
  "store.http.maxConcurrency",
  "store.http.serve",
  "store.http.serve.enabled",
  "store.http.serve.readinessTimeoutMs",
  "store.discovery",
  "store.discovery.enabled",
  "store.discovery.mode",
  "store.discovery.maxDepth",
  "store.discovery.maxDirectories",
  "store.discovery.timeoutMs",
  "store.discovery.ignore",
  "store.dolt",
  "store.dolt.host",
  "store.dolt.port",
  "store.dolt.executable",
  "store.readiness",
  "scheduler",
  "scheduler.enabled",
  "scheduler.capacity",
  "scheduler.noCheckout",
  "scheduler.noCheckout.maxConcurrent",
  "scheduler.pollIntervalMs",
  "scheduler.workspaces",
  "scheduler.agentId",
  "scheduler.dispatchInterval",
  "scheduler.recovery",
  "scheduler.recovery.autoBlockOnExhaustion",
  "scheduler.nudge",
  "scheduler.nudge.enabled",
  "scheduler.nudge.idleMinutes",
  "scheduler.nudge.inProgressMinutes",
  "scheduler.nudge.maxPerTicket",
  "scheduler.nudge.cooldownMinutes",
] as const;

const UI_HINT_PATHS = [
  "executable",
  "workspaces",
  "delivery",
  "delivery.defaults.integrationMode",
  "delivery.defaults.targetBranch",
  "delivery.defaults.review.required",
  "delivery.defaults.review.reviewer",
  "delivery.defaults.review.independent",
  "delivery.defaults.review.maxRounds",
  "delivery.defaults.cleanup.afterIntegration",
  "delivery.defaults.integration.execution",
  "delivery.defaults.integration.trigger",
  "delivery.defaults.integration.handoff",
  "delivery.reconciler.mode",
  "delivery.reconciler.maxTransitionsPerPass",
  "delivery.github.botAllowlist",
  "delivery.github.maxCallsPerPass",
  "delivery.defaults.pullRequest.merge",
  "delivery.defaults.pullRequest.method",
  "store.defaultRoot",
  "store.transport",
  "store.writeTransport",
  "store.http.baseUrls",
  "store.http.portBase",
  "store.http.portWindow",
  "store.http.serve.enabled",
  "store.discovery.enabled",
  "store.discovery.mode",
  "store.discovery.maxDepth",
  "store.discovery.maxDirectories",
  "store.discovery.timeoutMs",
  "store.discovery.ignore",
  "store.dolt.host",
  "store.dolt.port",
  "store.dolt.executable",
  "store.readiness",
  "columns.hidePinnedAndHookedWhenEmpty",
  "columns.autoCollapseEmpty",
  "writes.enabled",
  "writes.allowDelete",
  "writes.workspaces",
  "writes.repairAssignees",
  "deferrals.autoWake",
  "deferrals.pollIntervalMs",
  "sessions.group",
  "sessions.openAfterStart",
  "sessions.wakeUpEnabled",
  "sessions.archiveOnDeparture",
  "sessions.archiveOnDepartureIdleMs",
  "sessions.worktree",
  "sessions.worktreeBaseRef",
  "sessions.worktreeName",
  "scheduler.enabled",
  "scheduler.capacity",
  "scheduler.noCheckout.maxConcurrent",
  "scheduler.pollIntervalMs",
  "scheduler.workspaces",
  "scheduler.agentId",
  "scheduler.dispatchInterval",
  "scheduler.recovery.autoBlockOnExhaustion",
  "scheduler.nudge.enabled",
  "scheduler.nudge.idleMinutes",
  "scheduler.nudge.inProgressMinutes",
  "scheduler.nudge.maxPerTicket",
  "scheduler.nudge.cooldownMinutes",
  "prompts.startWork",
  "prompts.unblock",
  "prompts.resumeWork",
  "prompts.discuss",
  "prompts.deliveryNudge",
  "prompts.wakeUp",
  "prompts.verification",
  "prompts.actions",
  "prompts.actions.*.icon",
  "prompts.actions.*.title",
  "prompts.actions.*.text",
  "prompts.actions.*.confirm",
  "pollIntervalMs",
  "watch.enabled",
] as const;

describe("plugin settings sections", () => {
  it("keeps the config key paths stable", () => {
    expect(schemaPaths(manifest.configSchema).sort()).toEqual([...CONFIG_PATHS].sort());
    expect(manifest.configSchema.additionalProperties).toBe(false);
  });

  it("keeps prompt schema fields aligned with the shared dashboard contract", () => {
    expect(Object.keys(manifest.configSchema.properties.prompts.properties)).toEqual([
      ...PROMPT_SETTING_KEYS,
    ]);
  });

  it("groups every immediate config key in exactly one named section", () => {
    expect(manifest.configGroups.map((group: { id: string }) => group.id)).toEqual([
      "store",
      "delivery",
      "ui",
      "writes",
      "sessions",
      "scheduler",
      "prompts",
      "advanced",
    ]);
    expect(
      manifest.configGroups.map((group: { title: string; order: number }) => [group.title, group.order]),
    ).toEqual([
      ["Store", 10],
      ["Delivery defaults", 15],
      ["UI", 20],
      ["Writes", 30],
      ["Sessions", 40],
      ["Scheduler", 50],
      ["Prompts", 60],
      ["Advanced", 70],
    ]);

    const immediateKeys = Object.keys(manifest.configSchema.properties);
    const assigned = manifest.configGroups.flatMap((group: { properties: string[] }) => group.properties);
    expect(assigned.sort()).toEqual(immediateKeys.sort());
    expect(new Set(assigned).size).toBe(assigned.length);
    for (const property of assigned) {
      expect(manifest.configSchema.properties).toHaveProperty(property);
    }
  });

  it("marks the prompt action text as multiline, leaving the schema unchanged", () => {
    expect(manifest.uiHints["prompts.actions"].layout).toBeUndefined();
    expect(manifest.uiHints["prompts.actions.*.text"].multiline).toBe(true);
    const actions = manifest.configSchema.properties.prompts.properties.actions;
    expect(actions.maxItems).toBe(20);
    expect(actions.items.required).toEqual(["title", "text"]);
    expect(actions.items.properties.text.maxLength).toBe(4000);
    expect(actions.default.map((entry: { title: string }) => entry.title)).toEqual([
      "Check status",
      "Decompose",
    ]);
  });

  it("labels and explains every setting, including a default where one exists", () => {
    expect(Object.keys(manifest.uiHints).sort()).toEqual([...UI_HINT_PATHS].sort());
    for (const [path, hint] of Object.entries(manifest.uiHints) as [string, { label?: string; help?: string }][]) {
      expect(hint.label?.trim(), path + " is missing a label").toBeTruthy();
      expect(hint.help?.trim(), path + " is missing help").toBeTruthy();
    }
  });

  it("enables bounded dated-deferral waking by default", () => {
    const deferrals = manifest.configSchema.properties.deferrals;
    expect(deferrals.default).toEqual({ autoWake: true, pollIntervalMs: 60_000 });
    expect(deferrals.properties.autoWake.default).toBe(true);
    expect(deferrals.properties.pollIntervalMs).toMatchObject({
      default: 60_000,
      minimum: 10_000,
    });
  });
});
