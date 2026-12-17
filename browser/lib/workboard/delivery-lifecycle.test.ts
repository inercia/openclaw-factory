import { describe, expect, it } from "vitest";
import type { ViewerDeliveryPolicyState } from "../factory/types.ts";
import type { FactoryCard } from "./types.ts";
import { FACTORY_STATUSES } from "./types.ts";
import {
  canIntegrateDelivery,
  canRecordHumanReview,
  deliveryLanding,
  deliveryStatusDriftReason,
  deliveryTransitionBlockReason,
  explainIntegrationBlock,
  isSourceProvenanceBlock,
  isNothingToIntegrate,
  integrationFailure,
  landedCloseBlock,
  NO_VERIFIED_WORKTREE_REASON,
  shouldShowDeliveryEvidence,
} from "./delivery-lifecycle.ts";

const policy: ViewerDeliveryPolicyState = {
  status: "initialized",
  revision: "v1:policy",
  policy: {
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: true, reviewer: "either", independent: true },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
  },
};

function card(status: FactoryCard["status"], overrides = {}): FactoryCard {
  return {
    id: "ob-1",
    title: "Ticket",
    status,
    priority: "normal",
    labels: [],
    agentId: "programador",
    position: 0,
    createdAt: 1,
    updatedAt: 1,
    metadata: {
      delivery: {
        status: "valid",
        revision: "v1:evidence",
        repositoryId: "github.com/example/repo",
        targetBranch: "main",
        implementationSha: "a".repeat(40),
        primarySession: { sessionKey: "agent:programador:main", agentId: "programador" },
        checks: [{ name: "test", status: "passed" }],
        ...overrides,
      },
    },
  };
}

const capabilities = {
  requestReview: true,
  reviewDecision: true,
  reviewAgent: true,
  integration: true,
  evidence: true,
};

describe("delivery lifecycle guards", () => {
  it.each(FACTORY_STATUSES)("applies delivery visibility to %s", (status) => {
    const withoutEvidence = card(status);
    delete withoutEvidence.metadata?.delivery;
    expect(shouldShowDeliveryEvidence(withoutEvidence)).toBe(status !== "open" && status !== "deferred");

    withoutEvidence.metadata!.delivery = { status: "absent" };
    expect(shouldShowDeliveryEvidence(withoutEvidence)).toBe(status !== "open" && status !== "deferred");

    const withEvidence = card(status);
    expect(shouldShowDeliveryEvidence(withEvidence)).toBe(true);
  });

  it("warns on invalid delivery state and closed code without integration", () => {
    const recordsOnly = card("ready_to_integrate");
    recordsOnly.metadata = {
      ...recordsOnly.metadata,
      delivery: { status: "absent" },
    } as never;
    expect(deliveryStatusDriftReason(recordsOnly, policy)).toBeNull();

    const invalid = card("ready_to_integrate");
    invalid.metadata = {
      ...invalid.metadata,
      delivery: { status: "invalid", diagnostics: ["missing version"] },
    } as never;
    expect(deliveryStatusDriftReason(invalid, policy)).toContain("rebuild it explicitly");

    const closed = card("closed");
    closed.metadata = {
      ...closed.metadata,
      tickets: { repository: "/repo" },
      delivery: { ...closed.metadata?.delivery!, implementationSha: "b".repeat(40) },
    } as never;
    expect(deliveryStatusDriftReason(closed, policy)).toContain("no verified integration");
  });

  it("permits review handoff after the backend can evaluate fresh records", () => {
    expect(deliveryTransitionBlockReason(card("in_progress"), "in_review", policy, capabilities)).toBeNull();
    expect(deliveryTransitionBlockReason(card("in_progress", { primarySession: undefined }), "in_review", policy, capabilities)).toBeNull();
  });

  it("requires the review phase and defers exact record validation to fresh backend state", () => {
    expect(deliveryTransitionBlockReason(card("in_progress"), "ready_to_integrate", policy, capabilities))
      .toContain("from in review");
    expect(deliveryTransitionBlockReason(card("in_review"), "ready_to_integrate", policy, capabilities)).toBeNull();
  });

  it("refuses a new inline ready-to-integrate wait without stranding an existing wait", () => {
    const inline: ViewerDeliveryPolicyState = {
      ...policy,
      policy: {
        ...policy.policy!,
        integration: { ...policy.policy!.integration, handoff: "inline" },
      },
    };
    expect(deliveryTransitionBlockReason(card("in_progress"), "ready_to_integrate", inline, capabilities))
      .toContain("dedicated integrator without a ready-to-integrate wait");
    expect(deliveryStatusDriftReason(card("ready_to_integrate"), inline)).toBeNull();
  });

  it("leaves ordinary closure to the authoritative backend guard", () => {
    expect(deliveryTransitionBlockReason(card("ready_to_integrate"), "closed", policy, capabilities)).toBeNull();
  });

  it("allows authorized operator decisions before or during agent review", () => {
    const inReview = card("in_review");
    expect(canRecordHumanReview(inReview, policy, capabilities)).toBeNull();
    const agentPolicy: ViewerDeliveryPolicyState = {
      ...policy,
      policy: { ...policy.policy!, review: { ...policy.policy!.review, reviewer: "agent" } },
    };
    expect(canRecordHumanReview(inReview, agentPolicy, capabilities)).toBeNull();
    expect(canIntegrateDelivery(card("ready_to_integrate"), policy, { ...capabilities, integration: false }))
      .toContain("unavailable");
  });
});

describe("blocked integration explanations", () => {
  const head = "a".repeat(40);
  const target = "c".repeat(40);
  const ok = (sha: string) => ({ sha, result: "OK" as const });

  it("names a stale CHECK with both SHAs", () => {
    const explanation = explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      readStatus: {
        headSha: head,
        targetSha: target,
        staleCheck: ok("b".repeat(40)),
        blockers: ["check_stale"],
      },
    });
    expect(explanation.blocked).toBe(true);
    expect(explanation.nothingToIntegrate).toBe(false);
    expect(explanation.reason).toEqual({
      key: "factory.deliveryStaleCheck",
      params: { record: "bbbbbbb", source: "aaaaaaa" },
    });
  });

  it("separates a missing CHECK from a stale one", () => {
    const explanation = explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      readStatus: { headSha: head, targetSha: target, blockers: ["check_missing"] },
    });
    expect(explanation.reason?.key).toBe("factory.deliveryMissingCheck");
  });

  it("names a stale REVIEW once the CHECK is current", () => {
    const explanation = explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      readStatus: {
        headSha: head,
        check: ok(head),
        staleReview: ok("d".repeat(40)),
        blockers: ["review_stale"],
      },
    });
    expect(explanation.reason).toEqual({
      key: "factory.deliveryStaleReview",
      params: { record: "ddddddd", source: "aaaaaaa" },
    });
  });

  it("reports nothing to integrate when the source is the target tip", () => {
    const explanation = explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      readStatus: {
        headSha: head,
        targetSha: head,
        check: ok(head),
        review: ok(head),
        blockers: [],
      },
    });
    expect(explanation.blocked).toBe(false);
    expect(explanation.nothingToIntegrate).toBe(true);
    expect(isNothingToIntegrate({ headSha: head, targetSha: head, blockers: [] })).toBe(true);
    expect(isNothingToIntegrate({ headSha: head, targetSha: target, blockers: [] })).toBe(false);
    expect(isNothingToIntegrate(undefined)).toBe(false);
  });

  it("classifies a missing verified worktree as a recoverable source block", () => {
    const explanation = explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      blockReason: NO_VERIFIED_WORKTREE_REASON,
    });
    expect(explanation.blocked).toBe(true);
    expect(explanation.kind).toBe("source_provenance");
    expect(explanation.reason?.key).toBe("factory.deliverySourceProvenanceBlocked");
    expect(explanation.fallback).toBe(NO_VERIFIED_WORKTREE_REASON);
    expect(isSourceProvenanceBlock(`${NO_VERIFIED_WORKTREE_REASON} after refresh`)).toBe(true);
    expect(isSourceProvenanceBlock("An OK CHECK record is required")).toBe(false);
    expect(isSourceProvenanceBlock(undefined)).toBe(false);
  });

  it("keeps every other refusal a hard block", () => {
    expect(explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      readStatus: { headSha: head, blockers: ["check_missing"] },
    }).kind).toBe("hard");
    expect(explainIntegrationBlock({
      card: card("ready_to_integrate"),
      policy,
      capabilities,
      readStatus: {
        headSha: head,
        targetSha: head,
        check: ok(head),
        review: ok(head),
        blockers: [],
      },
    }).kind).toBe("none");
  });
});


it("presents the recorded integration failure without a recovery action", () => {
  const status = { headSha: "a", blockers: [], diagnostics: [], legacy: false, integration: { mode: "direct_merge" as const, state: "failed" as const, targetBranch: "main", sourceSha: "a", failureCode: "conflict" } };
  expect(integrationFailure(status)).toEqual({ code: "conflict", paths: [] });
});


describe("delivery landing", () => {
  const head = "a".repeat(40);
  const target = "b".repeat(40);

  it("recognises equal tips and a source with no commits ahead", () => {
    expect(deliveryLanding(card("ready_to_integrate"), policy, {
      headSha: head,
      targetSha: head,
      blockers: [],
    })).toMatchObject({ landed: true, basis: "same_tip", targetBranch: "main" });
    expect(deliveryLanding(card("ready_to_integrate"), policy, {
      headSha: head,
      targetSha: target,
      blockers: ["nothing_to_integrate"],
    })).toMatchObject({ landed: true, basis: "readiness", sourceSha: head });
  });

  it("does not claim a divergent source, a failed read or missing evidence", () => {
    expect(deliveryLanding(card("ready_to_integrate"), policy, {
      headSha: head,
      targetSha: target,
      blockers: [],
    }).landed).toBe(false);
    const bare = card("ready_to_integrate");
    delete bare.metadata?.delivery;
    expect(deliveryLanding(bare, policy, undefined).landed).toBe(false);
    expect(deliveryLanding(bare, undefined, {
      headSha: head,
      targetSha: head,
      blockers: [],
    }).landed).toBe(false);
  });

  it("uses recorded integration evidence bound to the current source and target", () => {
    const closed = card("closed", {
      integration: {
        mode: "direct_merge",
        state: "integrated",
        targetBranch: "main",
        sourceSha: head,
        resultingSha: target,
      },
    });
    expect(deliveryLanding(closed, policy, undefined)).toMatchObject({
      landed: true,
      basis: "recorded",
      sourceSha: head,
    });
    expect(deliveryLanding(closed, { ...policy, policy: { ...policy.policy!, targetBranch: "release" } }, undefined).landed)
      .toBe(false);
  });

  it("permits the guarded close only with a current CHECK and recorded integration", () => {
    const status = {
      headSha: head,
      targetSha: target,
      check: { sha: head, result: "OK" as const },
      blockers: ["nothing_to_integrate"],
      requirements: { integration: true, verification: true, review: false },
      integration: {
        mode: "direct_merge" as const,
        state: "integrated" as const,
        targetBranch: "main",
        sourceSha: head,
      },
    };
    expect(landedCloseBlock({ card: card("ready_to_integrate"), policy, readStatus: status })).toBeNull();
    expect(landedCloseBlock({
      card: card("ready_to_integrate"),
      policy,
      readStatus: { ...status, check: undefined, staleCheck: { sha: target, result: "OK" as const } },
    })).toEqual({
      key: "factory.deliveryStaleCheck",
      params: { record: target.slice(0, 7), source: head.slice(0, 7) },
    });
    expect(landedCloseBlock({
      card: card("ready_to_integrate"),
      policy,
      readStatus: { ...status, integration: undefined },
    })).toMatchObject({ key: "factory.deliveryLandedUnrecorded" });
    expect(landedCloseBlock({
      card: card("ready_to_integrate"),
      policy,
      readStatus: { ...status, blockers: ["nothing_to_integrate", "worktree_dirty"] },
    })?.fallback).toBeTruthy();
  });
});
