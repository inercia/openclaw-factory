import { describe, expect, it } from "vitest";

import type { PassCard } from "../../shared/scheduler-pass.ts";
import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { FactoryDeliverySummary } from "../../shared/contracts.ts";
import type { DeliveryPolicy, DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import type { DeliveryAgentAccess } from "../delivery/delivery-agents.ts";
import {
  planRecoveryNudges,
  recordAcceptedRecoverySend,
  type RecoveryEpisodeRecord,
} from "./scheduler-recovery.ts";
import { DEFAULT_NUDGE_POLICY, type NudgePolicyConfig } from "../../shared/nudge-policy.ts";
import { deliveryEpisodeOf, type DeliveryPhaseReceipt } from "./scheduler-delivery.ts";
import { withDeliveryStatus } from "./scheduler-delivery-projection.ts";
import type { SchedulerLaunchReceipt } from "./scheduler-launch-receipt.ts";
import { unavailableBoardContext } from "../../shared/prompt-context.ts";

const now = Date.parse("2026-11-24T12:00:00Z");
const old = Date.parse("2026-11-24T09:00:00Z");
const policy: DeliveryPolicy = {
  schemaVersion: 1,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: true, reviewer: "agent", independent: true },
  cleanup: { afterIntegration: "manual" },
  integration: { execution: "linked_session_prompt", trigger: "automatic" },
};
const policyState: DeliveryPolicyState = {
  status: "initialized",
  policy,
  revision: "policy:1",
  defaultsApplied: [],
  unknownKeys: [],
};

function delivery(overrides: Partial<FactoryDeliverySummary> = {}): FactoryDeliverySummary {
  return {
    status: "valid",
    revision: "evidence:1",
    repositoryId: "repo:1",
    targetBranch: "main",
    implementationSha: "abcdef1",
    headSha: "abcdef1",
    worktreePath: "/worktrees/ob-1",
    check: { sha: "abcdef1", result: "OK", text: "verified" },
    checks: [{ name: "test", status: "passed" }],
    primarySession: { sessionKey: "primary:1", agentId: "programador" },
    review: { status: "pending", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    ...overrides,
  };
}

function agentFailure(text = "Fix the parser", overrides: Partial<FactoryDeliverySummary> = {}): FactoryDeliverySummary {
  const review = {
    sha: "abcdef1",
    result: "FAILED" as const,
    text,
    author: "openclaw-reviewer:programador:reviewer:1",
    commentId: "comment-agent-1",
    createdAt: new Date(old).toISOString(),
  };
  return delivery({
    recordReview: review,
    agentReview: review,
    effectiveReview: review,
    reviewRound: 2,
    reviewMaxRounds: 5,
    ...overrides,
  });
}

function card(status = "in_progress", overrides: Partial<PassCard> = {}): PassCard {
  return { id: "ob-1", title: "Recover", status, agentId: "programador", createdAt: old, delivery: delivery(), ...overrides };
}

function session(role: "primary" | "reviewer" | "integrator", overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key: `${role}:1`,
    link: { schemaVersion: 1, workspaceId: "alpha", ticketId: "ob-1", launchSource: "scheduler", role, startedAt: new Date(old).toISOString() },
    hasActiveRun: false,
    lastActivityAt: old,
    ...overrides,
  };
}

function links(...rows: LinkedSession[]): SessionLinkIndex {
  return new Map(rows.map((row) => [linkKey("alpha", "ob-1", row.link.role ?? "primary"), row]));
}

function plan(input: {
  readonly card?: PassCard;
  readonly sessions?: SessionLinkIndex;
  readonly receipts?: readonly DeliveryPhaseReceipt[];
  readonly records?: ReadonlyMap<string, RecoveryEpisodeRecord>;
  readonly config?: NudgePolicyConfig;
  readonly promptTemplate?: string;
  readonly authority?: { readonly canSend: boolean; readonly reason?: string };
  readonly state?: DeliveryPolicyState;
  readonly knownAgentIds?: readonly string[];
  readonly agentAccess?: (agentId: string) => DeliveryAgentAccess | undefined;
  readonly reserved?: readonly string[];
  readonly parked?: readonly string[];
  readonly autoBlockOnExhaustion?: boolean;
  readonly schedulerToken?: string;
  readonly launchReceipts?: readonly SchedulerLaunchReceipt[];
  readonly promptContexts?: Parameters<typeof planRecoveryNudges>[0]["promptContexts"];
}) {
  return planRecoveryNudges({
    workspaceId: "alpha",
    cards: [input.card ?? card()],
    links: input.sessions ?? links(session("primary"), session("reviewer"), session("integrator")),
    policyState: input.state ?? policyState,
    deliveryReceipts: input.receipts ?? [],
    records: input.records ?? new Map(),
    now,
    knownAgentIds: input.knownAgentIds ?? ["programador"],
    ...(input.schedulerToken ? { schedulerToken: input.schedulerToken } : {}),
    ...(input.launchReceipts ? { launchReceipts: input.launchReceipts } : {}),
    ...(input.config ? { config: input.config } : {}),
    ...(input.autoBlockOnExhaustion !== undefined
      ? { autoBlockOnExhaustion: input.autoBlockOnExhaustion }
      : {}),
    ...(input.promptTemplate ? { promptTemplate: input.promptTemplate } : {}),
    ...(input.authority ? { authority: input.authority } : {}),
    agentAccess: input.agentAccess ?? (() => ({ filesystem: "write", exec: true })),
    ...(input.reserved ? { reservedTicketIds: new Set(input.reserved) } : {}),
    ...(input.parked ? { parkedTicketIds: new Set(input.parked) } : {}),
    ...(input.promptContexts ? { promptContexts: input.promptContexts } : {}),
  });
}

/** A staged policy that selects a dedicated integrator. */
function integratorState(handoff: "staged" | "inline" = "staged"): DeliveryPolicyState {
  return {
    status: "initialized",
    revision: "policy:integrator",
    defaultsApplied: [],
    unknownKeys: [],
    policy: {
      ...policy,
      integration: {
        execution: "linked_session_prompt",
        trigger: "automatic",
        handoff,
        agent: "integrator",
      },
    },
  };
}

function acceptedReceipt(phase: "review" | "integration", row = session(phase === "review" ? "reviewer" : "integrator"), evidence = delivery()): DeliveryPhaseReceipt {
  const value = card(phase === "review" ? "in_review" : "ready_to_integrate", { delivery: evidence });
  const episode = deliveryEpisodeOf(value, policyState.revision, phase);
  return { id: `initial:${phase}`, workspaceId: "alpha", ticketId: "ob-1", phase, episode, sessionKey: row.key, role: phase === "review" ? "reviewer" : "integrator", sentAt: new Date(old).toISOString() };
}

describe("phase-aware recovery planning", () => {
  it("recovers a missing no-checkout primary with task completion guidance", () => {
    const ticket = card("in_progress", {
      id: "ob-none",
      delivery: undefined,
      repository: undefined,
      integrationOverride: "none",
    });
    const result = plan({ card: ticket, sessions: new Map() })[0];
    expect(result).toMatchObject({ action: "create", phase: "completion", role: "primary" });
    if (result?.action === "create") {
      const prompt = result.message("agent:programador:factory:ob-none");
      expect(prompt).toContain("no-checkout task completion recovery");
      expect(prompt).toContain("PROGRESS: CHECK: task: OK:");
      expect(prompt).not.toContain("exact source SHA");
    }
  });

  it("nudges no-checkout recovery for task evidence without a SHA", () => {
    const ticket = card("in_progress", {
      id: "ob-none",
      delivery: undefined,
      repository: undefined,
      integrationOverride: "none",
    });
    const primary = session("primary", {
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "ob-none",
        launchSource: "scheduler",
        role: "primary",
        schedulerMode: "no-checkout",
        startedAt: new Date(old).toISOString(),
      },
    });
    const result = plan({
      card: ticket,
      sessions: new Map([[linkKey("alpha", "ob-none", "primary"), primary]]),
    })[0];
    expect(result).toMatchObject({ action: "nudge", phase: "completion", role: "primary" });
    if (result?.action === "nudge") {
      expect(result.message).toContain("PROGRESS: COMPLETION:");
      expect(result.message).not.toContain("PROGRESS: CHECK: <sha>");
    }
  });

  it("leaves open retained primaries to scheduler admission instead of recovery nudges", () => {
    const token = "scheduler:current";
    const primary = session("primary", {
      key: "agent:programador:factory:open",
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "ob-1",
        launchSource: "scheduler",
        role: "primary",
        schedulerToken: token,
        schedulerRunId: "run:open",
        startedAt: new Date(old).toISOString(),
      },
      status: "completed",
    });
    const receipt: SchedulerLaunchReceipt = {
      id: "alpha:ob-1:agent:programador:factory:open",
      sequence: 1,
      workspaceId: "alpha",
      ticketId: "ob-1",
      title: "Recover",
      sessionKey: primary.key,
      schedulerToken: token,
      acceptedAt: new Date(old).toISOString(),
    };
    const open = card("open", { revision: "ticket:1", schedulerToken: token });
    expect(plan({ card: open, sessions: links(primary), schedulerToken: token, launchReceipts: [receipt] }))
      .toMatchObject([{
        action: "pending",
        phase: "implementation",
        reason: "open work is routed through scheduler selection and retained-session admission",
      }]);

    expect(plan({ card: open, sessions: links(primary), schedulerToken: token })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("scheduler selection") });
    expect(plan({ card: open, sessions: new Map(), schedulerToken: token, launchReceipts: [receipt] })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("scheduler selection") });
    expect(plan({
      card: open,
      sessions: links({ ...primary, link: { ...primary.link, schedulerToken: "scheduler:old" } }),
      schedulerToken: token,
      launchReceipts: [receipt],
    })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("scheduler selection") });
  });

  it("fails closed for unsafe or recent open-dispatch sessions", () => {
    const token = "scheduler:current";
    const primary = session("primary", {
      key: "agent:programador:factory:open",
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "ob-1",
        launchSource: "scheduler",
        schedulerToken: token,
        startedAt: new Date(old).toISOString(),
      },
    });
    const receipt: SchedulerLaunchReceipt = {
      id: "alpha:ob-1:agent:programador:factory:open",
      sequence: 1,
      workspaceId: "alpha",
      ticketId: "ob-1",
      title: "Recover",
      sessionKey: primary.key,
      schedulerToken: token,
      acceptedAt: new Date(old).toISOString(),
    };
    const open = card("open", { revision: "ticket:1" });
    const unsafe = [
      { ...primary, hasActiveRun: true },
      { ...primary, hasActiveRun: undefined },
      { ...primary, archived: true },
      { ...primary, lastActivityAt: now - 60_000 },
      { ...primary, key: "agent:other:factory:open" },
    ];
    for (const row of unsafe) {
      expect(plan({ card: open, sessions: links(row), schedulerToken: token, launchReceipts: [{ ...receipt, sessionKey: row.key }] })[0])
        .toMatchObject({ action: "pending" });
    }
  });

  it("covers every pipeline state across active, quiet, unknown, archived and missing sessions", () => {
    const states = ["open", "in_progress", "in_review", "ready_to_integrate", "blocked", "deferred", "closed"];
    const conditions = ["active", "quiet", "unknown", "archived", "missing"] as const;
    for (const status of states) {
      for (const condition of conditions) {
        const evidence = status === "in_review"
          ? delivery()
          : status === "ready_to_integrate"
            ? delivery({ review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" } })
            : delivery();
        const role = status === "in_review"
          ? "reviewer"
          : status === "ready_to_integrate" ? "integrator" : "primary";
        const target = session(role,
          condition === "active" ? { hasActiveRun: true }
            : condition === "unknown" ? { hasActiveRun: undefined }
              : condition === "archived" ? { archived: true }
                : {});
        const result = planRecoveryNudges({
          workspaceId: "alpha",
          cards: [card(status, {
            delivery: evidence,
            ...(status === "blocked" ? {
              blockedRecovery: { episode: "blocked-answer@q1@answer", actionableAt: new Date(old).toISOString() },
            } : {}),
          })],
          links: condition === "missing"
            ? status === "in_progress" || status === "blocked"
              ? links(session("reviewer"))
              : links(session("primary"))
            : status === "in_review"
              ? links(session("primary"), target)
              : status === "ready_to_integrate"
                ? links(session("primary"), session("reviewer"), target)
                : links(target, session("reviewer")),
          policyState,
          deliveryReceipts: [],
          records: new Map(),
          now,
          knownAgentIds: ["programador"],
          agentAccess: () => ({ filesystem: "write", exec: true }),
        })[0];
        expect(result, `${status}/${condition}`).toBeDefined();
        if (condition === "quiet" && ["in_progress", "in_review", "ready_to_integrate", "blocked"].includes(status)) {
          expect(result, `${status}/${condition}`).toMatchObject({ action: "nudge" });
        } else if (condition === "active" && ["in_progress", "in_review", "ready_to_integrate", "blocked"].includes(status)) {
          expect(result, `${status}/${condition}`).toMatchObject({ action: "pending" });
        } else if (condition === "missing" && status === "in_progress") {
          // A missing primary on in-progress work is created, not escalated.
          expect(result, `${status}/${condition}`).toMatchObject({ action: "create", role: "primary" });
        } else if (["unknown", "archived", "missing"].includes(condition) && ["in_progress", "in_review", "ready_to_integrate", "blocked"].includes(status)) {
          expect(result, `${status}/${condition}`).toMatchObject({ action: "escalate" });
        } else {
          expect(result, `${status}/${condition}`).toMatchObject({ action: "pending" });
        }
      }
    }
  });

  it("applies budget and cooldown as per-episode decisions", () => {
    const first = plan({})[0]!;
    if (first.action !== "nudge") throw new Error("expected nudge");
    const baseRecord: RecoveryEpisodeRecord = {
      id: first.recordId, workspaceId: "alpha", ticketId: "ob-1", phase: first.phase,
      episode: first.episode, role: first.role, sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(), accepted: [], conflicts: 0,
    };
    const withinCooldown = {
      ...baseRecord,
      accepted: [{ id: "one", sentAt: new Date(now - 5 * 60_000).toISOString() }],
      lastAcceptedAt: new Date(now - 5 * 60_000).toISOString(),
    };
    expect(plan({ records: new Map([[baseRecord.id, withinCooldown]]) })[0]).toMatchObject({ action: "pending", reason: "inside the cooldown" });
    const eligible = {
      ...withinCooldown,
      lastAcceptedAt: new Date(now - 31 * 60_000).toISOString(),
    };
    expect(plan({ records: new Map([[baseRecord.id, eligible]]) })[0]).toMatchObject({ action: "nudge" });
    const exhausted = {
      ...eligible,
      accepted: [
        { id: "one", sentAt: new Date(now - 100 * 60_000).toISOString() },
        { id: "two", sentAt: new Date(now - 31 * 60_000).toISOString() },
      ],
    };
    expect(plan({ records: new Map([[baseRecord.id, exhausted]]) })[0]).toMatchObject({ action: "escalate" });
  });

  it("routes idle implementation and requested changes to the retained primary", () => {
    expect(plan({})).toMatchObject([{ action: "nudge", phase: "implementation", role: "primary", sessionKey: "primary:1" }]);
    const requested = plan({ card: card("in_progress", { delivery: agentFailure() }) })[0];
    expect(requested).toMatchObject({ action: "nudge", phase: "requested_changes", role: "primary" });
    if (requested.action !== "nudge") throw new Error("expected requested-changes nudge");
    expect(requested.message).toContain("source `agent`");
    expect(requested.message).toContain("comment-agent-1");
    expect(requested.message).toContain("Fix the parser");
    expect(requested.message).toContain("Round 2 of 5");
  });

  it("does not prompt correction for an agent failure overridden by a current human OK", () => {
    const agent = {
      sha: "abcdef1",
      result: "FAILED" as const,
      text: "Fix the parser",
      commentId: "comment-agent-1",
    };
    const human = {
      sha: "abcdef1",
      result: "OK" as const,
      text: "Approved override",
      commentId: "comment-human-1",
      override: true,
    };
    expect(plan({ card: card("in_progress", { delivery: delivery({
      recordReview: agent,
      agentReview: agent,
      humanReview: human,
      effectiveReview: human,
      reviewRound: 1,
      reviewMaxRounds: 5,
    }) }) })[0]).toMatchObject({ action: "nudge", phase: "implementation" });
  });

  it("sends an effective human rejection and preserves an explicit desist request", () => {
    const human = {
      sha: "abcdef1",
      result: "FAILED" as const,
      text: "Please desist and do not continue this work.",
      author: "openclaw-operator:profile-1",
      commentId: "comment-human-1",
      createdAt: new Date(old).toISOString(),
    };
    const result = plan({ card: card("in_progress", { delivery: delivery({
      recordReview: human,
      agentReview: {
        sha: "abcdef1",
        result: "OK",
        text: "Agent approved",
        commentId: "comment-agent-ok",
      },
      humanReview: human,
      effectiveReview: human,
      reviewRound: 1,
      reviewMaxRounds: 5,
    }) }) })[0];
    expect(result).toMatchObject({ action: "nudge", phase: "requested_changes" });
    if (result.action !== "nudge") throw new Error("expected requested-changes nudge");
    expect(result.message).toContain("source `human`");
    expect(result.message).toContain("Honor the explicit human request to stop");
    expect(result.message).not.toContain("PROGRESS: CHECK:");
  });

  it("does not manufacture correction text for an incomplete legacy rejection", () => {
    const result = plan({ card: card("in_progress", { delivery: delivery({
      review: {
        status: "changes_requested",
        reviewerKind: "agent",
        independent: true,
        reviewedSha: "abcdef1",
      },
    }) }) })[0];
    expect(result).toMatchObject({ action: "pending", phase: "requested_changes", reason: expect.stringContaining("missing") });
  });

  it("nudges quiet retained primaries to record missing or stale HEAD evidence", () => {
    for (const status of ["in_progress", "in_review", "ready_to_integrate"]) {
      expect(plan({ card: card(status, { delivery: delivery({ check: undefined }) }) })[0]).toMatchObject({
        action: "nudge",
        phase: "evidence",
        role: "primary",
        episode: "evidence@abcdef1",
      });
    }
    expect(plan({ card: card("ready_to_integrate", { delivery: delivery({
      headSha: "abcdef2",
      implementationSha: "abcdef2",
      check: { sha: "abcdef1", result: "OK", text: "old HEAD" },
    }) }) })[0]).toMatchObject({ action: "nudge", phase: "evidence", episode: "evidence@abcdef2" });
  });

  it("never sends evidence prompts to active, unknown or archived primaries", () => {
    const evidenceCard = card("ready_to_integrate", { delivery: delivery({ check: undefined }) });
    expect(plan({ card: evidenceCard, sessions: links(session("primary", { hasActiveRun: true })) })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("active") });
    expect(plan({ card: evidenceCard, sessions: links(session("primary", { hasActiveRun: undefined })) })[0]).toMatchObject({ action: "escalate", reason: expect.stringContaining("unknown") });
    expect(plan({ card: evidenceCard, sessions: links(session("primary", { archived: true })) })[0]).toMatchObject({ action: "escalate", reason: expect.stringContaining("archived") });
  });

  it("restores an archived linked session instead of escalating it", () => {
    const archived = session("primary", { archived: true, sessionId: "sid-archived" });
    expect(plan({ sessions: links(archived) })[0]).toMatchObject({
      action: "nudge",
      phase: "implementation",
      role: "primary",
      sessionKey: "primary:1",
    });
    expect(plan({
      card: card("ready_to_integrate", { delivery: delivery({ check: undefined }) }),
      sessions: links(archived),
    })[0]).toMatchObject({ action: "nudge", phase: "evidence", sessionKey: "primary:1" });
  });

  it("escalates an archived link that has no observed session id", () => {
    expect(plan({ sessions: links(session("primary", { archived: true })) })[0]).toMatchObject({
      action: "escalate",
      status: "preserve",
      reason: expect.stringMatching(/archived.*no observed session id/),
    });
  });

  it("does not retry an episode that already escalated", () => {
    const first = plan({})[0]!;
    if (first.action !== "nudge") throw new Error("expected nudge");
    const escalated: RecoveryEpisodeRecord = {
      id: first.recordId, workspaceId: "alpha", ticketId: "ob-1", phase: first.phase,
      episode: first.episode, role: first.role, sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(), accepted: [], conflicts: 1,
      escalatedAt: new Date(now - 60 * 60_000).toISOString(),
    };
    expect(plan({ records: new Map([[escalated.id, escalated]]) })[0]).toMatchObject({
      action: "pending",
      reason: "a prior recovery attempt escalated; operator action is required",
    });
  });

  it("does not classify a current CHECK record as missing evidence", () => {
    for (const result of ["OK", "FAILED"] as const) {
      const resultPlan = plan({ card: card("ready_to_integrate", { delivery: delivery({
        check: { sha: "abcdef1", result, text: "recorded" },
      }) }) })[0];
      expect(resultPlan).not.toMatchObject({ phase: "evidence" });
    }
  });

  it("routes an accepted agent review recovery to its exact reviewer session", () => {
    const reviewer = session("reviewer");
    const receipt = acceptedReceipt("review", reviewer);
    expect(plan({ card: card("in_review"), sessions: links(session("primary"), reviewer), receipts: [receipt] })).toMatchObject([
      { action: "nudge", phase: "review", role: "reviewer", sessionKey: "reviewer:1" },
    ]);
  });

  it("can initiate one bounded review or explicit integration recovery without a legacy receipt", () => {
    expect(plan({ card: card("in_review"), sessions: links(session("primary"), session("reviewer")) })[0]).toMatchObject({ action: "nudge", phase: "review" });
    expect(plan({ card: card("ready_to_integrate", { delivery: delivery({ review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" } }) }) })[0]).toMatchObject({ action: "nudge", phase: "integration" });
  });

  it("routes accepted integration only to the dedicated role session", () => {
    const evidence = delivery({ review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" } });
    const integrator = session("integrator");
    expect(plan({ card: card("ready_to_integrate", { delivery: evidence }), receipts: [acceptedReceipt("integration", integrator, evidence)], sessions: links(session("primary"), integrator) })).toMatchObject([
      { action: "nudge", phase: "integration", role: "integrator", sessionKey: "integrator:1" },
    ]);
  });

  it("classifies post-merge recovery as close-only reconciliation", () => {
    const evidence = delivery({
      review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
      blockerCodes: ["nothing_to_integrate"],
      targetSha: "b".repeat(40),
    });
    const integrator = session("integrator");
    const result = plan({
      card: card("ready_to_integrate", { delivery: evidence }),
      receipts: [acceptedReceipt("integration", integrator)],
      sessions: links(session("primary"), integrator),
    })[0];
    expect(result).toMatchObject({
      action: "nudge",
      phase: "integration",
      reconcileOnly: true,
    });
    if (result?.action === "nudge") {
      expect(result.message).toContain("close-only reconciliation");
      expect(result.message).toContain("Do not merge");
    }
  });

  it("routes integration recovery to a dedicated integrator for staged and inline handoffs", () => {
    const evidence = delivery({
      worktreePath: "/worktrees/ob-1",
      review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    });
    const quiet = links(session("primary"), session("integrator"));
    expect(plan({
      card: card("ready_to_integrate", { delivery: evidence }),
      sessions: quiet,
      state: integratorState(),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
    })[0]).toMatchObject({
      action: "nudge",
      phase: "integration",
      role: "integrator",
      sessionKey: "integrator:1",
      agentId: "integrator",
    });
    expect(plan({
      card: card("ready_to_integrate", { delivery: evidence }),
      sessions: quiet,
      state: integratorState("inline"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
    })[0]).toMatchObject({
      action: "nudge",
      phase: "integration",
      role: "integrator",
    });
  });

  it("recognizes an approved inline in_review episode as dedicated integration, not human review", () => {
    const evidence = delivery({
      review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    });
    const inlinePolicy: DeliveryPolicyState = {
      ...policyState,
      status: "initialized",
      policy: {
        ...policy,
        integration: { ...policy.integration, handoff: "inline" },
      } as DeliveryPolicy,
    };
    const row = card("in_review", { delivery: evidence });
    const primary = session("primary");
    const integrator = session("integrator");
    const inlineReceipt: DeliveryPhaseReceipt = {
      id: "initial:inline",
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "integration",
      episode: "in_review@policy:1@abcdef1",
      sessionKey: integrator.key,
      role: "integrator",
      sentAt: new Date(old).toISOString(),
    };
    const result = planRecoveryNudges({
      workspaceId: "alpha", cards: [row], links: links(primary, integrator), policyState: inlinePolicy,
      deliveryReceipts: [inlineReceipt], records: new Map(), now, knownAgentIds: ["programador"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
    });
    expect(result).toMatchObject([{ action: "nudge", phase: "integration", role: "integrator" }]);
  });

  it("recovers verified inline in_progress work through the integrator", () => {
    const state: DeliveryPolicyState = {
      ...policyState,
      policy: {
        ...policy,
        review: { required: false, reviewer: "either", independent: false },
        integration: { ...policy.integration, handoff: "inline" },
      },
    };
    expect(plan({
      card: card("in_progress"),
      state,
      sessions: links(session("primary"), session("integrator")),
    })[0]).toMatchObject({ action: "nudge", phase: "integration", role: "integrator" });
  });

  it("never sends to active, unknown or archived sessions", () => {
    expect(plan({ sessions: links(session("primary", { hasActiveRun: true })) })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("active") });
    expect(plan({ sessions: links(session("primary", {
      hasActiveRun: false,
      status: "completed",
      lastRun: { runId: "run:yielded", status: "ok", yielded: true },
    })) })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("active") });
    expect(plan({ sessions: links(session("primary", { hasActiveRun: undefined })) })[0]).toMatchObject({ action: "escalate", reason: expect.stringContaining("unknown") });
    expect(plan({ sessions: links(session("primary", { archived: true })) })[0]).toMatchObject({ action: "escalate", reason: expect.stringContaining("archived") });
  });

  it("bounds budgets by episode and escalates only after a full final cooldown", () => {
    const first = plan({})[0]!;
    if (first.action !== "nudge") throw new Error("expected nudge");
    const record: RecoveryEpisodeRecord = {
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: first.phase,
      episode: first.episode,
      role: first.role,
      sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(),
      lastAcceptedAt: new Date(now - 5 * 60_000).toISOString(),
      accepted: [{ id: "one", sentAt: new Date(now - 60 * 60_000).toISOString() }, { id: "two", sentAt: new Date(now - 5 * 60_000).toISOString() }],
      conflicts: 0,
    };
    expect(plan({ records: new Map([[record.id, record]]) })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("budget spent"),
      recovery: { state: "waiting", attempts: 2, limit: 2 },
    });
    const mature = { ...record, lastAcceptedAt: new Date(now - 31 * 60_000).toISOString() };
    expect(plan({ records: new Map([[mature.id, mature]]) })[0]).toMatchObject({
      action: "escalate",
      status: "blocked",
      expectedStatus: "in_progress",
      recovery: { state: "exhausted", attempts: 2, limit: 2 },
    });
    expect(plan({ records: new Map([[mature.id, mature]]), autoBlockOnExhaustion: false })[0])
      .toMatchObject({ action: "escalate", status: "preserve" });
  });

  it("caps evidence nudges by SHA and blocks only after the final cooldown", () => {
    const evidenceCard = card("ready_to_integrate", { delivery: delivery({ check: undefined }) });
    const first = plan({ card: evidenceCard })[0]!;
    if (first.action !== "nudge") throw new Error("expected evidence nudge");
    const coolingDown: RecoveryEpisodeRecord = {
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "evidence",
      episode: first.episode,
      role: "primary",
      sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(),
      accepted: [{ id: "one", sentAt: new Date(now - 5 * 60_000).toISOString() }],
      lastAcceptedAt: new Date(now - 5 * 60_000).toISOString(),
      conflicts: 0,
    };
    expect(plan({ card: evidenceCard, records: new Map([[coolingDown.id, coolingDown]]) })[0]).toMatchObject({
      action: "pending",
      reason: "inside the cooldown",
    });
    const record: RecoveryEpisodeRecord = {
      ...coolingDown,
      accepted: [
        { id: "one", sentAt: new Date(now - 90 * 60_000).toISOString() },
        { id: "two", sentAt: new Date(now - 5 * 60_000).toISOString() },
      ],
      lastAcceptedAt: new Date(now - 5 * 60_000).toISOString(),
    };
    expect(plan({ card: evidenceCard, records: new Map([[record.id, record]]) })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("budget spent"),
      recovery: { state: "waiting", attempts: 2, limit: 2 },
    });
    const mature = { ...record, lastAcceptedAt: new Date(now - 31 * 60_000).toISOString() };
    expect(plan({ card: evidenceCard, records: new Map([[mature.id, mature]]) })[0]).toMatchObject({
      action: "escalate",
      status: "preserve",
      expectedStatus: "ready_to_integrate",
    });
    const inProgressEvidence = card("in_progress", { delivery: delivery({ check: undefined }) });
    const implementationEpisode = plan({ card: inProgressEvidence })[0]!;
    if (implementationEpisode.action !== "nudge") throw new Error("expected nudge");
    const inProgressRecord = {
      ...record,
      id: implementationEpisode.recordId,
      phase: implementationEpisode.phase,
      episode: implementationEpisode.episode,
      sessionKey: implementationEpisode.sessionKey,
      lastAcceptedAt: new Date(now - 31 * 60_000).toISOString(),
    };
    expect(plan({
      card: inProgressEvidence,
      records: new Map([[inProgressRecord.id, inProgressRecord]]),
    })[0]).toMatchObject({ action: "escalate", status: "blocked", expectedStatus: "in_progress" });
  });

  it("preserves review and integration state when an episode exhausts", () => {
    for (const target of [card("in_review"), card("ready_to_integrate")]) {
      const first = plan({ card: target })[0]!;
      if (first.action !== "nudge") throw new Error("expected nudge");
      const record: RecoveryEpisodeRecord = {
        id: first.recordId,
        workspaceId: "alpha",
        ticketId: target.id,
        phase: first.phase,
        episode: first.episode,
        role: first.role,
        sessionKey: first.sessionKey,
        actionableAt: new Date(old).toISOString(),
        accepted: [
          { id: "one", sentAt: new Date(now - 90 * 60_000).toISOString() },
          { id: "two", sentAt: new Date(now - 31 * 60_000).toISOString() },
        ],
        lastAcceptedAt: new Date(now - 31 * 60_000).toISOString(),
        conflicts: 0,
      };
      expect(plan({ card: target, records: new Map([[record.id, record]]) })[0])
        .toMatchObject({ action: "escalate", status: "preserve" });
    }
  });

  it("deduplicates accepted receipts and never transfers one episode's budget to a revision", () => {
    const first = plan({})[0]!;
    if (first.action !== "nudge") throw new Error("expected nudge");
    const record: RecoveryEpisodeRecord = {
      id: first.recordId, workspaceId: "alpha", ticketId: "ob-1", phase: first.phase,
      episode: first.episode, role: first.role, sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(), accepted: [], conflicts: 0,
    };
    const sent = { id: "receipt:1", sentAt: new Date(now).toISOString() };
    const charged = recordAcceptedRecoverySend(record, sent);
    expect(recordAcceptedRecoverySend(charged, sent)).toEqual(charged);
    expect(charged.accepted).toHaveLength(1);
    const revised = card("in_progress", { delivery: delivery({
      revision: "evidence:2",
      headSha: "abcdef2",
      implementationSha: "abcdef2",
      check: { sha: "abcdef2", result: "OK", text: "new commit verified" },
    }) });
    expect(plan({ card: revised, records: new Map([[charged.id, charged]]) })[0]).toMatchObject({ action: "nudge" });
  });

  it("keeps the same recovery episode across prompt-audit ticket revisions", () => {
    const initial = card("in_progress", { revision: "ticket:before-prompt" });
    const first = plan({ card: initial })[0]!;
    if (first.action !== "nudge") throw new Error("expected nudge");
    const charged = recordAcceptedRecoverySend({
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: first.phase,
      episode: first.episode,
      role: first.role,
      sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(),
      accepted: [],
      conflicts: 0,
    }, { id: "prompt:1", sentAt: new Date(now - 5 * 60_000).toISOString() });
    const afterAudit = plan({
      card: { ...initial, revision: "ticket:after-prompt-comment" },
      records: new Map([[charged.id, charged]]),
    })[0];

    expect(afterAudit).toMatchObject({ action: "pending", reason: "inside the cooldown" });
    expect(first.episode).not.toContain("ticket:");
  });

  it("rolls recovery episodes for semantic source, status, blocker and session changes", () => {
    const base = plan({})[0]!;
    if (base.action !== "nudge") throw new Error("expected nudge");
    const sameStatusNewSha = plan({
      card: card("in_progress", { delivery: delivery({
        headSha: "abcdef2",
        implementationSha: "abcdef2",
        check: { sha: "abcdef2", result: "OK", text: "verified new source" },
      }) }),
    })[0];
    const newStatus = plan({ card: card("ready_to_integrate") })[0];
    const newSession = plan({ sessions: links(session("primary", { key: "primary:2" })) })[0];
    const newBlocker = plan({ card: card("in_progress", { delivery: delivery({
      check: undefined,
      blockerCodes: ["check_missing"],
      readinessRevision: "readiness:new",
    }) }) })[0];

    for (const changed of [sameStatusNewSha, newStatus, newSession, newBlocker]) {
      expect(changed).not.toMatchObject({ episode: base.episode });
    }
  });

  it("keeps integration recovery identity stable when only target readiness changes", () => {
    const evidence = delivery({
      targetSha: "1".repeat(40),
      readinessRevision: "readiness:target-one",
      review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    });
    const ticket = card("ready_to_integrate", { delivery: evidence });
    const before = plan({ card: ticket })[0];
    const after = plan({
      card: card("ready_to_integrate", {
        delivery: { ...evidence, targetSha: "2".repeat(40), readinessRevision: "readiness:target-two" },
      }),
    })[0];
    expect(after).toMatchObject({ action: "nudge", episode: before && "episode" in before ? before.episode : undefined });
    expect(after).toMatchObject({ readinessRevision: "readiness:target-two" });

    const recentInitial: DeliveryPhaseReceipt = {
      id: "initial:integration",
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "integration",
      episode: `${ticket.status}@${policyState.revision}@abcdef1@${evidence.targetSha}`,
      role: "integrator",
      sessionKey: "integrator:1",
      sentAt: new Date(now - 60_000).toISOString(),
    };
    expect(plan({
      card: card("ready_to_integrate", {
        delivery: { ...evidence, targetSha: "2".repeat(40), readinessRevision: "readiness:target-two" },
      }),
      receipts: [recentInitial],
    })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("in progress 1m") });
  });
});

describe("actionable delivery blocker nudges", () => {
  function blockerDelivery(
    codes: readonly string[],
    overrides: Partial<FactoryDeliverySummary> = {},
  ): FactoryDeliverySummary {
    return delivery({
      check: { sha: "stale01", result: "OK", text: "older HEAD" },
      blockerCodes: codes,
      readinessRevision: "rev:1",
      ...overrides,
    });
  }

  it("retries a stale verification for the current source with the shared prompt", () => {
    const result = plan({ card: card("in_progress", { delivery: blockerDelivery(["check_stale"]) }) })[0];
    if (result?.action !== "nudge") throw new Error("expected a blocker nudge");
    expect(result).toMatchObject({
      action: "nudge",
      phase: "evidence",
      role: "primary",
      episode: "evidence@abcdef1@blocker:check_stale@action:request_verification",
    });
    expect(result.message).toContain("Current blocker: \`check_stale\`");
    expect(result.message).toContain("check out exactly abcdef1");
    expect(result.message).toContain("PROGRESS: CHECK: abcdef1");
    expect(result.message).toContain("retry 1 of 2");
    expect(result.message).toContain("not new authorization");
    expect(result.message.match(/# Factory identity contract/g)).toHaveLength(1);
    expect(result.message.match(/## If genuinely blocked/g)).toHaveLength(1);
    expect(result.message.match(/^# Fixed delivery requirements$/gm)).toHaveLength(1);
    expect(result.message.match(/PROGRESS: CHECK: abcdef1/g)).toHaveLength(1);
    expect(result.message).not.toContain("#### Factory identity contract");
  });

  it("uses the dashboard delivery-nudge template and the same blocker instruction", () => {
    const result = plan({
      card: card("in_progress", { delivery: blockerDelivery(["check_stale"]) }),
      promptTemplate: "CUSTOM {{ticketId}} blocker={{blocker}} retry={{attempt}}/{{limit}} {{nextAction}}",
    })[0];
    if (result?.action !== "nudge") throw new Error("expected a blocker nudge");
    expect(result.message).toMatch(/^CUSTOM ob-1/);
    expect(result.message.indexOf("CUSTOM ob-1")).toBeLessThan(result.message.indexOf("# Factory identity contract"));
    expect(result.message).toContain("CUSTOM ob-1 blocker=check_stale retry=1/2");
    expect(result.message).toContain("Verification request for Factory ticket ob-1");
    expect(result.message).not.toContain("Scheduled delivery check");
  });

  it("renders the same board and plugin namespaces in a scheduled delivery nudge", async () => {
    const { readFactoryPluginConfig } = await import("../plugin/config.ts");
    const { buildPromptPluginContext } = await import("../plugin/prompt-plugin-context.ts");
    const plugin = buildPromptPluginContext(readFactoryPluginConfig({
      scheduler: { capacity: 6 },
    }).config!);
    const board = {
      ...unavailableBoardContext("alpha"),
      available: true,
      availability: "available" as const,
      identity: { key: "delivery", epicId: "ob-delivery", name: "Delivery" },
      scheduler: { autoIntegrate: false },
    };
    const result = plan({
      card: card("in_progress", { delivery: blockerDelivery(["check_stale"]) }),
      promptTemplate: "{{board.identity.name}} auto={{board.scheduler.autoIntegrate}} {{#if (eq plugin.scheduler.capacity 6)}}plugin-capacity{{/if}} {{nextAction}}",
      promptContexts: new Map([["ob-1", { board, plugin }]]),
    })[0];
    if (result?.action !== "nudge") throw new Error("expected a blocker nudge");
    expect(result.message).toContain("Delivery auto=false plugin-capacity");
  });

  it("does not wake arbitrary blocked work, but nudges a known retryable blocker", () => {
    expect(plan({ card: card("blocked", { delivery: delivery() }) })[0]).toMatchObject({
      action: "pending",
      reason: "blocked ticket has no retryable delivery blocker",
    });
    expect(plan({ card: card("blocked", { delivery: delivery({ blockerCodes: [] }) }) })[0]).toMatchObject({
      action: "pending",
    });
    expect(plan({ card: card("blocked", { delivery: blockerDelivery(["check_stale"]) }) })[0]).toMatchObject({
      action: "nudge",
      phase: "blocked_delivery",
      role: "primary",
      episode: "blocked-delivery@check_stale@action:request_verification",
    });
  });

  it("preserves readiness guards for a blocked read without a source SHA", () => {
    const projected = withDeliveryStatus(card("blocked", { delivery: undefined }), {
      blockers: ["source_unverified"],
      readinessRevision: "readiness:source-unverified",
    });
    expect(plan({ card: projected })[0]).toMatchObject({
      action: "nudge",
      phase: "blocked_delivery",
      episode: "blocked-delivery@source_unverified@action:open_session",
      readinessRevision: "readiness:source-unverified",
    });
  });

  it("keeps operator-required and external blockers out of the agent nudge loop", () => {
    for (const code of ["pull_request_not_merged", "invalid_delivery_requirements", "review_not_independent"]) {
      expect(plan({ card: card("blocked", { delivery: delivery({ blockerCodes: [code] }) }) })[0]).toMatchObject({
        action: "pending",
        reason: "blocked ticket has no retryable delivery blocker",
      });
    }
  });

  it("skips when the blocker is resolved or the ticket is no longer actionable", () => {
    expect(plan({ card: card("closed", { delivery: blockerDelivery(["check_stale"]) }) })[0]).toMatchObject({ action: "pending" });
    expect(plan({ card: card("deferred", { delivery: blockerDelivery(["check_stale"]) }) })[0]).toMatchObject({ action: "pending" });
    expect(plan({ card: card("in_progress", { delivery: delivery({ blockerCodes: [], readinessRevision: "rev:2" }) }) })[0])
      .toMatchObject({ action: "nudge", phase: "implementation" });
  });

  it("skips an active run, a fresh manual send, a disabled policy, and missing send authority", () => {
    const blockerCard = card("in_progress", { delivery: blockerDelivery(["check_stale"]) });
    expect(plan({ card: blockerCard, sessions: links(session("primary", { hasActiveRun: true })) })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("active") });
    expect(plan({
      card: blockerCard,
      sessions: links(session("primary", { lastActivityAt: now - 60_000 })),
      records: new Map(),
    })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("idle 1m") });
    expect(plan({ card: blockerCard, config: { ...DEFAULT_NUDGE_POLICY, enabled: false } })[0])
      .toMatchObject({ action: "pending", reason: "recovery nudges are disabled" });
    expect(plan({
      card: blockerCard,
      authority: { canSend: false, reason: "scheduler capacity is exhausted" },
    })[0]).toMatchObject({ action: "pending", reason: "scheduler capacity is exhausted" });
  });

  it("honors the nudge timing resolved for the board", () => {
    const blockerCard = card("in_progress", { delivery: blockerDelivery(["check_stale"]) });
    expect(plan({
      card: blockerCard,
      config: { ...DEFAULT_NUDGE_POLICY, idleMinutes: 1000 },
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("idle 180m < 1000m"),
    });
    expect(plan({
      card: blockerCard,
      config: { ...DEFAULT_NUDGE_POLICY, idleMinutes: 5, inProgressMinutes: 1000 },
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("in progress 180m < 1000m"),
    });
    expect(plan({
      card: blockerCard,
      config: { ...DEFAULT_NUDGE_POLICY, idleMinutes: 5, inProgressMinutes: 10 },
    })[0]).toMatchObject({ action: "nudge" });
  });

  it("keeps durable dedupe across a restart and waits for an uncertain outcome", () => {
    const blockerCard = card("in_progress", { delivery: blockerDelivery(["check_stale"]) });
    const first = plan({ card: blockerCard })[0]!;
    if (first.action !== "nudge") throw new Error("expected a blocker nudge");
    const accepted: RecoveryEpisodeRecord = {
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: first.phase,
      episode: first.episode,
      role: first.role,
      sessionKey: first.sessionKey,
      actionableAt: new Date(old).toISOString(),
      accepted: [{ id: "one", sentAt: new Date(now - 5 * 60_000).toISOString() }],
      lastAcceptedAt: new Date(now - 5 * 60_000).toISOString(),
      conflicts: 0,
    };
    // A restarted scheduler reloads the same record map and must not resend.
    expect(plan({ card: blockerCard, records: new Map([[accepted.id, accepted]]) })[0])
      .toMatchObject({ action: "pending", reason: "inside the cooldown" });
    const uncertain = { ...accepted, uncertainAt: new Date(now - 60_000).toISOString() };
    expect(plan({ card: blockerCard, records: new Map([[uncertain.id, uncertain]]) })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("uncertain") });
  });

  it("creates a missing primary once and lets the next tick reuse the created link", () => {
    const first = plan({ sessions: new Map() })[0]!;
    expect(first).toMatchObject({
      action: "create",
      phase: "implementation",
      role: "primary",
      agentId: "programador",
    });
    if (first.action !== "create") throw new Error("expected a create plan");
    expect(first.recordId.endsWith("#missing")).toBe(true);
    expect(first.message("agent:programador:factory:ob-1")).toContain("Recovery for ticket ob-1");
    // Creation links the session; the next tick must find it and nudge, never
    // plan a second creation.
    expect(plan({})[0]).toMatchObject({ action: "nudge", phase: "implementation" });
    const escalated: RecoveryEpisodeRecord = {
      id: first.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: first.phase,
      episode: first.episode,
      role: first.role,
      sessionKey: "",
      actionableAt: new Date(old).toISOString(),
      accepted: [],
      conflicts: 0,
      escalatedAt: new Date(old).toISOString(),
    };
    expect(plan({ sessions: new Map(), records: new Map([[escalated.id, escalated]]) })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("operator escalation") });
  });

  it("creates missing primaries for evidence and requested-changes recovery", () => {
    const noEvidence = card("in_progress", { delivery: delivery({ check: undefined, checks: [] }) });
    expect(plan({ card: noEvidence, sessions: new Map() })[0]).toMatchObject({
      action: "create",
      phase: "evidence",
    });
    const changesRequested = card("in_progress", { delivery: agentFailure() });
    expect(plan({ card: changesRequested, sessions: new Map() })[0]).toMatchObject({
      action: "create",
      phase: "requested_changes",
    });
  });

  it("refuses creation while a reservation, park, run or capacity state is unresolved", () => {
    const empty = new Map();
    expect(plan({ sessions: empty, reserved: ["ob-1"] })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("reservation") });
    expect(plan({ sessions: empty, parked: ["ob-1"] })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("parked") });
    expect(plan({ sessions: links(session("reviewer", { hasActiveRun: true })) })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("active run") });
    expect(plan({ sessions: links(session("reviewer", { hasActiveRun: undefined })) })[0])
      .toMatchObject({ action: "pending", reason: expect.stringContaining("run state is unknown") });
    expect(plan({ sessions: empty, authority: { canSend: false, reason: "scheduler capacity is exhausted" } })[0])
      .toMatchObject({ action: "pending", reason: "scheduler capacity is exhausted" });
    expect(plan({ sessions: empty, config: { ...DEFAULT_NUDGE_POLICY, maxPerTicket: 0 } })[0])
      .toMatchObject({ action: "escalate", status: "preserve" });
  });

  it("keeps the bounded episode across volatile readiness revisions", () => {
    const before = plan({ card: card("in_progress", { delivery: blockerDelivery(["check_stale"]) }) })[0]!;
    if (before.action !== "nudge") throw new Error("expected a blocker nudge");
    const charged: RecoveryEpisodeRecord = {
      id: before.recordId,
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: before.phase,
      episode: before.episode,
      role: before.role,
      sessionKey: before.sessionKey,
      actionableAt: new Date(old).toISOString(),
      accepted: [
        { id: "one", sentAt: new Date(now - 90 * 60_000).toISOString() },
        { id: "two", sentAt: new Date(now - 31 * 60_000).toISOString() },
      ],
      lastAcceptedAt: new Date(now - 31 * 60_000).toISOString(),
      conflicts: 0,
    };
    const same = plan({ card: card("in_progress", { delivery: blockerDelivery(["check_stale"]) }), records: new Map([[charged.id, charged]]) })[0];
    // The same revision has spent its budget: it escalates rather than nudges.
    expect(same).toMatchObject({ action: "escalate" });
    const revised = card("in_progress", {
      delivery: blockerDelivery(["check_stale"], { readinessRevision: "rev:2" }),
    });
    expect(plan({ card: revised, records: new Map([[charged.id, charged]]) })[0]).toMatchObject({
      action: "escalate",
      episode: "evidence@abcdef1@blocker:check_stale@action:request_verification",
    });
  });
});
