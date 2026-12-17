import { describe, expect, it } from "vitest";

import {
  buildActionPrompt,
  buildDeliveryNudgePrompt,
  buildDiscussPrompt,
  buildResumePrompt,
  buildStartPrompt,
  buildUnblockPrompt,
  buildVerificationPrompt,
} from "../../shared/prompts.ts";
import {
  buildDeliveryPhasePrompt,
  buildWakeUpNudgePrompt,
} from "../../shared/nudge-policy.ts";
import { buildBlockerRecoveryPrompt } from "../../shared/delivery-blockers.ts";
import { parseDeliveryPolicy } from "../delivery/delivery-policy.ts";
import {
  createDashboardSettingsService,
  type DashboardSettingsService,
} from "../store/dashboard-settings.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { SnapshotView } from "../store/snapshots.ts";
import type { WorkspaceRegistry } from "../store/workspaces.ts";
import {
  readDeferralsConfig,
  readFactoryPluginConfig,
  readNudgeTimingConfig,
  readPromptsConfig,
  readSessionsConfig,
} from "./config.ts";
import {
  createPromptBoardReader,
  createPromptPlanReader,
} from "./prompt-board-composition.ts";
import { buildPromptPluginContext } from "./prompt-plugin-context.ts";

const WORKSPACE_ID = "board-store";
const TICKET_ID = "ob-compose";

const STORE_PROMPTS = {
  startWork: "START {{ticketId}} {{#if (eq plugin.delivery.defaults.integrationMode \"pull_request\")}}plugin-pr{{else}}plugin-merge{{/if}} {{#if (eq board.delivery.integrationMode \"direct_merge\")}}board-merge{{else}}board-pr{{/if}} {{#unless board.delivery.reviewRequired}}no-review{{/unless}} {{#unless board.identity.color}}no-board-color{{/unless}} | {{title}}",
  resumeWork: "RESUME {{ticketId}} {{#if board.sessions.worktreeBaseRef}}{{board.sessions.worktreeBaseRef}}{{else}}missing-base{{/if}}",
  discuss: "DISCUSS {{ticketId}} {{#if (eq board.sources.sessionsWorktree \"store\")}}store-worktree{{/if}}",
  unblock: "UNBLOCK {{ticketId}} {{#if board.deferrals.autoWake}}wake{{else}}no-wake{{/if}} {{questions}}",
  deliveryNudge: "NUDGE {{ticketId}} {{#if (eq plugin.scheduler.capacity 4)}}plugin-capacity{{/if}} {{#if (eq board.scheduler.capacity 7)}}store-capacity{{/if}} {{nextAction}}",
  wakeUp: "WAKE {{ticketId}} {{#if (eq board.delivery.integrationHandoff \"staged\")}}staged{{/if}}",
  verification: "VERIFY {{ticketId}} {{sha}} {{#if board.delivery.requireVerification}}required{{/if}}",
  actions: [{ title: "Assess", text: "ACTION {{ticketId}} {{#if board.available}}available{{else}}unavailable{{/if}}", confirm: false }],
} as const;

function storeConfig(): Record<string, unknown> {
  return {
    "custom.openclaw.dashboard.schemaVersion": "1",
    "custom.openclaw.dashboard.prompts.startWork": STORE_PROMPTS.startWork,
    "custom.openclaw.dashboard.prompts.resumeWork": STORE_PROMPTS.resumeWork,
    "custom.openclaw.dashboard.prompts.discuss": STORE_PROMPTS.discuss,
    "custom.openclaw.dashboard.prompts.unblock": STORE_PROMPTS.unblock,
    "custom.openclaw.dashboard.prompts.deliveryNudge": STORE_PROMPTS.deliveryNudge,
    "custom.openclaw.dashboard.prompts.wakeUp": STORE_PROMPTS.wakeUp,
    "custom.openclaw.dashboard.prompts.verification": STORE_PROMPTS.verification,
    "custom.openclaw.dashboard.prompts.actions": JSON.stringify(STORE_PROMPTS.actions),
    "custom.openclaw.dashboard.sessions.worktree": "required",
    "custom.openclaw.dashboard.scheduler.capacity": "7",
    "custom.openclaw.dashboard.deferrals.autoWake": "false",
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "false",
    "custom.delivery.review.reviewer": "agent",
    "custom.delivery.review.independent": "true",
    "custom.delivery.cleanup.after_integration": "manual",
    "private.gateway.token": "top-secret-value",
  };
}

function snapshot(): SnapshotView {
  return {
    workspaceId: WORKSPACE_ID,
    generation: 1,
    capturedAt: "2026-12-09T10:00:00.000Z",
    refreshedAt: "2026-12-09T10:00:00.000Z",
    health: "ok",
    source: "live",
    ageMs: 0,
    boards: [{
      key: "delivery",
      epicId: "ob-delivery",
      name: "Delivery",
      markerNamespace: "openclawFactory",
      createdAt: "2026-12-09T09:00:00.000Z",
      updatedAt: "2026-12-09T09:00:00.000Z",
      issues: [{ id: TICKET_ID }],
      columns: [],
      deliveryDefaults: { requireVerification: true, requireIntegration: true },
    }],
    unfiled: [],
    diagnostics: [],
  } as SnapshotView;
}

function fixture() {
  const parsed = readFactoryPluginConfig({
    executable: "/private/bin/bd",
    workspaces: { [WORKSPACE_ID]: "/private/store" },
    token: "plugin-secret-value",
    delivery: {
      defaults: {
        integrationMode: "pull_request",
        targetBranch: "release",
        review: { required: true },
      },
    },
    sessions: { worktree: "auto", worktreeBaseRef: "origin/main" },
    scheduler: { capacity: 4 },
    deferrals: { autoWake: true },
    prompts: {
      startWork: "PLUGIN START {{ticketId}}",
      resumeWork: "PLUGIN RESUME {{ticketId}}",
      discuss: "PLUGIN DISCUSS {{ticketId}}",
      unblock: "PLUGIN UNBLOCK {{ticketId}} {{questions}}",
      deliveryNudge: "PLUGIN NUDGE {{ticketId}} {{nextAction}}",
      wakeUp: "PLUGIN WAKE {{ticketId}}",
      verification: "PLUGIN VERIFY {{ticketId}} {{sha}}",
      actions: [{ title: "Plugin action", text: "PLUGIN ACTION {{ticketId}}", confirm: true }],
    },
  });
  if (parsed.error || !parsed.config) throw new Error(parsed.error ?? "plugin fixture did not parse");
  const config = parsed.config;
  const promptPlugin = buildPromptPluginContext(config);
  const raw = storeConfig();
  const repository = {
    read: async () => ({ ok: true, value: structuredClone(raw), durationMs: 1 }),
    readFresh: async () => ({ ok: true, value: structuredClone(raw), durationMs: 1 }),
    write: async (_workspaceId: string, request: { key: string; value?: unknown; action: string }) => {
      if (request.action === "unset") delete raw[request.key];
      else raw[request.key] = request.value;
      return { ok: true, value: null, durationMs: 1 };
    },
  } as unknown as FactoryRepository;
  const dashboard: DashboardSettingsService = createDashboardSettingsService({
    repository,
    promptPlugin,
    plugin: {
      ...(config.prompts ? { prompts: config.prompts } : {}),
      ...(config.sessions ? { sessions: config.sessions } : {}),
      ...(config.scheduler?.capacity !== undefined ? { schedulerCapacity: config.scheduler.capacity } : {}),
      ...(config.scheduler?.nudge
        ? { nudge: {
            idleMinutes: config.scheduler.nudge.idleMinutes,
            inProgressMinutes: config.scheduler.nudge.inProgressMinutes,
          } }
        : {}),
      ...(config.deferrals ? { deferrals: { autoWake: config.deferrals.autoWake } } : {}),
    },
    validators: {
      prompts: readPromptsConfig,
      sessions: readSessionsConfig,
      nudge: readNudgeTimingConfig,
      deferrals: readDeferralsConfig,
    },
  });
  const snapshots = {
    refresh: async () => snapshot(),
  };
  const registry = {
    resolve: () => ({
      id: WORKSPACE_ID,
      root: "/private/store",
      display: {
        name: "Visible store",
        description: "Visible description",
        columns: {},
        overrides: {},
      },
    }),
  } as unknown as WorkspaceRegistry;
  const board = createPromptBoardReader({
    config,
    repository,
    registry,
    snapshots: snapshots as never,
    dashboard,
  });
  const plan = createPromptPlanReader({ config, dashboard, board });
  const policy = parseDeliveryPolicy(Object.fromEntries(
    Object.entries(raw).filter((entry): entry is [string, string] => typeof entry[1] === "string"),
  ));
  return { config, dashboard, plan, policy, promptPlugin, raw };
}

describe("production prompt composition", () => {
  it("renders every saved lifecycle, action and scheduler nudge path from one prompt-safe contract", async () => {
    const { plan, policy, promptPlugin } = fixture();
    const resolved = await plan(WORKSPACE_ID, { id: TICKET_ID }, policy);
    const actor = "openclaw-primary:writer:preview";
    const title = "Literal {{plugin.token}} {{#if board.available}}not evaluated{{/if}}";
    const row = {
      id: TICKET_ID,
      title,
      issueType: "task",
      status: "open",
      priority: 2,
      labels: ["conditional"],
      assignee: "writer",
      integrationChoice: undefined,
      integrationChoiceError: undefined,
    } as const;

    expect(resolved.context.plugin).toEqual(promptPlugin);
    expect(resolved.context.board).toMatchObject({
      available: true,
      identity: { key: "delivery", name: "Delivery" },
      sessions: { worktree: "required", worktreeBaseRef: "origin/main" },
      scheduler: { capacity: 7 },
      deferrals: { autoWake: false },
      delivery: {
        factsStatus: "available",
        policyStatus: "initialized",
        integrationMode: "direct_merge",
        reviewRequired: false,
        requireVerification: true,
        requireIntegration: true,
      },
      sources: { sessionsWorktree: "store", schedulerCapacity: "store", deferralsAutoWake: "store" },
    });

    const rendered = [
      buildStartPrompt(resolved.prompts.startWork!, row, actor, "delivery", resolved.context),
      buildResumePrompt(resolved.prompts.resumeWork!, { ...row, status: "blocked" }, actor, "delivery", resolved.context),
      buildDiscussPrompt(resolved.prompts.discuss!, row, { boardKey: "delivery", context: resolved.context }),
      buildUnblockPrompt(resolved.prompts.unblock!, {
        ticketId: TICKET_ID,
        title,
        assignee: "writer",
        actor,
        context: resolved.context,
        answers: [{ question: "Proceed?", answer: "Yes" }],
      }),
      buildActionPrompt(resolved.prompts.actions![0]!.text, "Assess", row, actor, "delivery", resolved.context),
      buildDeliveryNudgePrompt(resolved.prompts.deliveryNudge!, {
        ticketId: TICKET_ID,
        title,
        assignee: "writer",
        phase: "evidence",
        blocker: "check_missing",
        action: "request_verification",
        attempt: 1,
        limit: 3,
        actor,
        nextAction: "Run the exact verification.",
        context: resolved.context,
      }),
      buildWakeUpNudgePrompt({
        ticketId: TICKET_ID,
        title,
        status: "in_progress",
        assignee: "writer",
        actor,
        context: resolved.context,
      }, resolved.prompts.wakeUp),
      buildVerificationPrompt({
        ticketId: TICKET_ID,
        title,
        assignee: "writer",
        sha: "73bf03d9b448",
        branch: "main",
        actor,
        context: resolved.context,
      }, resolved.prompts.verification),
    ].join("\n---\n");

    expect(rendered).toContain("START ob-compose plugin-pr board-merge no-review no-board-color");
    expect(rendered).toContain("RESUME ob-compose origin/main");
    expect(rendered).toContain("DISCUSS ob-compose store-worktree");
    expect(rendered).toContain("UNBLOCK ob-compose no-wake 1. Proceed?");
    expect(rendered).toContain("ACTION ob-compose available");
    expect(rendered).toContain("NUDGE ob-compose plugin-capacity store-capacity Run the exact verification.");
    expect(rendered).toContain("WAKE ob-compose staged");
    expect(rendered).toContain("VERIFY ob-compose 73bf03d9b448 required");
    expect(rendered).toContain(title);
    expect(rendered).not.toContain("PLUGIN START");
    expect(rendered).not.toContain("plugin-secret-value");
    expect(rendered).not.toContain("top-secret-value");
    expect(rendered).not.toContain("/private/");
    expect(JSON.stringify(resolved.context)).not.toMatch(/private|secret|token/i);
  });

  it("rejects malformed overrides on save and ignores hostile persisted overrides at dispatch", async () => {
    const { dashboard, plan, policy, raw } = fixture();
    await expect(dashboard.update(WORKSPACE_ID, {
      prompts: { startWork: "Start {{unknown.privateValue}}" },
    })).rejects.toThrow(/Unknown prompt placeholder/);
    expect(raw["custom.openclaw.dashboard.prompts.startWork"]).toBe(STORE_PROMPTS.startWork);

    raw["custom.openclaw.dashboard.prompts.startWork"] = "Start {{#if ticketId}}{{unknown.privateValue}}{{/if}}";
    const resolved = await plan(WORKSPACE_ID, { id: TICKET_ID }, policy);
    expect(resolved.prompts.startWork).toBe("PLUGIN START {{ticketId}}");
    expect(buildStartPrompt(resolved.prompts.startWork!, {
      id: TICKET_ID,
      title: "Compose",
      issueType: "task",
      status: "open",
      priority: 2,
      labels: [],
      assignee: "writer",
      integrationChoice: undefined,
      integrationChoiceError: undefined,
    }, "openclaw-primary:writer:preview", "delivery", resolved.context)).toContain("PLUGIN START ob-compose");
  });

  it("degrades the prompt board when delivery policy changed after planning", async () => {
    const { plan, policy, raw } = fixture();
    raw["custom.delivery.target_branch"] = "release";

    const resolved = await plan(WORKSPACE_ID, { id: TICKET_ID }, policy);
    expect(resolved.context.board.available).toBe(false);
    expect(resolved.context.board.availability).toBe("unavailable");
    expect(resolved.context.board.delivery.factsStatus).toBe("unavailable");
    expect(resolved.context.board.diagnostic).toMatch(/changed after dispatch was planned/i);
  });

  it("inventory-checks protected blocks across every mutable production family", () => {
    const primaryActor = "openclaw-primary:writer:preview";
    const reviewerActor = "openclaw-reviewer:writer:review";
    const integratorActor = "openclaw-integrator:writer:integrate";
    const phaseBase = {
      ticketId: TICKET_ID,
      title: "Compose",
      assignee: "writer",
      targetBranch: "main",
      integrationMode: "direct_merge" as const,
      reviewRequired: false,
      sourceSha: "a".repeat(40),
      targetSha: "b".repeat(40),
    };
    const prompts = {
      start: buildStartPrompt("START {{ticketId}}", {
        id: TICKET_ID, title: "Compose", issueType: "bug", status: "open", priority: 1,
        labels: [], assignee: "writer", integrationChoice: undefined, integrationChoiceError: undefined,
      }, primaryActor),
      resume: buildResumePrompt("RESUME {{ticketId}}", {
        id: TICKET_ID, title: "Compose", status: "blocked", assignee: "writer",
      }, primaryActor),
      unblock: buildUnblockPrompt("UNBLOCK {{ticketId}}", {
        ticketId: TICKET_ID, title: "Compose", assignee: "writer", actor: primaryActor,
        answers: [{ question: "Proceed?", answer: "Yes" }],
      }),
      verification: buildVerificationPrompt({
        ticketId: TICKET_ID, title: "Compose", assignee: "writer", actor: primaryActor,
        sha: "a".repeat(40), branch: "main",
      }),
      review: buildDeliveryPhasePrompt({
        ...phaseBase, phase: "review", actor: reviewerActor,
      }),
      evidence: buildDeliveryPhasePrompt({
        ...phaseBase, phase: "evidence", actor: primaryActor,
      }),
      publication: buildDeliveryPhasePrompt({
        ...phaseBase, phase: "publication", integrationMode: "pull_request", actor: primaryActor,
      }),
      prCorrection: buildDeliveryPhasePrompt({
        ...phaseBase,
        phase: "pr_changes",
        integrationMode: "pull_request",
        actor: primaryActor,
        pullRequest: { url: "https://example.invalid/pull/1", headSha: "a".repeat(40), workspacePath: "/repo" },
        pullRequestFindings: [{ id: "finding-1", kind: "review", reviewerLogin: null, path: null, firstComment: "Fix", firstCommentUrl: null }],
      }),
      directIntegration: buildDeliveryPhasePrompt({
        ...phaseBase, phase: "integration", actor: integratorActor, repositoryRoot: "/repo",
        worktree: "/repo-ticket",
      }),
      noIntegration: buildDeliveryPhasePrompt({
        ...phaseBase, phase: "integration", integrationMode: "none", actor: integratorActor,
      }),
      wakeUp: buildWakeUpNudgePrompt({
        ticketId: TICKET_ID, title: "Compose", assignee: "writer", actor: primaryActor,
      }),
      blockerRecovery: buildBlockerRecoveryPrompt({
        action: "request_verification", blockerCode: "check_stale", ticketId: TICKET_ID,
        title: "Compose", assignee: "writer", actor: primaryActor, sha: "a".repeat(40),
        targetBranch: "main",
      }),
    };

    for (const [family, prompt] of Object.entries(prompts)) {
      expect(prompt, family).toContain("# Factory identity contract");
      expect(prompt.match(/# Factory identity contract/g), family).toHaveLength(1);
      expect(prompt.match(/## If genuinely blocked/g), family).toHaveLength(1);
      expect(prompt, family).not.toContain("## Delivery role attribution");
    }
    for (const [family, prompt] of Object.entries(prompts)) {
      const policyBlocks = (prompt.match(/## Fixed live delivery policy/g) ?? []).length +
        (prompt.match(/^# Fixed delivery requirements$/gm) ?? []).length;
      expect(policyBlocks, family).toBeLessThanOrEqual(1);
    }
  });
});
