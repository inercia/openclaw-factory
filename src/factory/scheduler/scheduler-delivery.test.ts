import { describe, expect, it } from "vitest";

import type { FactoryDeliverySummary } from "../../shared/contracts.ts";
import type { DeliveryPolicy, DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import type { DeliveryAgentAccess } from "../delivery/delivery-agents.ts";
import {
  deliveryIntegrationPrompt,
  integrationTargetKey,
  planDeliveryPhases,
  planPullRequestCorrection,
  type DeliverySchedulerCard,
  type DeliveryPhaseReceipt,
} from "./scheduler-delivery.ts";

const policy: DeliveryPolicy = {
  schemaVersion: 1,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: true, reviewer: "agent", independent: true },
  cleanup: { afterIntegration: "manual" },
  integration: { execution: "linked_session_prompt", trigger: "automatic" },
};

function state(overrides: Partial<DeliveryPolicy> = {}): DeliveryPolicyState {
  return { status: "initialized", policy: { ...policy, ...overrides }, revision: "policy:1", defaultsApplied: [], unknownKeys: [] };
}

function delivery(overrides: Partial<FactoryDeliverySummary> = {}): FactoryDeliverySummary {
  return {
    status: "valid",
    revision: "evidence:1",
    repositoryId: "repo-1",
    targetBranch: "main",
    implementationSha: "abcdef1",
    worktreePath: "/worktrees/ob-1",
    checks: [{ name: "test", status: "passed" }],
    primarySession: { sessionKey: "primary:1", agentId: "programador" },
    roleSessions: [],
    review: { status: "pending", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    ...overrides,
  };
}

function card(status: string, summary = delivery(), id = "ob-1"): DeliverySchedulerCard {
  return { id, title: `Deliver ${id}`, status, agentId: "programador", delivery: summary };
}

/** A quiet primary link for one ticket, distinct from the shared fixture key. */
function primarySession(ticketId: string, overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key: `primary:${ticketId}`,
    link: {
      schemaVersion: 1,
      workspaceId: "alpha",
      ticketId,
      launchSource: "manual",
      role: "primary",
      startedAt: "2026-11-23T20:00:00Z",
    },
    hasActiveRun: false,
    ...overrides,
  };
}

function approvedDelivery(ticketId: string, overrides: Partial<FactoryDeliverySummary> = {}): FactoryDeliverySummary {
  return delivery({
    primarySession: { sessionKey: `primary:${ticketId}`, agentId: "programador" },
    review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    ...overrides,
  });
}

function session(role: "primary" | "reviewer" | "integrator", overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key: `${role}:1`,
    link: {
      schemaVersion: 1,
      workspaceId: "alpha",
      ticketId: "ob-1",
      launchSource: "scheduler",
      role,
      startedAt: "2026-11-23T20:00:00Z",
    },
    hasActiveRun: false,
    ...overrides,
  };
}

function links(...sessions: LinkedSession[]): SessionLinkIndex {
  return new Map(sessions.map((entry) => [linkKey(entry.link.workspaceId, entry.link.ticketId, entry.link.role), entry]));
}

function plan(input: {
  cards: readonly DeliverySchedulerCard[];
  policyState?: DeliveryPolicyState;
  sessionIndex?: SessionLinkIndex;
  receipts?: readonly DeliveryPhaseReceipt[];
  reviewCapability?: boolean;
  knownAgentIds?: readonly string[] | null;
  agentAccess?: (agentId: string) => DeliveryAgentAccess | undefined;
  autoIntegrate?: boolean;
}) {
  return planDeliveryPhases({
    workspaceId: "alpha",
    cards: input.cards,
    policyState: input.policyState ?? state(),
    links: input.sessionIndex ?? links(session("primary")),
    receipts: input.receipts ?? [],
    reviewCapability: input.reviewCapability ?? true,
    knownAgentIds: input.knownAgentIds === undefined ? ["programador"] : input.knownAgentIds,
    agentAccess: input.agentAccess ?? (() => writable),
    ...(input.autoIntegrate !== undefined ? { autoIntegrate: input.autoIntegrate } : {}),
  });
}

it("keeps no-checkout work on a non-code completion path", () => {
  for (const status of ["in_progress", "in_review", "ready_to_integrate"]) {
    expect(plan({
      cards: [{
        id: "ob-none",
        title: "Research",
        status,
        agentId: "programador",
        integrationOverride: "none",
      }],
    })[0]).toMatchObject({
      action: "pending",
      phase: "completion",
      role: "primary",
      reason: expect.stringMatching(/no-checkout|non-code/i),
    });
  }
});

it("does not reclassify integration=none tickets that retain a repository", () => {
  expect(plan({
    cards: [{ ...card("ready_to_integrate"), repository: "/repo", integrationOverride: "none" }],
  })[0]).toMatchObject({
    action: "pending",
    phase: "integration",
    reason: expect.stringMatching(/Integration is not required|completion rationale/),
  });
});

/** A staged policy with an explicitly configured integration agent. */
function integratorPolicy(agent: string, handoff: "staged" | "inline" = "staged"): DeliveryPolicyState {
  return state({
    integration: { execution: "linked_session_prompt", trigger: "automatic", handoff, agent },
  });
}

function approvedIntegration(overrides: Partial<FactoryDeliverySummary> = {}): FactoryDeliverySummary {
  return delivery({
    worktreePath: "/worktrees/ob-1",
    review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    ...overrides,
  });
}

const writable: DeliveryAgentAccess = { filesystem: "write", exec: true };

describe("delivery phase planning", () => {
  it("plans linked-session dispatch exclusively, including legacy manual execution policy", () => {
    const evidence = delivery({ headSha: "abcdef1", check: { sha: "abcdef1", result: "OK", text: "verified" }, recordReview: { sha: "abcdef1", result: "OK", text: "approved" } });
    const manual = state({ integration: { execution: "manual", trigger: "explicit" } });
    expect(plan({ cards: [card("ready_to_integrate", evidence)], policyState: manual })[0]?.action).toBe("pending");
    expect(plan({ cards: [card("ready_to_integrate", evidence)], policyState: manual, autoIntegrate: true })[0]).toMatchObject({ action: "pending", role: "primary" });
    expect(plan({ cards: [card("ready_to_integrate", { ...evidence, check: { sha: "old", result: "OK", text: "old" } })], policyState: manual, autoIntegrate: true })[0]?.action).toBe("pending");
    expect(plan({ cards: [card("ready_to_integrate", evidence)], policyState: state({ integrationMode: "pull_request", integration: { execution: "manual", trigger: "explicit" } }), autoIntegrate: true })[0]?.action).toBe("pending");
    const automatic = plan({
      cards: [card("ready_to_integrate", evidence)],
      policyState: state({ integration: { execution: "linked_session_prompt", trigger: "automatic" } }),
      autoIntegrate: true,
    })[0];
    expect(automatic).toMatchObject({ action: "dispatch", phase: "integration", role: "integrator" });
    expect(automatic).not.toHaveProperty("directIntegration");
    expect(automatic).toHaveProperty("sourceSha", "abcdef1");
    expect(automatic).toHaveProperty("policyRevision", "policy:1");
  });

  it("uses the shared staged prompt with the primary checkout, live target and actor close", () => {
    const targetSha = "b".repeat(40);
    const prompt = deliveryIntegrationPrompt(
      card("ready_to_integrate", { ...delivery(), repositoryRoot: "/repo", worktreePath: "/worktrees/ob-1" }),
      { ...policy, review: { required: false, reviewer: "either", independent: false } },
      { targetSha, sessionKey: "agent:programador:factory:integrator-one" },
    );
    expect(prompt).toContain("merge in primary checkout /repo, with main checked out");
    expect(prompt).toContain("Source is in /worktrees/ob-1");
    expect(prompt).toContain("Re-read main");
    expect(prompt).toContain("bd --actor 'openclaw-integrator:programador:agent:programador:factory:integrator-one' update ob-1");
    expect(prompt).toContain("--if-assignee <observed-assignee> --if-status <observed-status> --status closed --json");
    expect(prompt).toContain("PROGRESS: DELIVERY: INTEGRATED:");
    expect(prompt).not.toContain("--append-notes");
    expect(prompt).not.toContain(" close ob-1");
    expect(prompt).toContain("If it was already integrated");
    expect(prompt).toContain("Do not write openclawDelivery");
    expect(prompt).toContain(`"sourceSha":"abcdef1"`);
    expect(prompt).toContain(`"targetSha":"${targetSha}"`);
  });

  it("restricts pull-request integration prompts to reconciliation", () => {
    const prompt = deliveryIntegrationPrompt(
      card("ready_to_integrate"),
      { ...policy, integrationMode: "pull_request" },
      { sessionKey: "agent:programador:factory:integrator-two" },
    );
    expect(prompt).toContain("reconcile the bound pull-request state");
    expect(prompt).toContain("Never publish, update, edit, or merge");
    expect(prompt).toContain("Never shell out through gh");
    expect(prompt).not.toContain("github_publish tool");
  });

  it("plans pull-request publication on the retained primary, then integration after binding", () => {
    const publication = plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      policyState: state({ integrationMode: "pull_request" }),
    })[0];
    expect(publication).toMatchObject({
      action: "dispatch",
      phase: "publication",
      role: "primary",
      sessionKey: "primary:1",
    });

    const bound = plan({
      cards: [card("ready_to_integrate", approvedIntegration({
        publication: {
          publishingSessionKey: "primary:1",
          requestId: "publication:1",
          pullRequestUrl: "https://github.example/pr/1",
          repositoryId: "repo-1",
          sourceSha: "abcdef1",
          workspacePath: "/worktrees/ob-1",
          boundAt: "2026-11-23T20:00:00Z",
        },
      }))],
      policyState: state({ integrationMode: "pull_request" }),
    })[0];
    expect(bound).toMatchObject({ action: "dispatch", phase: "integration", role: "integrator" });
  });

  it("targets PR correction work at the retained publishing session", () => {
    const summary = approvedIntegration({
      publication: {
        publishingSessionKey: "primary:1",
        requestId: "publication:1",
        pullRequestUrl: "https://github.example/acme/repo/pull/7",
        repositoryId: "repo-1",
        sourceSha: "abcdef1",
        workspacePath: "/worktrees/publication",
        boundAt: "2026-11-23T20:00:00Z",
      },
    });
    const planned = planPullRequestCorrection({
      card: card("ready_to_integrate", summary),
      links: links(session("primary")),
      receipts: [],
      workspaceId: "alpha",
      episode: "pr:1",
      phase: "pr_changes",
      headSha: "b".repeat(40),
      reviewIds: ["review-1"],
      findings: [{
        id: "review-1",
        kind: "review",
        reviewerLogin: "reviewer",
        path: null,
        firstComment: null,
        firstCommentUrl: null,
      }],
      handlerAvailable: true,
    });
    expect(planned).toMatchObject({
      action: "dispatch",
      phase: "pr_changes",
      role: "primary",
      sessionKey: "primary:1",
    });

    const mismatch = planPullRequestCorrection({
      card: card("ready_to_integrate", {
        ...summary,
        publication: { ...summary.publication!, publishingSessionKey: "primary:other" },
      }),
      links: links(session("primary")),
      receipts: [],
      workspaceId: "alpha",
      episode: "pr:2",
      phase: "pr_changes",
      headSha: "b".repeat(40),
      reviewIds: ["review-1"],
      findings: [{
        id: "review-1", kind: "review", reviewerLogin: null,
        path: null, firstComment: null, firstCommentUrl: null,
      }],
      handlerAvailable: true,
    });
    expect(mismatch).toMatchObject({ action: "pending", reason: expect.stringContaining("primary_session_mismatch") });
  });

  it.each([
    ["direct_merge", false],
    ["pull_request", false],
    ["direct_merge", true],
  ] as const)("plans %s integration only through a dedicated agent (reconcile=%s)", (mode, reconcile) => {
    const planned = plan({
      cards: [card("ready_to_integrate", approvedIntegration({
        ...(reconcile ? { blockerCodes: ["nothing_to_integrate"] } : {}),
      }))],
      policyState: state({ integrationMode: mode }),
    })[0];
    expect(planned).toMatchObject({
      action: "dispatch",
      phase: mode === "pull_request" ? "publication" : "integration",
      role: mode === "pull_request" ? "primary" : "integrator",
    });
    if (mode === "direct_merge") expect(planned).toHaveProperty("reconcileOnly", reconcile);
  });

  it("never turns delivery WIP into implementation work and leaves open work alone", () => {
    expect(plan({ cards: [card("open")] })).toEqual([]);
  });

  it("keeps per-store policies distinct during the same scheduler pass", () => {
    const automatic = state({
      review: { required: false, reviewer: "either", independent: false },
    });
    const manual = state({
      review: { required: false, reviewer: "either", independent: false },
      integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
    });
    expect(plan({ cards: [card("ready_to_integrate")], policyState: automatic })[0]?.action)
      .toBe("dispatch");
    expect(plan({ cards: [card("ready_to_integrate")], policyState: manual })[0]).toMatchObject({
      action: "pending",
      reason: "explicit integration is pending; automatic dispatch is disabled",
    });
  });

  it("surfaces why first-open defaults could not be seeded", () => {
    const policyState: DeliveryPolicyState = {
      status: "invalid",
      code: "incomplete",
      diagnostics: [{ code: "missing_key", message: "delivery defaults not seeded: writes disabled" }],
      deliveryKeys: [],
    };
    expect(plan({ cards: [card("ready_to_integrate")], policyState })[0]?.reason)
      .toBe("delivery defaults not seeded: writes disabled");
  });

  it("creates one dedicated reviewer session for an eligible pending agent review", () => {
    expect(plan({ cards: [card("in_review")] })).toMatchObject([
      {
        action: "dispatch",
        phase: "review",
        role: "reviewer",
        agentId: "programador",
        parentSession: { expectedSessionKey: "primary:1", state: "present" },
      },
    ]);
  });

  it("keeps the assignee as reviewer when review.agent is absent or inherit", () => {
    expect(plan({ cards: [card("in_review")] })[0]).toMatchObject({
      action: "dispatch", phase: "review", agentId: "programador",
    });
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "inherit" } }),
    })[0]).toMatchObject({ action: "dispatch", agentId: "programador" });
  });

  it("plans the configured review agent even when it differs from the assignee", () => {
    const planned = plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "reviewer" } }),
      knownAgentIds: ["programador", "reviewer"],
    })[0];
    expect(planned).toMatchObject({
      action: "dispatch", phase: "review", role: "reviewer", agentId: "reviewer",
    });
    // A new reviewer session is created; the primary session is never reused.
    expect(planned?.sessionKey).toBeUndefined();
  });

  it("plans the configured review agent when it matches the assignee", () => {
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "programador" } }),
    })[0]).toMatchObject({ action: "dispatch", agentId: "programador" });
  });

  it("blocks a configured review agent missing from the roster", () => {
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "ghost" } }),
    })[0]).toMatchObject({
      action: "pending",
      reason: "ghost is not a Gateway agent in the live roster",
    });
  });

  it("blocks a removed review agent instead of falling back to the assignee", () => {
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "reviewer" } }),
      knownAgentIds: ["programador"],
    })[0]).toMatchObject({
      action: "pending",
      reason: "reviewer is not a Gateway agent in the live roster",
    });
  });

  it("ignores the configured review agent when a human reviews", () => {
    const plans = plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, reviewer: "human", agent: "reviewer" } }),
      knownAgentIds: ["programador", "reviewer"],
    });
    expect(plans[0]).toMatchObject({ action: "pending", reason: "waiting for an authorized human review" });
    expect(plans[0]?.agentId).toBeUndefined();
  });

  it("blocks a retained reviewer session that belongs to another agent", () => {
    expect(plan({
      cards: [card("in_review")],
      sessionIndex: links(session("primary"), session("reviewer", { key: "agent:other:factory:abc" })),
      knownAgentIds: ["programador", "other"],
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("explicit recovery is required"),
    });
  });

  it("reuses an existing reviewer session for the same resolved agent", () => {
    expect(plan({
      cards: [card("in_review")],
      sessionIndex: links(session("primary"), session("reviewer", { key: "agent:programador:factory:abc" })),
    })[0]).toMatchObject({
      action: "dispatch",
      sessionKey: "agent:programador:factory:abc",
      role: "reviewer",
      agentId: "programador",
    });
  });

  it("blocks a reviewer whose access profile cannot read the checkout", () => {
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "reader" } }),
      knownAgentIds: ["programador", "reader"],
      agentAccess: () => ({ filesystem: "none", exec: true }),
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("no filesystem access"),
    });
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, agent: "reader" } }),
      knownAgentIds: ["programador", "reader"],
      agentAccess: () => ({ filesystem: "read", exec: false }),
    })[0]?.reason).toContain("cannot run git or tests");
  });

  it("re-plans a new review episode when the policy revision changes", () => {
    const first = plan({ cards: [card("in_review")] })[0]!;
    const second = plan({
      cards: [card("in_review")],
      policyState: { ...state(), revision: "policy:2" },
    })[0]!;
    expect(first.action).toBe("dispatch");
    expect(second.action).toBe("dispatch");
    expect(second.episode).not.toBe(first.episode);
  });

  it("blocks review dispatch when the primary session cannot be verified", () => {
    expect(plan({ cards: [card("in_review")], sessionIndex: new Map() })[0]).toMatchObject({
      action: "pending",
      role: "primary",
      reason: expect.stringContaining("missing or ambiguous"),
    });
  });

  it("waits visibly for human review and missing agent capability", () => {
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, reviewer: "human" } }),
    })[0]?.reason).toContain("human review");
    expect(plan({ cards: [card("in_review")], reviewCapability: false })[0]?.reason).toContain("capability");
  });

  it("does not send while a reviewer session is active, unknown or already receipted", () => {
    expect(plan({ cards: [card("in_review")], sessionIndex: links(session("primary"), session("reviewer", { hasActiveRun: true })) })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("active") });
    expect(plan({ cards: [card("in_review")], sessionIndex: links(session("primary"), session("reviewer", { hasActiveRun: undefined })) })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("unknown") });

    const first = plan({ cards: [card("in_review")], sessionIndex: links(session("primary"), session("reviewer")) })[0]!;
    const receipts: DeliveryPhaseReceipt[] = [{
      id: "receipt:1",
      workspaceId: "alpha",
      ticketId: first.ticketId,
      phase: "review",
      episode: first.episode,
      sessionKey: "reviewer:1",
      role: "reviewer",
      sentAt: "2026-11-23T20:01:00Z",
    }];
    expect(plan({ cards: [card("in_review")], sessionIndex: links(session("primary"), session("reviewer")), receipts })[0]?.reason).toContain("already accepted");
    expect(plan({ cards: [card("in_review")], sessionIndex: links(session("primary")), receipts })[0]?.reason).toContain("receipted reviewer session is missing");
  });

  it("skips review when the current policy says review is disabled", () => {
    expect(plan({
      cards: [card("in_review")],
      policyState: state({ review: { ...policy.review, required: false } }),
    })[0]?.reason).toContain("review is disabled");
  });

  it("dispatches automatic linked-session integration to a dedicated role session", () => {
    const primary = session("primary");
    expect(plan({
      cards: [card("ready_to_integrate", delivery({ review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" } }))],
      sessionIndex: links(primary),
    })).toMatchObject([{ action: "dispatch", phase: "integration", role: "integrator", agentId: "programador" }]);
  });

  it("creates a dedicated role session when the configured integration agent is the assignee", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("programador"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    })).toMatchObject([{
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      agentId: "programador",
    }]);
  });

  it("plans a dedicated integrator session in the verified worktree for a distinct agent", () => {
    const planned = plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("integrator"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    });
    expect(planned).toMatchObject([{
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      agentId: "integrator",
      reason: "create the dedicated role session and send the first phase prompt",
    }]);
    expect(planned[0]?.sessionKey).toBeUndefined();
  });

  it("blocks a distinct integration agent that is not in the live roster", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("removed-agent"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    })[0]).toMatchObject({
      action: "pending",
      reason: "removed-agent is not a Gateway agent in the live roster",
    });
  });

  it("blocks a read-only integration agent instead of warning or falling back", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("integrator"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => ({ filesystem: "read", exec: true }),
    })[0]?.reason).toContain("needs write access");
  });

  it("blocks a distinct integration agent when checkout access cannot be proved", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("integrator"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => undefined,
    })[0]?.reason).toContain("could not be verified");
  });

  it("uses the dedicated integrator for inline handoff", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("integrator", "inline"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    })[0]).toMatchObject({ action: "dispatch", role: "integrator", agentId: "integrator" });
  });

  it("keeps automatic staged trigger for a distinct integrator", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("integrator"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    })[0]?.action).toBe("dispatch");
  });

  it("requires explicit recovery when the integrator session changed after an accepted prompt", () => {
    const first = plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary")),
      policyState: integratorPolicy("integrator"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    })[0]!;
    const receipts: DeliveryPhaseReceipt[] = [{
      id: "receipt:integrator",
      workspaceId: "alpha",
      ticketId: "ob-1",
      phase: "integration",
      episode: first.episode,
      sessionKey: "integrator:old",
      role: "integrator",
      sentAt: "2026-11-23T20:01:00Z",
    }];
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary"), session("integrator")),
      receipts,
      policyState: integratorPolicy("integrator"),
      knownAgentIds: ["programador", "integrator"],
      agentAccess: () => writable,
    })[0]).toMatchObject({
      action: "pending",
      reason: "the integrator session changed after an accepted integration prompt; explicit recovery is required",
    });
  });

  it("distinguishes unavailable delivery reads from absent or invalid evidence", () => {
    expect(plan({
      cards: [{ ...card("ready_to_integrate"), deliveryReadError: "BUSY" }],
    })[0]).toMatchObject({
      action: "pending",
      reason: "delivery status unavailable",
    });
  });

  it("keeps an accepted integration lease when the target advances during its run", () => {
    const first = plan({
      cards: [card("ready_to_integrate", approvedIntegration({ targetSha: "a".repeat(40) }))],
      sessionIndex: links(session("primary"), session("integrator")),
    })[0]!;
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration({ targetSha: "b".repeat(40) }))],
      sessionIndex: links(session("primary"), session("integrator", { hasActiveRun: true })),
      receipts: [{
        id: "receipt:integration",
        workspaceId: "alpha",
        ticketId: "ob-1",
        phase: "integration",
        episode: first.episode,
        role: "integrator",
        sessionKey: "integrator:1",
        sentAt: "2026-11-23T20:01:00Z",
      }],
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("still active or uncertain"),
    });
  });

  it("dispatches close-only reconciliation after the accepted merge is already present", () => {
    const first = plan({
      cards: [card("ready_to_integrate", approvedIntegration({ targetSha: "a".repeat(40) }))],
      sessionIndex: links(session("primary"), session("integrator")),
    })[0]!;
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration({
        targetSha: "b".repeat(40),
        blockerCodes: ["nothing_to_integrate"],
      }))],
      sessionIndex: links(session("primary"), session("integrator")),
      receipts: [{
        id: "receipt:integration",
        workspaceId: "alpha",
        ticketId: "ob-1",
        phase: "integration",
        episode: first.episode,
        role: "integrator",
        sessionKey: "integrator:1",
        sentAt: "2026-11-23T20:01:00Z",
      }],
    })[0]).toMatchObject({
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      reconcileOnly: true,
      sourceSha: "abcdef1",
      policyRevision: "policy:1",
    });
  });

  it("does not dispatch a normal merge after an external pre-effect target advance", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration({
        targetSha: "b".repeat(40),
        blockerCodes: ["target_advanced"],
      }))],
      sessionIndex: links(session("primary"), session("integrator")),
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("revalidate the new target"),
    });
  });

  it("does not let primary run-state uncertainty block dedicated integration", () => {
    expect(plan({
      cards: [card("ready_to_integrate", delivery({
        review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
      }))],
      sessionIndex: links(session("primary", {
        hasActiveRun: undefined,
        runStateError: "run registry unavailable",
      })),
    })[0]).toMatchObject({ action: "dispatch", role: "integrator" });
  });

  it("keeps approved inline review in phase and dispatches integration to the integrator session", () => {
    const primary = session("primary");
    expect(plan({
      cards: [card("in_review", delivery({
        headSha: "abcdef1",
        check: { sha: "abcdef1", result: "OK", text: "checks", commentId: "check:1", createdAt: "2026-11-23T20:00:00Z" },
        recordReview: { sha: "abcdef1", result: "OK", text: "approved", commentId: "review:1", createdAt: "2026-11-23T20:01:00Z" },
        review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
      }))],
      sessionIndex: links(primary),
      policyState: state({
        integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "inline" },
      }),
    })).toMatchObject([{
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      agentId: "programador",
    }]);
  });

  it("dispatches a verified inline implementation from in_progress to its integrator session", () => {
    const inline = state({
      review: { required: false, reviewer: "either", independent: false },
      integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "inline" },
    });
    const verified = delivery({
      headSha: "abcdef1",
      check: { sha: "abcdef1", result: "OK", text: "verified" },
    });
    expect(plan({ cards: [card("in_progress", verified)], policyState: inline })).toMatchObject([{
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      episode: "in_progress@policy:1@abcdef1",
    }]);
  });

  it("keeps explicit or manual integration visible without auto-dispatch", () => {
    const primary = session("primary");
    expect(plan({
      cards: [card("ready_to_integrate")],
      sessionIndex: links(primary),
      policyState: state({ integration: { execution: "linked_session_prompt", trigger: "explicit" } }),
    })[0]?.reason).toContain("explicit integration");
    expect(plan({
      cards: [card("ready_to_integrate")],
      sessionIndex: links(primary),
      policyState: state({ integration: { execution: "manual", trigger: "explicit" } }),
    })[0]?.reason).toContain("automatic dispatch is disabled");
  });

  it("refuses integration for stale approval or unverified checks", () => {
    expect(plan({ cards: [card("ready_to_integrate")] })[0]?.reason).toContain("not approved");
    expect(plan({
      cards: [card("ready_to_integrate", delivery({
        review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
        checks: [{ name: "test", status: "pending" }],
      }))],
    })[0]?.reason).toContain("not all verified");
  });

  it("requires the exact primary provenance link and dispatches restoration for archived lineage", () => {
    expect(plan({ cards: [card("ready_to_integrate")], sessionIndex: new Map() })[0]?.reason)
      .toContain("not approved");
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration())],
      sessionIndex: links(session("primary", { archived: true })),
    })[0]).toMatchObject({ action: "dispatch", role: "integrator" });
  });

  it("plans only present primary topology after integration gates", () => {
    const evidence = delivery({
      headSha: "abcdef1",
      check: { sha: "abcdef1", result: "OK", text: "verified" },
      recordReview: { sha: "abcdef1", result: "OK", text: "approved" },
      review: { status: "approved", reviewerKind: "agent", independent: true, reviewedSha: "abcdef1" },
    });
    expect(plan({
      cards: [card("ready_to_integrate", evidence)],
      sessionIndex: links(session("primary")),
    })[0]).toMatchObject({
      action: "dispatch",
      parentSession: { expectedSessionKey: "primary:1", state: "present" },
    });
    expect(plan({
      cards: [card("ready_to_integrate", evidence)],
      sessionIndex: new Map(),
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("missing from the retained links"),
    });
  });

  it("does not reinterpret a conflicting primary link as confirmed absence", () => {
    expect(plan({
      cards: [card("ready_to_integrate", approvedIntegration({
        headSha: "abcdef1",
        check: { sha: "abcdef1", result: "OK", text: "verified" },
        recordReview: { sha: "abcdef1", result: "OK", text: "approved" },
      }))],
      sessionIndex: links(session("primary", { key: "primary:replacement" })),
    })[0]).toMatchObject({
      action: "pending",
      reason: expect.stringContaining("conflicts with delivery evidence"),
    });
  });

  it("reports an unavailable or invalid policy as pending work", () => {
    const unavailable: DeliveryPolicyState = { status: "uninitialized", deliveryKeys: [] };
    expect(plan({ cards: [card("ready_to_integrate")], policyState: unavailable })[0]).toMatchObject({ action: "pending", reason: expect.stringContaining("uninitialized") });
  });

  it("keys integrations by repository identity and target branch", () => {
    const main = { workspaceId: "alpha", targetBranch: "main" };
    expect(integrationTargetKey({ ...main, repositoryId: "repo-1" }))
      .toBe(integrationTargetKey({ ...main, repositoryId: " repo-1 " }));
    expect(integrationTargetKey({ ...main, repositoryId: "repo-1" }))
      .not.toBe(integrationTargetKey({ ...main, repositoryId: "repo-2" }));
    expect(integrationTargetKey({ ...main, repositoryId: "repo-1" }))
      .not.toBe(integrationTargetKey({ workspaceId: "alpha", repositoryId: "repo-1", targetBranch: "release" }));
    expect(integrationTargetKey({ workspaceId: "alpha", targetBranch: "main" }))
      .not.toBe(integrationTargetKey({ workspaceId: "beta", targetBranch: "main" }));
    expect(integrationTargetKey({ workspaceId: "alpha", targetBranch: "main" }))
      .not.toBe(integrationTargetKey({ ...main, repositoryId: "repo-1" }));
  });

  it("dispatches one integration per repository and target in a pass", () => {
    const first = card("ready_to_integrate", approvedDelivery("ob-a"), "ob-a");
    const second = card("ready_to_integrate", approvedDelivery("ob-b"), "ob-b");
    const otherRepository = card(
      "ready_to_integrate",
      approvedDelivery("ob-c", { repositoryId: "repo-2" }),
      "ob-c",
    );
    const plans = plan({
      cards: [first, second, otherRepository],
      sessionIndex: links(primarySession("ob-a"), primarySession("ob-b"), primarySession("ob-c")),
    });
    expect(plans
      .filter((entry) => entry.phase === "integration" && entry.action === "dispatch")
      .map((entry) => entry.ticketId)).toEqual(["ob-a", "ob-c"]);
    expect(plans.find((entry) => entry.ticketId === "ob-b")).toMatchObject({
      action: "pending",
      reason: "integration for ob-a is already scheduled in this pass for this repository and target",
    });
  });

  it("falls back to the workspace when no repository identity is recorded", () => {
    const first = card("ready_to_integrate", approvedDelivery("ob-a", { repositoryId: undefined }), "ob-a");
    const second = card("ready_to_integrate", approvedDelivery("ob-b", { repositoryId: undefined }), "ob-b");
    const plans = plan({
      cards: [first, second],
      sessionIndex: links(primarySession("ob-a"), primarySession("ob-b")),
    });
    expect(plans.filter((entry) => entry.phase === "integration" && entry.action === "dispatch")).toHaveLength(1);
    expect(plans.find((entry) => entry.ticketId === "ob-b")?.reason).toContain("ob-a");
  });

  it("keeps the gate closed while a persisted integration receipt has not left delivery WIP", () => {
    const first = card("ready_to_integrate", approvedDelivery("ob-a"), "ob-a");
    const second = card("ready_to_integrate", approvedDelivery("ob-b"), "ob-b");
    const receipts: DeliveryPhaseReceipt[] = [{
      id: "receipt:ob-a",
      workspaceId: "alpha",
      ticketId: "ob-a",
      phase: "integration",
      episode: "ready_to_integrate@policy:0@aaaaaaa",
      sessionKey: "primary:ob-a",
      role: "primary",
      sentAt: "2026-11-23T20:01:00Z",
    }];
    const plans = plan({
      cards: [first, second],
      sessionIndex: links(primarySession("ob-a"), primarySession("ob-b")),
      receipts,
    });
    expect(plans.find((entry) => entry.ticketId === "ob-b")).toMatchObject({
      action: "pending",
      reason: "integration for ob-a is still in flight for this repository and target",
    });
  });

  it("names a running in-flight integration by its session state", () => {
    const receipts: DeliveryPhaseReceipt[] = [{
      id: "receipt:ob-a",
      workspaceId: "alpha",
      ticketId: "ob-a",
      phase: "integration",
      episode: "ready_to_integrate@policy:0@aaaaaaa",
      sessionKey: "primary:ob-a",
      role: "primary",
      sentAt: "2026-11-23T20:01:00Z",
    }];
    const plans = plan({
      cards: [
        card("ready_to_integrate", approvedDelivery("ob-a"), "ob-a"),
        card("ready_to_integrate", approvedDelivery("ob-b"), "ob-b"),
      ],
      sessionIndex: links(
        primarySession("ob-a", { hasActiveRun: true }),
        primarySession("ob-b"),
      ),
      receipts,
    });
    expect(plans.find((entry) => entry.ticketId === "ob-b")?.reason)
      .toBe("integration for ob-a is running in its primary session for this repository and target");
  });

  it("releases the next integration once the in-flight ticket leaves ready_to_integrate", () => {
    const receipts: DeliveryPhaseReceipt[] = [{
      id: "receipt:ob-a",
      workspaceId: "alpha",
      ticketId: "ob-a",
      phase: "integration",
      episode: "ready_to_integrate@policy:0@aaaaaaa",
      sessionKey: "primary:ob-a",
      role: "primary",
      sentAt: "2026-11-23T20:01:00Z",
    }];
    const plans = plan({
      cards: [
        card("closed", approvedDelivery("ob-a"), "ob-a"),
        card("ready_to_integrate", approvedDelivery("ob-b"), "ob-b"),
      ],
      sessionIndex: links(primarySession("ob-a"), primarySession("ob-b")),
      receipts,
    });
    expect(plans.find((entry) => entry.ticketId === "ob-b")).toMatchObject({
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      agentId: "programador",
    });
    expect(plans.some((entry) => entry.ticketId === "ob-a")).toBe(false);
  });
});
