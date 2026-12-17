import { describe, expect, it } from "vitest";

import type { FactoryDeliverySummary } from "../../shared/contracts.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { DeliveryPolicy, DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import { planSchedulerReconciler, reconcilerReceiptOf } from "./scheduler-reconciler.ts";

const SHA = "a".repeat(40);
const basePolicy: DeliveryPolicy = {
  schemaVersion: 2,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: true, reviewer: "both", independent: true, maxRounds: 5 },
  cleanup: { afterIntegration: "manual" },
  integration: {
    execution: "linked_session_prompt", trigger: "automatic", handoff: "staged", recovery: "agent",
  },
};
function policy(overrides: Partial<DeliveryPolicy> = {}): DeliveryPolicyState {
  return {
    status: "initialized",
    policy: { ...basePolicy, ...overrides },
    revision: "policy:2",
    defaultsApplied: [],
    unknownKeys: [],
  };
}
function card(delivery: Partial<FactoryDeliverySummary>, id = "ob-a"): PassCard {
  return {
    id,
    title: id,
    status: "in_review",
    agentId: "programador",
    createdAt: 1,
    delivery: {
      status: "valid",
      headSha: SHA,
      readinessRevision: "readiness:1",
      blockerCodes: [],
      reviewRound: 1,
      reviewMaxRounds: 5,
      ...delivery,
    },
  };
}
const agentReview = {
  sha: SHA, result: "OK" as const, text: "agent ok", commentId: "agent-comment",
};
const humanReview = {
  sha: SHA, result: "OK" as const, text: "human ok", commentId: "human-comment",
};

describe("scheduler delivery reconciler plans", () => {
  it("routes human failure to correction with exact source receipts", () => {
    const source = card({
      agentReview,
      humanReview: { ...humanReview, result: "FAILED", text: "fix parser" },
    });
    const [plan] = planSchedulerReconciler({ cards: [source], policyState: policy(), mode: "apply" });
    expect(plan?.decision).toMatchObject({ action: "transition", status: "in_progress" });
    expect(reconcilerReceiptOf({
      workspaceId: "alpha", plan: plan!, card: source, state: "applied",
      recordedAt: "2026-12-09T12:00:00.000Z",
    })).toMatchObject({
      decisionSource: "human",
      decisionCommentId: "human-comment",
      agentCommentId: "agent-comment",
      humanCommentId: "human-comment",
      override: false,
      reviewedSha: SHA,
      sourceStatus: "in_review",
      intendedStatus: "in_progress",
    });
  });

  it("waits for the human side of both while retaining the agent decision", () => {
    const [plan] = planSchedulerReconciler({
      cards: [card({ agentReview })], policyState: policy(), mode: "observe",
    });
    expect(plan?.decision).toMatchObject({ action: "wait", code: "review_human_pending" });
  });

  it("records an explicit human override without weakening readiness", () => {
    const source = card({
      agentReview: { ...agentReview, result: "FAILED", text: "old finding" },
      humanReview: { ...humanReview, override: true },
    });
    const [plan] = planSchedulerReconciler({ cards: [source], policyState: policy(), mode: "apply" });
    expect(plan?.decision).toMatchObject({ action: "transition", status: "ready_to_integrate" });
    expect(reconcilerReceiptOf({
      workspaceId: "alpha", plan: plan!, card: source, state: "applied",
      recordedAt: "2026-12-09T12:00:00.000Z",
    })).toMatchObject({ decisionSource: "human_override", override: true });
  });

  it("does not approve pre-activation reviews without an exact confirmation", () => {
    const oldApproval = { ...agentReview, createdAt: "2026-12-09T11:00:00.000Z" };
    const source = card({ agentReview: oldApproval, effectiveReview: oldApproval });
    const [plan] = planSchedulerReconciler({
      cards: [source],
      policyState: policy({ review: { ...basePolicy.review, reviewer: "agent" } }),
      mode: "apply",
      activation: { activatedAt: "2026-12-09T12:00:00.000Z" },
    });
    expect(plan?.decision).toMatchObject({ action: "wait", code: "approval_pending_confirmation" });
  });

  it("feeds a persisted provider observation in off mode and preserves handled findings", () => {
    const source = card({
      publication: {
        publishingSessionKey: "primary:ob-a",
        requestId: "request:1",
        pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/42",
        repositoryId: "github.com/inercia/openclaw-factory",
        sourceSha: SHA,
        workspacePath: "/srv/project",
        boundAt: "2026-12-09T12:00:00.000Z",
      },
    });
    const [plan] = planSchedulerReconciler({
      cards: [{ ...source, status: "ready_to_integrate" }],
      policyState: policy({ integrationMode: "pull_request" }),
      mode: "off",
      deliveryStatuses: new Map([["ob-a", {
        pullRequestObservation: {
          ok: true,
          revision: "pr:1",
          observation: {
            url: "https://github.com/inercia/openclaw-factory/pull/42",
            number: 42,
            repository: "inercia/openclaw-factory",
            base: "main",
            head: "feature/a",
            headSha: SHA,
            state: "open",
            isDraft: false,
            mergeable: "MERGEABLE",
            mergeStateStatus: "BLOCKED",
            reviewDecision: "CHANGES_REQUESTED",
            reviews: [{
              id: "review-1", author: "maintainer", authorAssociation: "MEMBER",
              state: "CHANGES_REQUESTED", commitId: SHA, submittedAt: "2026-12-09T12:00:00.000Z",
            }],
            threads: [],
            checks: [],
            mergeCommitSha: null,
            observedAt: "2026-12-09T12:00:00.000Z",
          },
        },
        handledReviewIds: ["review-2"],
        handledThreadIds: [],
      }]]),
    });
    expect(plan).toMatchObject({
      action: "dispatch",
      episode: expect.stringContaining("pr:1"),
      decision: { phase: "pr_changes", reviewIds: ["review-1"] },
    });
  });
});
