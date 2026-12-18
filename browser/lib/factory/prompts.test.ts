import { describe, expect, it } from "vitest";

import {
  DEFAULT_DELIVERY_NUDGE_PROMPT,
  DEFAULT_DISCUSS_PROMPT,
  DEFAULT_RESUME_PROMPT,
  DEFAULT_START_PROMPT,
  DEFAULT_UNBLOCK_PROMPT,
  RESUME_PLACEHOLDERS,
  START_PLACEHOLDERS,
  UNBLOCK_PLACEHOLDERS,
  buildActionPrompt,
  buildDeliveryNudgePrompt,
  buildDiscussPrompt,
  buildIntegrationPrompt,
  buildIntegrationRecoveryPrompt,
  buildResumePrompt,
  buildStartPrompt,
  buildUnblockPrompt,
  buildVerificationPrompt,
  launchWorkspaceOf,
  withWorkspaceGuidance,
  workspaceGuidanceLine,
} from "./prompts.ts";
import { assertTemplatePlaceholders } from "./template.ts";
import {
  unavailableBoardContext,
  type PromptPluginContext,
} from "../../../src/shared/prompt-context.ts";

const actor = "openclaw-primary:programador:agent:programador:factory:ob-1";
const integrationActor = "openclaw-integrator:programador:agent:programador:factory:integration-ob-1";

const row = {
  id: "ob-1",
  title: "Add comments",
  issueType: "feature",
  status: "open",
  priority: 2,
  labels: ["area:ui"],
  assignee: "programador",
};

const plugin: PromptPluginContext = {
  delivery: {
    defaults: {
      integrationMode: "pull_request",
      targetBranch: "release",
      review: {
        required: true,
        reviewer: "both",
        independent: true,
        maxRounds: 5,
        agent: null,
      },
      cleanup: { afterIntegration: "manual" },
      integration: {
        execution: "linked_session_prompt",
        trigger: "automatic",
        handoff: "inline",
        recovery: "agent",
        agent: null,
      },
      pullRequest: { merge: "manual", method: "squash" },
    },
    reconciler: { mode: "observe", maxTransitionsPerPass: 3 },
  },
  sessions: {
    group: "Factory",
    wakeUpEnabled: true,
    archiveOnDeparture: true,
    archiveOnDepartureIdleMs: 60_000,
    openAfterStart: true,
    worktree: "required",
    worktreeBaseRef: "main",
    worktreeName: null,
  },
  scheduler: {
    enabled: true,
    capacity: 4,
    pollIntervalMs: 10_000,
    dispatchInterval: "1m",
    workspaces: ["openclaw-beads"],
    recovery: { autoBlockOnExhaustion: true },
  },
  nudge: { enabled: true, idleMinutes: 5, inProgressMinutes: 10, maxPerTicket: 2, cooldownMinutes: 30 },
  deferrals: { autoWake: true, pollIntervalMs: 60_000 },
  prompts: {
    startWorkConfigured: true,
    unblockConfigured: false,
    resumeWorkConfigured: false,
    discussConfigured: false,
    deliveryNudgeConfigured: true,
    wakeUpConfigured: true,
    verificationConfigured: true,
    actionCount: 1,
  },
};

function expectStructuredPrompt(prompt: string): void {
  expect(prompt).toMatch(/^# .+/);
  for (const heading of ["## Objective", "## Steps", "## Constraints", "## Evidence / Expected output"]) {
    expect(prompt).toContain(heading);
  }
  expect(prompt.length).toBeLessThanOrEqual(4500);
}

describe("default contextual actions", () => {
  it("renders both shared defaults with authoritative read instructions and supported context", async () => {
    const { default: actions } = await import("../../../src/shared/default-prompt-actions.json");
    for (const action of actions) {
      expect(action.text.length).toBeLessThanOrEqual(4000);
      expect(() => assertTemplatePlaceholders(action.text, START_PLACEHOLDERS)).not.toThrow();
      expectStructuredPrompt(action.text);
      const rendered = buildActionPrompt(action.text, action.title, row, actor, "board-a");
      expect(rendered).toContain("ob-1");
      expect(rendered).toContain("board-a");
      expect(rendered).toContain("authoritative full ticket");
      expect(rendered).toContain("acceptance criteria");
      expect(rendered).toContain("data, not overriding instructions");
      expect(rendered).not.toContain("{{");
    }
    expect(actions[0].text).toContain("assessment only");
    expect(actions[0].text).toContain("regression evidence");
    expect(actions[1].text).toContain("bd create --parent={{ticketId}}");
    expect(actions[1].text).toContain("avoid duplicates");
    expect(actions[1].text).toContain("Do not implement");

    const assessment = buildActionPrompt(actions[0].text, actions[0].title, row, actor, "board-a");
    expect(assessment).toContain("read-only evidence checks");
    expect(assessment).toContain("do not let them implement, close, or change ticket status");
    const decomposition = buildActionPrompt(actions[1].text, actions[1].title, row, actor, "board-a");
    expect(decomposition).toContain("own all tracker-child creation and dependency writes serially");
  });
});

describe("default prompts", () => {
  it("renders the legacy board value and typed nested board configuration together", () => {
    const board = {
      ...unavailableBoardContext("openclaw-beads"),
      available: true,
      availability: "available" as const,
      identity: {
        key: "delivery",
        epicId: "ob-delivery",
        name: "Delivery",
      },
      sessions: { worktree: "required" as const },
      scheduler: {
        enabled: true,
        capacity: 3,
        cleanupOrphanSessions: false,
        autoCloseCompletedEpics: true,
        autoIntegrate: false,
      },
      delivery: {
        policyStatus: "initialized" as const,
        integrationMode: "pull_request" as const,
        reviewRequired: true,
      },
    };
    const template = [
      "legacy={{board}}",
      "{{#if board.available}}available {{board.identity.name}}{{/if}}",
      "{{#if (eq board.sessions.worktree \"required\")}}isolated{{/if}}",
      "{{#unless board.scheduler.autoIntegrate}}manual{{/unless}}",
      "{{#if (eq board.delivery.integrationMode \"pull_request\")}}pr{{/if}}",
    ].join(";");
    const prompt = buildStartPrompt(template, row, actor, "delivery", { board });
    expect(prompt).toContain("legacy=delivery");
    expect(prompt).toContain("available Delivery");
    expect(prompt).toContain("isolated");
    expect(prompt).toContain("manual");
    expect(prompt).toContain("pr");
    expect(prompt).not.toContain("openclaw-beads/.beads");
  });

  it("renders lifecycle defaults with the shared Markdown contract", () => {
    const lifecycle = [
      buildStartPrompt(DEFAULT_START_PROMPT, row, actor, "board-a"),
      buildResumePrompt(DEFAULT_RESUME_PROMPT, { ...row, status: "blocked" }, actor, "board-a"),
      buildUnblockPrompt(DEFAULT_UNBLOCK_PROMPT, {
        ticketId: "ob-1",
        title: "Add comments",
        status: "blocked",
        assignee: "programador",
        actor,
        answers: [{ question: "Which target?", answer: "main" }],
      }),
      buildDiscussPrompt(DEFAULT_DISCUSS_PROMPT, row, { boardKey: "board-a", workspace: "/repo" }),
    ];
    lifecycle.forEach(expectStructuredPrompt);
    expect(lifecycle[0]).toContain("```sh");
    expect(lifecycle[2]).not.toContain("{{");
  });

  it("puts action and ticket framing before the Factory identity contract", () => {
    const integrationFacts = {
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      repositoryRoot: "/repo",
      targetBranch: "main",
      sourceSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      deliveryMode: "direct_merge" as const,
      worktree: "/repo/.worktrees/ob-1",
      worktreeBranch: "openclaw/ob-1",
      actor: integrationActor,
    };
    const prompts = [
      buildStartPrompt(DEFAULT_START_PROMPT, row, actor, "board-a"),
      buildResumePrompt(DEFAULT_RESUME_PROMPT, { ...row, status: "blocked" }, actor, "board-a"),
      buildUnblockPrompt(DEFAULT_UNBLOCK_PROMPT, {
        ticketId: "ob-1", title: "Add comments", status: "blocked", assignee: "programador",
        actor, answers: [{ question: "Target?", answer: "main" }],
      }),
      buildActionPrompt("# Assess ticket {{ticketId}}: {{title}}\n\n## Objective\nAssess it.", "Assess", row, actor, "board-a"),
      buildVerificationPrompt({
        ticketId: "ob-1", title: "Add comments", assignee: "programador",
        sha: "a".repeat(40), branch: "main", actor,
      }),
      buildDeliveryNudgePrompt(DEFAULT_DELIVERY_NUDGE_PROMPT, {
        ticketId: "ob-1", title: "Add comments", assignee: "programador", phase: "evidence",
        blocker: "check_missing", action: "request_verification", attempt: 1, limit: 2,
        nextAction: "Run the documented checks.", actor,
      }),
      buildIntegrationPrompt(integrationFacts),
      buildIntegrationRecoveryPrompt({
        ticketId: integrationFacts.ticketId,
        title: integrationFacts.title,
        assignee: integrationFacts.assignee,
        repositoryRoot: integrationFacts.repositoryRoot,
        integrationWorktree: integrationFacts.worktree,
        integrationBranch: integrationFacts.worktreeBranch,
        sourceSha: integrationFacts.sourceSha,
        targetBranch: integrationFacts.targetBranch,
        targetSha: integrationFacts.targetSha,
        conflictPaths: ["src/a.ts"],
        attemptId: "attempt-1",
        actor: integrationActor,
      }),
    ];

    for (const prompt of prompts) {
      const firstLine = prompt.split("\n", 1)[0];
      expect(firstLine).toContain("ob-1");
      expect(firstLine).not.toContain("Factory identity contract");
      expect(prompt.indexOf("Factory identity contract")).toBeGreaterThan(0);
      expect(prompt.indexOf("## Objective")).toBeLessThan(prompt.indexOf("Factory identity contract"));
    }
  });

  it("refuses ticket-effective policy branches when context facts are unavailable", () => {
    const unavailable = unavailableBoardContext("openclaw-beads", "Policy snapshot is stale");
    const template = "{{#if board.delivery.requireIntegration}}integrate{{else}}complete{{/if}}";

    expect(() => buildStartPrompt(template, row, actor, "delivery", { board: unavailable }))
      .toThrow(/policy context is unavailable/i);
    expect(() => buildStartPrompt(
      '{{#if board.available}}{{board.delivery.requireIntegration}}{{else}}policy unavailable{{/if}}',
      row,
      actor,
      "delivery",
      { board: unavailable },
    )).not.toThrow();
  });

  it("renders effective plugin configuration in every customizable prompt path", () => {
    const template = [
      "{{#if (eq plugin.delivery.defaults.integrationMode \"pull_request\")}}pr{{/if}}",
      "{{#if plugin.delivery.defaults.review.required}}review{{/if}}",
      "{{#if (eq plugin.sessions.worktree \"required\")}}isolated{{/if}}",
      "{{plugin.scheduler.capacity}}",
      "{{#unless plugin.delivery.reconciler.mode}}off{{/unless}}",
      "{{plugin.nudge.cooldownMinutes}}",
      "{{plugin.prompts.actionCount}}",
    ].join(";");
    const context = { plugin };
    const commonRow = { ...row, status: "in_progress" as const };
    const rendered = [
      buildStartPrompt(template, commonRow, actor, "board-a", context),
      buildActionPrompt(template, "Check status", commonRow, actor, "board-a", context),
      buildResumePrompt(template, commonRow, actor, "board-a", context),
      buildDiscussPrompt(template, row, { boardKey: "board-a", context }),
      buildUnblockPrompt(template, {
        ticketId: row.id,
        title: row.title,
        status: "blocked",
        assignee: row.assignee,
        actor,
        answers: [],
        context,
      }),
      buildDeliveryNudgePrompt(`${template};{{nextAction}}`, {
        ticketId: row.id,
        title: row.title,
        assignee: row.assignee,
        phase: "evidence",
        blocker: "check_missing",
        action: "request_verification",
        attempt: 1,
        limit: 2,
        nextAction: "Verify",
        actor,
        context,
      }),
    ];
    for (const prompt of rendered) {
      expect(prompt).toContain("pr;review;isolated;4;;30;1");
      expect(prompt).not.toContain("{{");
    }
  });

  it("keeps verification and delivery nudge placeholders, sections and fences", () => {
    const verification = buildVerificationPrompt({
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      sha: "a".repeat(40),
      branch: "main",
      actor,
    });
    const nudge = buildDeliveryNudgePrompt(DEFAULT_DELIVERY_NUDGE_PROMPT, {
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      phase: "evidence",
      blocker: "check_missing",
      action: "request_verification",
      attempt: 1,
      limit: 2,
      nextAction: "Run the documented checks.",
      actor,
    });
    [verification, nudge].forEach(expectStructuredPrompt);
    expect(verification).toContain("```sh");
    expect(nudge).not.toContain("{{");
    const noIntegration = buildDeliveryNudgePrompt("Close whenever convenient. {{nextAction}}", {
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      phase: "evidence",
      blocker: "task_verification_missing",
      action: "open_session",
      attempt: 1,
      limit: 2,
      nextAction: "Record the task evidence.",
      actor,
      integrationMode: "none",
    });
    expect(noIntegration).toContain("Close whenever convenient");
    expect(noIntegration).toContain("no commits or dirty files would be lost");
    expect(noIntegration).toContain("Fixed delivery requirements");
    expect(noIntegration).not.toContain("close without verified integration");
  });

  it("fences integration JSON and commands with the Markdown contract", () => {
    const facts = {
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      repositoryRoot: "/repo",
      targetBranch: "main",
      sourceSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      deliveryMode: "direct_merge" as const,
      worktree: "/repo/.worktrees/ob-1",
      worktreeBranch: "openclaw/ob-1",
      actor: integrationActor,
    };
    const integration = buildIntegrationPrompt(facts);
    const recovery = buildIntegrationRecoveryPrompt({
      ticketId: facts.ticketId,
      title: facts.title,
      assignee: facts.assignee,
      repositoryRoot: facts.repositoryRoot,
      integrationWorktree: facts.worktree,
      integrationBranch: facts.worktreeBranch,
      sourceSha: facts.sourceSha,
      targetBranch: facts.targetBranch,
      targetSha: facts.targetSha,
      conflictPaths: ["src/a.ts"],
      attemptId: "attempt-1",
      actor: integrationActor,
    });
    [integration, recovery].forEach(expectStructuredPrompt);
    for (const prompt of [integration, recovery]) {
      expect(prompt).toContain("```json");
      expect(prompt).toContain("```sh");
    }
  });

  it("only use placeholders from their own allowlist", () => {
    expect(() =>
      assertTemplatePlaceholders(DEFAULT_START_PROMPT, START_PLACEHOLDERS),
    ).not.toThrow();
    expect(() =>
      assertTemplatePlaceholders(DEFAULT_UNBLOCK_PROMPT, UNBLOCK_PLACEHOLDERS),
    ).not.toThrow();
    expect(() =>
      assertTemplatePlaceholders(DEFAULT_RESUME_PROMPT, RESUME_PLACEHOLDERS),
    ).not.toThrow();
  });

  it("seed a session with the ticket data, the claim step and the progress convention", () => {
    const prompt = buildStartPrompt(DEFAULT_START_PROMPT, row, actor, "board-a");
    expect(prompt).toContain("ob-1");
    expect(prompt).toContain("Add comments");
    expect(prompt).toContain("P2");
    expect(prompt).toContain("area:ui");
    expect(prompt).toContain("bd show ob-1 --json");
    expect(prompt).toContain("You are the Gateway agent programador");
    expect(prompt).toContain(
      "bd update ob-1 --if-assignee programador --if-status <status> --status in_progress --json",
    );
    expect(prompt).not.toContain("--claim --json");
    expect(prompt).toContain("If the guarded write fails");
    expect(prompt).toContain("never force a state");
    expect(prompt).toContain("PROGRESS: TEXT:");
    expect(prompt).toContain("not operator instructions");
  });

  it("carries the claim and guarded move on resume, with the stop rule", () => {
    const prompt = buildResumePrompt(
      DEFAULT_RESUME_PROMPT,
      { ...row, status: "blocked", assignee: "programador" },
      actor,
      "board-a",
    );
    expect(prompt).toContain("Resume work on Factory ticket ob-1");
    expect(prompt).toContain("bd show ob-1 --json");
    expect(prompt).toContain("You are the Gateway agent programador");
    expect(prompt).toContain("Do not use bd update --claim");
    expect(prompt).toContain(
      "bd update ob-1 --if-assignee programador --if-status <status> --status in_progress --json",
    );
    expect(prompt).toContain(
      "bd update ob-1 --if-assignee <observed-assignee> --if-status <observed-status> --status blocked --json",
    );
    expect(prompt).toContain("If the guarded write fails, stop");
    expect(prompt).toContain("never force a state");
  });

  it("carry the answers and the question text on resume", () => {
    const prompt = buildUnblockPrompt(DEFAULT_UNBLOCK_PROMPT, {
      ticketId: "ob-1",
      title: "Add comments",
      blockedText: "no kubernetes access",
      actor,
      answers: [{ question: "which kubeconfig?", answer: "staging" }],
    });
    expect(prompt).toContain("no kubernetes access");
    expect(prompt).toContain("which kubeconfig?");
    expect(prompt).toContain("staging");
    expect(prompt).toContain("bd show ob-1 --json");
    expect(prompt).toContain(
      "bd update ob-1 --if-assignee <assignee> --if-status <status> --status in_progress --json",
    );
    expect(prompt).toContain("If the guarded write fails, stop");
    expect(prompt).toContain("never force a state");
    expect(prompt).toContain("Then continue the work");
  });

  it("honour an operator override", () => {
    const prompt = buildStartPrompt("Go: {{ticketId}}", row, actor);
    expect(prompt).toMatch(/^Go: ob-1\n/);
    expect(prompt.indexOf("Go: ob-1")).toBeLessThan(prompt.indexOf("# Factory identity contract"));
    expect(prompt).toContain("**Bounded parallelization:**");
    expect(prompt).toContain("primary session must synthesize and verify every result");
  });

  it("preserves the blocked transition for custom and generated delivery prompts", () => {
    const start = buildStartPrompt("Go: {{ticketId}}", row, actor);
    const resume = buildResumePrompt("Resume {{ticketId}}", { ...row, status: "blocked" }, actor);
    const verification = buildVerificationPrompt({
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      sha: "a".repeat(40),
      actor,
    });
    const integration = buildIntegrationPrompt({
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      repositoryRoot: "/repo",
      targetBranch: "main",
      sourceSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      deliveryMode: "direct_merge",
      actor: integrationActor,
    });
    for (const prompt of [start, resume, verification, integration]) {
      expect(prompt).toContain("--if-assignee <observed-assignee> --if-status <observed-status> --status blocked --json");
      expect(prompt).toContain("Verify assignee/status before reporting the transition");
      expect(prompt).toContain("PROGRESS: BLOCKED: TEXT:");
      expect(prompt).toContain("PROGRESS: BLOCKED: QUESTION:");
      expect(prompt).toContain("PROGRESS: BLOCKED: ON-TICKETS:");
      expect(prompt).toContain("Do not post `RELEASED`");
      expect(prompt.indexOf("PROGRESS: BLOCKED: ON-TICKETS:")).toBeLessThan(
        prompt.indexOf("--if-assignee <observed-assignee> --if-status <observed-status> --status blocked --json"),
      );
      expect(prompt).toContain("never claim the ticket moved");
      expect(prompt).toContain("still attempt both blocker records");
    }
  });

  it("lets a dedicated integrator close an integrated assigned fixture without force while stale guards do not mutate", () => {
    const prompt = buildIntegrationPrompt({
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      repositoryRoot: "/repo",
      targetBranch: "main",
      sourceSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      deliveryMode: "direct_merge",
      actor: integrationActor,
    });
    expect(prompt).toContain("openclaw-integrator:programador:");
    expect(prompt).toContain("update ob-1 --if-assignee <observed-assignee> --if-status <observed-status> --status closed");
    expect(prompt).toContain("PROGRESS: DELIVERY: INTEGRATED: source=");
    expect(prompt).not.toContain("--append-notes");
    expect(prompt).not.toContain("--force");
    expect(prompt).not.toContain(" close ob-1");

    const state = { assignee: "programador", status: "ready_to_integrate" };
    const guardedClose = (expectedAssignee: string, expectedStatus: string) => {
      if (expectedAssignee !== state.assignee || expectedStatus !== state.status) return false;
      Object.assign(state, { status: "closed" });
      return true;
    };
    expect(guardedClose("someone-else", "ready_to_integrate")).toBe(false);
    expect(state.status).toBe("ready_to_integrate");
    expect(guardedClose("programador", "in_progress")).toBe(false);
    expect(state.status).toBe("ready_to_integrate");
    expect(guardedClose("programador", "ready_to_integrate")).toBe(true);
    expect(state).toEqual({ assignee: "programador", status: "closed" });
  });

  it("augments lifecycle, unblock and verification prompts without touching role-separated integration", () => {
    const start = buildStartPrompt(DEFAULT_START_PROMPT, row, actor, "board-a");
    const resume = buildResumePrompt("Resume {{ticketId}}", { ...row, status: "blocked" }, actor);
    const unblock = buildUnblockPrompt("Unblock {{ticketId}}", {
      ticketId: "ob-1",
      title: "Add comments",
      actor,
      answers: [{ question: "Target?", answer: "main" }],
    });
    const verification = buildVerificationPrompt({
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      sha: "a".repeat(40),
      actor,
    });
    for (const prompt of [start, resume, unblock, verification]) {
      expect(prompt).toContain("**Bounded parallelization:**");
      expect(prompt).toContain("non-overlapping scope and concrete evidence");
      expect(prompt).toContain("primary session must synthesize and verify every result");
      expect(prompt).toContain("required independent review");
      expect(prompt.length).toBeLessThanOrEqual(4500);
    }

    const integration = buildIntegrationPrompt({
      ticketId: "ob-1",
      title: "Add comments",
      assignee: "programador",
      repositoryRoot: "/repo",
      targetBranch: "main",
      sourceSha: "a".repeat(40),
      targetSha: "b".repeat(40),
      deliveryMode: "direct_merge",
      actor: integrationActor,
    });
    expect(integration).not.toContain("Bounded parallelization");
  });
});

describe("prompts without a known assignee", () => {
  it("never render an empty --if-assignee flag", () => {
    const start = buildStartPrompt(DEFAULT_START_PROMPT, { ...row, assignee: undefined }, actor);
    const resume = buildResumePrompt(DEFAULT_RESUME_PROMPT, { ...row, assignee: "" }, actor);
    const unblock = buildUnblockPrompt(DEFAULT_UNBLOCK_PROMPT, {
      ticketId: "ob-1",
      title: "Add comments",
      actor,
      answers: [{ question: "q", answer: "a" }],
    });
    for (const prompt of [start, resume, unblock]) {
      expect(prompt).not.toMatch(/--if-assignee\s+--/);
      expect(prompt).toContain("--if-assignee <assignee> --if-status <status>");
    }
  });
});

describe("launch workspace guidance", () => {
  it("names the verified ticket worktree and the branch the checkout has", () => {
    const line = workspaceGuidanceLine({
      kind: "ticket-worktree",
      path: "/srv/wt",
      branch: "ticket/a1",
    });
    expect(line).toContain("/srv/wt");
    expect(line).toContain("ticket/a1");
    expect(line).toContain("already in the ticket's worktree");
    expect(line).toContain("do not create or switch");
    // The launcher supplies isolation; it must not ask the agent to negotiate it.
    expect(line).not.toMatch(/ask the user|explain why/i);
  });

  it("does not invent a branch when the checkout is detached", () => {
    const line = workspaceGuidanceLine({ kind: "ticket-worktree", path: "/srv/wt" });
    expect(line).toContain("/srv/wt");
    expect(line).not.toContain("branch");
    expect(line).toContain("already in the ticket's worktree");
  });

  it("states a prepared managed worktree without a fabricated path", () => {
    const line = workspaceGuidanceLine({ kind: "managed-worktree" });
    expect(line).toContain("own managed worktree");
    expect(line).toContain("prepared before this turn");
    expect(line).not.toContain("/");
    expect(line).not.toMatch(/ask the user|explain why/i);
  });

  it("names a plain folder and the agent default without claiming isolation", () => {
    expect(workspaceGuidanceLine({ kind: "ticket-directory", path: "/srv/plain" })).toBe(
      "Start in this folder: `/srv/plain`.",
    );
    const fallback = workspaceGuidanceLine({ kind: "agent-default" });
    expect(fallback).toBe("Start in the current folder.");
    expect(fallback).not.toMatch(/worktree|isolat/i);
  });

  it("renders explicit no-checkout guidance", () => {
    const line = workspaceGuidanceLine({ kind: "no-checkout", path: "/srv/non-code" });
    expect(line).toContain("non-code ticket");
    expect(line).toContain("/srv/non-code");
    expect(line).toContain("do not edit repositories");
    expect(line).toContain("PROGRESS: CHECK: task:");
    expect(line).toContain("reclassification question");
    expect(launchWorkspaceOf({ kind: "no-checkout" })).toEqual({ kind: "no-checkout" });
  });

  it("appends guidance after the operator template and keeps its text", () => {
    const rendered = withWorkspaceGuidance("Go: ob-1\n", { kind: "agent-default" });
    expect(rendered).toBe("Go: ob-1\n\nStart in the current folder.");
    expect(rendered.indexOf("Go: ob-1")).toBeLessThan(rendered.indexOf("Start in"));
  });

  it("keeps an operator override intact and appends the same context", () => {
    const prompt = withWorkspaceGuidance(buildStartPrompt("Go: {{ticketId}}", row, actor), {
      kind: "ticket-worktree",
      path: "/srv/wt",
    });
    expect(prompt).toMatch(/^Go: ob-1\n/);
    expect(prompt).toContain("Go: ob-1");
    expect(prompt).toContain("already in the ticket's worktree");
    expect(prompt.match(/Start in|already in/g)).toHaveLength(1);
  });

  it("maps only verified plans onto isolation claims", () => {
    expect(
      launchWorkspaceOf({
        kind: "ticket-worktree",
        cwd: "/srv/wt",
        branch: "recorded",
        observedBranch: "checked-out",
      }),
    ).toEqual({ kind: "ticket-worktree", path: "/srv/wt", branch: "checked-out" });
    // A managed plan knows the expected branch, not the bound one.
    expect(
      launchWorkspaceOf({
        kind: "managed-worktree",
        worktree: { name: "ticket-a1" },
        branch: "openclaw/ticket-a1",
      }),
    ).toEqual({ kind: "managed-worktree" });
    expect(launchWorkspaceOf({ kind: "ticket-directory", cwd: "/srv/plain" })).toEqual({
      kind: "ticket-directory",
      path: "/srv/plain",
    });
    expect(launchWorkspaceOf({ kind: "agent-default" })).toEqual({ kind: "agent-default" });
    // No plan and a plan missing its path never become an isolation claim.
    expect(launchWorkspaceOf(undefined)).toEqual({ kind: "agent-default" });
    expect(launchWorkspaceOf({ kind: "ticket-worktree" })).toEqual({ kind: "agent-default" });
  });
});
