import { describe, expect, it, vi } from "vitest";

import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import { runSchedulerDeliveryOrchestration } from "./scheduler-delivery-orchestration.ts";
import type { DeliveryPhaseReceipt } from "./scheduler-delivery.ts";
import type { SchedulerReconcilerPlan } from "./scheduler-reconciler.ts";

const policyState: DeliveryPolicyState = {
  status: "initialized",
  revision: "policy:1",
  defaultsApplied: [],
  unknownKeys: [],
  policy: {
    schemaVersion: 1,
    integrationMode: "pull_request",
    targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "linked_session_prompt", trigger: "automatic" },
  },
};

function correctionFixture() {
  const primary: LinkedSession = {
    key: "agent:programador:factory:primary",
    hasActiveRun: false,
    link: {
      schemaVersion: 1,
      workspaceId: "alpha",
      ticketId: "ob-1",
      launchSource: "manual",
      role: "primary",
      startedAt: "2026-12-01T00:00:00.000Z",
    },
  };
  const links: SessionLinkIndex = new Map([[linkKey("alpha", "ob-1", "primary"), primary]]);
  const card: PassCard = {
    id: "ob-1",
    title: "Fix PR feedback",
    status: "ready_to_integrate",
    agentId: "programador",
    delivery: {
      status: "valid",
      revision: "evidence:1",
      targetBranch: "main",
      headSha: "a".repeat(40),
      primarySession: { sessionKey: primary.key, agentId: "programador" },
      publication: {
        publishingSessionKey: primary.key,
        requestId: "publication:1",
        pullRequestUrl: "https://github.example/acme/repo/pull/7",
        repositoryId: "github.com/acme/repo",
        sourceSha: "a".repeat(40),
        workspacePath: "/worktrees/publication-ob-1",
        boundAt: "2026-12-01T00:00:00.000Z",
      },
    },
  };
  const reconcilerPlan: SchedulerReconcilerPlan = {
    ticketId: card.id,
    episode: "pr-observation:1",
    action: "dispatch",
    decision: {
      action: "dispatch",
      phase: "pr_changes",
      role: "primary",
      reason: "trusted feedback",
      pullRequestHeadSha: "b".repeat(40),
      reviewIds: ["review-1"],
      threadIds: ["thread-1"],
      findings: [{
        id: "thread-1", kind: "thread", reviewerLogin: "reviewer",
        path: "src/example.ts", firstComment: "Fix it", firstCommentUrl: null,
      }, {
        id: "review-1", kind: "review", reviewerLogin: "reviewer",
        path: null, firstComment: null, firstCommentUrl: null,
      }],
    },
    policyRevision: "policy:1",
    expectedStatus: card.status,
    expectedAssignee: "programador",
    headSha: "a".repeat(40),
  };
  return { card, links, primary, reconcilerPlan };
}

describe("PR correction delivery orchestration", () => {
  it("records handled ids only after the correction prompt reaches sent", async () => {
    const { card, links, primary, reconcilerPlan } = correctionFixture();
    const events: string[] = [];
    const receipts = new Map<string, DeliveryPhaseReceipt>();
    const dispatch = vi.fn(async () => {
      events.push("sent");
      return {
        state: "accepted" as const,
        workspaceId: "alpha",
        ticketId: card.id,
        phase: "pr_changes" as const,
        episode: reconcilerPlan.episode,
        role: "primary" as const,
        sessionKey: primary.key,
      };
    });
    const mark = vi.fn(async () => { events.push("handled"); });
    const persist = vi.fn(async () => true);

    const result = await runSchedulerDeliveryOrchestration({
      workspaceId: "alpha",
      cards: [card],
      links,
      backendLaunch: true,
      token: "scheduler:1",
      receipts,
      knownAgentIds: ["programador"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
      readPolicy: async () => policyState,
      readCards: async () => [card],
      readLinks: async () => links,
      cardsWithDeliveryRecords: async (_workspaceId, rows) => rows,
      client: () => ({ request: async () => undefined }),
      phaseDispatcher: { dispatch },
      runStateOf: () => () => false,
      persist,
      recordFailure: vi.fn(),
      recordPhasePrompt: async () => undefined,
      recordIntegrationReceipt: async () => undefined,
      now: () => Date.parse("2026-12-01T00:01:00.000Z"),
      log: vi.fn(),
      reconcilerMode: "apply",
      reconcilerPlans: [reconcilerPlan],
      markPrObservationHandled: mark,
    });

    expect(result.dispatches).toBe(1);
    expect(events).toEqual(["sent", "handled"]);
    expect(mark).toHaveBeenCalledWith({
      workspaceId: "alpha",
      ticketId: card.id,
      reviewIds: ["review-1"],
      threadIds: ["thread-1"],
    });
    const receipt = [...receipts.values()][0];
    expect(receipt).toMatchObject({ phase: "pr_changes", state: "sent", handledIdsRecorded: true });
    expect(receipt?.id).toMatch(/^pr_changes:pr-observation:1:[0-9a-f]{64}$/);
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      phase: "pr_changes",
      pullRequestCorrection: expect.objectContaining({ headSha: "b".repeat(40) }),
    }));
  });

  it("re-reads native Auto-fix immediately before dispatch and records no correction receipt when delegated", async () => {
    const { card, links, reconcilerPlan } = correctionFixture();
    const receipts = new Map<string, DeliveryPhaseReceipt>();
    const dispatch = vi.fn();
    const fresh = vi.fn(async () => "enabled" as const);

    const result = await runSchedulerDeliveryOrchestration({
      workspaceId: "alpha",
      cards: [card],
      links,
      backendLaunch: true,
      token: "scheduler:1",
      receipts,
      knownAgentIds: ["programador"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
      readPolicy: async () => policyState,
      readCards: async () => [card],
      readLinks: async () => links,
      cardsWithDeliveryRecords: async (_workspaceId, rows) => rows,
      client: () => ({ request: async () => undefined }),
      phaseDispatcher: { dispatch },
      runStateOf: () => () => false,
      persist: vi.fn(async () => true),
      recordFailure: vi.fn(),
      recordPhasePrompt: vi.fn(async () => undefined),
      recordIntegrationReceipt: vi.fn(async () => undefined),
      now: () => Date.parse("2026-12-01T00:01:00.000Z"),
      log: vi.fn(),
      reconcilerMode: "apply",
      reconcilerPlans: [reconcilerPlan],
      markPrObservationHandled: vi.fn(async () => undefined),
      readNativeAutoFix: fresh,
    });

    expect(fresh).toHaveBeenCalledWith({ workspaceId: "alpha", ticketId: card.id, fresh: true });
    expect(dispatch).not.toHaveBeenCalled();
    expect(receipts).toHaveLength(0);
    expect(result.dispatches).toBe(0);
    expect(result.plans).toEqual([expect.objectContaining({
      action: "pending",
      reason: "native Auto-fix enabled before correction dispatch",
    })]);
  });
});

describe("direct-merge integration delivery orchestration", () => {
  it("persists close-only purpose and classifies its prompt separately", async () => {
    const primary: LinkedSession = {
      key: "agent:programador:factory:primary",
      hasActiveRun: false,
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "ob-1",
        launchSource: "manual",
        role: "primary",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
    };
    const integrator: LinkedSession = {
      key: "agent:programador:factory:integrator",
      hasActiveRun: false,
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "ob-1",
        launchSource: "scheduler",
        role: "integrator",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
    };
    const links: SessionLinkIndex = new Map([
      [linkKey("alpha", "ob-1", "primary"), primary],
      [linkKey("alpha", "ob-1", "integrator"), integrator],
    ]);
    const card: PassCard = {
      id: "ob-1",
      title: "Close merged work",
      status: "ready_to_integrate",
      agentId: "programador",
      delivery: {
        status: "valid",
        revision: "evidence:1",
        repositoryId: "github.com/acme/repo",
        targetBranch: "main",
        implementationSha: "a".repeat(40),
        headSha: "a".repeat(40),
        targetSha: "b".repeat(40),
        worktreePath: "/worktrees/ob-1",
        primarySession: { sessionKey: primary.key, agentId: "programador" },
        check: { sha: "a".repeat(40), result: "OK", text: "verified" },
        blockerCodes: ["nothing_to_integrate"],
      },
    };
    const directPolicy: DeliveryPolicyState = {
      ...policyState,
      policy: {
        ...policyState.policy,
        integrationMode: "direct_merge",
      },
    };
    const dispatch = vi.fn(async () => ({
      state: "accepted" as const,
      workspaceId: "alpha",
      ticketId: card.id,
      phase: "integration" as const,
      episode: `ready_to_integrate@policy:1@${"a".repeat(40)}@${"b".repeat(40)}`,
      role: "integrator" as const,
      sessionKey: integrator.key,
    }));
    const recordPhasePrompt = vi.fn(async () => undefined);
    const receipts = new Map<string, DeliveryPhaseReceipt>();

    await runSchedulerDeliveryOrchestration({
      workspaceId: "alpha",
      cards: [card],
      links,
      backendLaunch: true,
      token: "scheduler:1",
      receipts,
      knownAgentIds: ["programador"],
      agentAccess: () => ({ filesystem: "write", exec: true }),
      readPolicy: async () => directPolicy,
      readCards: async () => [card],
      readLinks: async () => links,
      cardsWithDeliveryRecords: async (_workspaceId, rows) => rows,
      client: () => ({ request: async () => undefined }),
      phaseDispatcher: { dispatch },
      runStateOf: () => () => false,
      persist: vi.fn(async () => true),
      recordFailure: vi.fn(),
      recordPhasePrompt,
      recordIntegrationReceipt: vi.fn(async () => undefined),
      now: () => Date.parse("2026-12-01T00:01:00.000Z"),
      log: vi.fn(),
    });

    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ reconcileOnly: true }));
    expect(recordPhasePrompt).toHaveBeenCalledWith("alpha", "ob-1", "integration", true);
    expect([...receipts.values()][0]).toMatchObject({
      phase: "integration",
      reconcileOnly: true,
      purpose: "reconcile_only",
      sourceSha: "a".repeat(40),
      policyRevision: "policy:1",
    });
  });
});
