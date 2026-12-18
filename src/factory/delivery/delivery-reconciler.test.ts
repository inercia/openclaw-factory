import { describe, expect, it } from "vitest";

import type { PullRequestObservation } from "./pull-request-observation.ts";
import {
  decideDeliveryReconciler,
  resolveReconcilerEffectiveReview,
  type ReconcilerFacts,
  type ReconcilerReview,
} from "./delivery-reconciler.ts";

const SHA = "a".repeat(40);
const OLD_SHA = "b".repeat(40);

function review(input: Partial<ReconcilerReview> = {}): ReconcilerReview {
  return {
    sha: SHA,
    result: "OK",
    text: "reviewed",
    commentId: "review-1",
    ...input,
  };
}

function facts(input: Partial<ReconcilerFacts> = {}): ReconcilerFacts {
  return {
    status: "in_review",
    headSha: SHA,
    reviewer: "agent",
    reviewRound: 1,
    reviewMaxRounds: 5,
    readinessBlockers: [],
    handoff: "staged",
    integrationTrigger: "automatic",
    ...input,
  };
}

describe("resolveReconcilerEffectiveReview", () => {
  it("ignores older-SHA decisions", () => {
    expect(resolveReconcilerEffectiveReview(facts({
      agentReview: review({ sha: OLD_SHA, result: "FAILED" }),
      humanReview: review({ sha: OLD_SHA, result: "FAILED", commentId: "human-old" }),
    }))).toBeUndefined();
  });

  it.each([
    ["human FAILED wins over agent OK", facts({ agentReview: review(), humanReview: review({ result: "FAILED", commentId: "human" }) }), "FAILED", "human"],
    ["human override wins over agent FAILED", facts({ reviewer: "both", agentReview: review({ result: "FAILED" }), humanReview: review({ override: true, commentId: "human" }) }), "OK", "human_override"],
    ["human approval satisfies human mode", facts({ reviewer: "human", humanReview: review({ commentId: "human" }) }), "OK", "human"],
    ["agent approval satisfies agent mode", facts({ agentReview: review() }), "OK", "agent"],
    ["both mode requires both approvals", facts({ reviewer: "both", agentReview: review(), humanReview: review({ commentId: "human" }) }), "OK", "human"],
  ] as const)("%s", (_name, input, result, source) => {
    expect(resolveReconcilerEffectiveReview(input)).toMatchObject({ result, source });
  });

  it("does not treat one source as both-review approval", () => {
    expect(resolveReconcilerEffectiveReview(facts({ reviewer: "both", agentReview: review() }))).toBeUndefined();
    expect(resolveReconcilerEffectiveReview(facts({ reviewer: "both", humanReview: review({ commentId: "human" }) }))).toBeUndefined();
  });
});

describe("decideDeliveryReconciler", () => {
  it.each([
    ["agent mode", facts({ agentReview: undefined }), "dispatch", "review"],
    ["both mode without agent review", facts({ reviewer: "both" }), "dispatch", "review"],
    ["human mode", facts({ reviewer: "human" }), "wait", "review_human_pending"],
    ["both mode after agent OK", facts({ reviewer: "both", agentReview: review() }), "wait", "review_human_pending"],
  ] as const)("handles an absent effective decision for %s", (_name, input, action, detail) => {
    const decision = decideDeliveryReconciler(input);
    expect(decision.action).toBe(action);
    expect(decision.action === "dispatch" ? decision.phase : decision.action === "wait" ? decision.code : "").toBe(detail);
  });

  it("preserves exact rejection evidence for correction", () => {
    const rejected = review({ result: "FAILED", text: "fix the parser", commentId: "agent-failed" });
    const decision = decideDeliveryReconciler(facts({ agentReview: rejected, reviewRound: 2 }));
    expect(decision).toEqual({
      action: "transition",
      status: "in_progress",
      reason: "the effective agent review requested changes in round 2",
      effectiveReview: { result: "FAILED", source: "agent", review: rejected },
    });
  });

  it("blocks at the failed-review round limit", () => {
    const decision = decideDeliveryReconciler(facts({
      reviewer: "human",
      humanReview: review({ result: "FAILED", text: "do not ship", commentId: "human-failed" }),
      reviewRound: 5,
      reviewMaxRounds: 5,
    }));
    expect(decision).toMatchObject({ action: "transition", status: "blocked" });
    expect(decision.reason).toContain("review round 5");
  });

  it.each([
    ["staged", "staged", { action: "transition", status: "ready_to_integrate" }],
    ["inline", "inline", { action: "dispatch", phase: "integration", role: "integrator" }],
  ] as const)("routes effective OK through %s handoff", (_name, handoff, expected) => {
    expect(decideDeliveryReconciler(facts({ agentReview: review(), handoff }))).toMatchObject(expected);
  });

  it("does not dispatch inline integration for an explicit trigger", () => {
    expect(decideDeliveryReconciler(facts({
      agentReview: review(),
      handoff: "inline",
      integrationTrigger: "explicit",
    }))).toMatchObject({ action: "wait", code: "integration_explicit" });
  });

  it.each(["inline", "staged"] as const)("publishes pull-request work from the primary before %s integration", (handoff) => {
    const input = facts({
      ...(handoff === "staged" ? { status: "ready_to_integrate" as const } : {}),
      agentReview: review(),
      handoff,
      integrationMode: "pull_request",
      hasPublicationBinding: false,
    });
    expect(decideDeliveryReconciler(input)).toMatchObject({
      action: "dispatch",
      phase: "publication",
      role: "primary",
    });
  });

  it.each(["inline", "staged"] as const)("dispatches %s integration only after publication is bound", (handoff) => {
    const input = facts({
      ...(handoff === "staged" ? { status: "ready_to_integrate" as const } : {}),
      agentReview: review(),
      handoff,
      integrationMode: "pull_request",
      hasPublicationBinding: true,
    });
    expect(decideDeliveryReconciler(input)).toMatchObject({
      action: "dispatch",
      phase: "integration",
      role: "integrator",
    });
  });

  it.each([
    ["human override", facts({
      reviewer: "both",
      agentReview: review({ result: "FAILED" }),
      humanReview: review({ override: true, commentId: "human" }),
    }), "ready_to_integrate"],
    ["human rejection over agent approval", facts({
      reviewer: "agent",
      agentReview: review(),
      humanReview: review({ result: "FAILED", commentId: "human" }),
    }), "in_progress"],
  ] as const)("applies %s precedence", (_name, input, status) => {
    expect(decideDeliveryReconciler(input)).toMatchObject({ action: "transition", status });
  });

  it.each(["worktree_dirty", "check_missing", "check_source_stale", "policy_unavailable"])(
    "does not waive readiness blocker %s",
    (blocker) => {
      expect(decideDeliveryReconciler(facts({
        agentReview: review(),
        readinessBlockers: [blocker],
      }))).toMatchObject({ action: "wait", code: "readiness_blocked", blockers: [blocker] });
    },
  );

  it("waits for a blocked agent-review dispatch", () => {
    expect(decideDeliveryReconciler(facts({
      readinessBlockers: ["review_missing", "reviewer_session_active"],
    }))).toMatchObject({ action: "wait", code: "readiness_blocked" });
  });

  it("requires confirmation for a pre-activation approval only", () => {
    const approval = review({ createdAt: "2026-01-01T00:00:00.000Z" });
    expect(decideDeliveryReconciler(facts({
      agentReview: approval,
      activation: { activatedAt: "2026-01-02T00:00:00.000Z" },
    }))).toMatchObject({ action: "wait", code: "approval_pending_confirmation" });

    expect(decideDeliveryReconciler(facts({
      agentReview: approval,
      activation: { activatedAt: "2026-01-02T00:00:00.000Z" },
      confirmations: [{ commentId: approval.commentId, sha: SHA }],
    }))).toMatchObject({ action: "transition", status: "ready_to_integrate" });
  });

  it("does not require confirmation for pre-activation rejection", () => {
    expect(decideDeliveryReconciler(facts({
      agentReview: review({ result: "FAILED", createdAt: "2026-01-01T00:00:00.000Z" }),
      activation: { activatedAt: "2026-01-02T00:00:00.000Z" },
    }))).toMatchObject({ action: "transition", status: "in_progress" });
  });

  it("dispatches ready_to_integrate only under automatic policy", () => {
    expect(decideDeliveryReconciler(facts({ status: "ready_to_integrate" }))).toMatchObject({
      action: "dispatch", phase: "integration", role: "integrator",
    });
    expect(decideDeliveryReconciler(facts({
      status: "ready_to_integrate",
      integrationTrigger: "explicit",
    }))).toMatchObject({ action: "wait", code: "integration_explicit" });
  });

  it("represents a reconcile-only integration blocker without waiving safety blockers", () => {
    expect(decideDeliveryReconciler(facts({
      status: "ready_to_integrate",
      readinessBlockers: ["nothing_to_integrate"],
    }))).toMatchObject({ action: "dispatch", phase: "integration", reconcileOnly: true });

    expect(decideDeliveryReconciler(facts({
      status: "ready_to_integrate",
      readinessBlockers: ["nothing_to_integrate", "target_advanced"],
    }))).toMatchObject({ action: "wait", code: "readiness_blocked", blockers: ["target_advanced"] });
  });
});

function observation(input: Partial<PullRequestObservation> = {}): PullRequestObservation {
  return {
    url: "https://github.com/inercia/openclaw-factory/pull/42",
    number: 42,
    repository: "inercia/openclaw-factory",
    base: "main",
    head: "openclaw/fix",
    headSha: SHA,
    state: "open",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    reviews: [],
    threads: [],
    checks: [{ name: "test", state: "COMPLETED", conclusion: "SUCCESS", url: null }],
    mergeCommitSha: null,
    observedAt: "2026-12-09T12:00:00.000Z",
    ...input,
  };
}

function pullRequestFacts(input: Partial<ReconcilerFacts> = {}): ReconcilerFacts {
  return facts({
    status: "ready_to_integrate",
    integrationMode: "pull_request",
    hasPublicationBinding: true,
    publicationHeadSha: SHA,
    pullRequestObservation: { ok: true, observation: observation(), revision: "pr-1" },
    reviewRequired: true,
    ...input,
  });
}

describe("decideDeliveryReconciler pull-request observations", () => {
  it("accepts a republished head when the primary CHECK covers it", () => {
    expect(decideDeliveryReconciler(pullRequestFacts({
      publicationHeadSha: SHA,
      publicationHeadCovered: true,
      readinessBlockers: ["nothing_to_integrate"],
      pullRequestObservation: {
        ok: true,
        revision: "pr-republished",
        observation: observation({ headSha: SHA }),
      },
    }))).not.toMatchObject({ action: "wait", code: "publication_head_changed" });
  });

  it("waits with a clear publication reason when a new head lacks CHECK coverage", () => {
    expect(decideDeliveryReconciler(pullRequestFacts({
      publicationHeadSha: SHA,
      publicationHeadCovered: false,
      pullRequestObservation: {
        ok: true,
        revision: "pr-republished",
        observation: observation({ headSha: OLD_SHA }),
      },
    }))).toMatchObject({
      action: "wait",
      code: "publication_head_changed",
      reason: "published head changed; reconcile publication",
    });
  });

  it.each([
    ["provider unavailable", { pullRequestObservation: { ok: false, kind: "unavailable" as const } }, { action: "wait", code: "provider_unavailable" }],
    ["provider rate limited", { pullRequestObservation: { ok: false, kind: "rate_limited" as const, retryAfterSeconds: 60 } }, { action: "wait", code: "provider_unavailable" }],
    ["changed published head", {
      publicationHeadCovered: false,
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({ headSha: OLD_SHA }) },
    }, { action: "wait", code: "publication_head_changed" }],
    ["merged pull request", {
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({ state: "merged", mergeCommitSha: "c".repeat(40) }) },
    }, { action: "dispatch", phase: "integration", role: "integrator", reconcileOnly: true }],
    ["closed unmerged pull request", {
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({ state: "closed" }) },
    }, { action: "transition", status: "blocked", blocker: "pull_request_closed_unmerged" }],
    ["draft pull request", {
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({ isDraft: true }) },
    }, { action: "wait", code: "draft" }],
    ["pending checks", {
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        checks: [{ name: "test", state: "PENDING", conclusion: null, url: null }],
      }) },
    }, { action: "wait", code: "checks_pending" }],
    ["required review", {
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({ reviewDecision: "REVIEW_REQUIRED" }) },
    }, { action: "wait", code: "review_required" }],
    ["merge-ready manual pull request", {}, { action: "wait", code: "merge_ready", reason: "merge-ready, action required" }],
  ] satisfies readonly [string, Partial<ReconcilerFacts>, object][])("decides %s", (_name, input, expected) => {
    expect(decideDeliveryReconciler(pullRequestFacts(input))).toMatchObject(expected);
  });

  it("waits with automatic-merge prerequisite blockers", () => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      pullRequestMerge: "automatic",
      readinessBlockers: ["auto_merge_disallowed", "target_branch_unprotected"],
      pullRequestObservation: {
        ok: true,
        revision: "pr-pending",
        observation: observation({
          checks: [{ name: "test", state: "PENDING", conclusion: null, url: null }],
        }),
      },
    }));
    expect(decision).toMatchObject({
      action: "wait",
      code: "readiness_blocked",
      blockers: ["auto_merge_disallowed", "target_branch_unprotected"],
    });
  });

  it("waits for GitHub after automatic merge is enabled", () => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      pullRequestMerge: "automatic",
      pullRequestObservation: {
        ok: true,
        revision: "pr-2",
        observation: observation({
          autoMerge: { enabledAt: "2026-12-09T12:00:00.000Z", mergeMethod: "SQUASH" },
        }),
      },
    }));
    expect(decision).toMatchObject({
      action: "wait",
      code: "auto_merge_enabled",
      reason: "auto-merge enabled, waiting for GitHub",
    });
  });

  it("waits for automatic merge to be enabled on the pull request", () => {
    expect(decideDeliveryReconciler(pullRequestFacts({ pullRequestMerge: "automatic" }))).toMatchObject({
      action: "wait",
      code: "auto_merge_enable_required",
      reason: "enable auto-merge on the pull request",
    });
  });

  it.each(["enabled", "unknown"] as const)(
    "does not recommend GitHub auto-merge when native Auto-merge is %s",
    (nativeAutoMerge) => {
      expect(decideDeliveryReconciler(pullRequestFacts({
        pullRequestMerge: "automatic",
        nativeAutoMerge,
      }))).toMatchObject({
        action: "wait",
        code: "delegated_to_native_auto_merge",
      });
    },
  );

  it.each(["absent", "disabled"] as const)(
    "preserves GitHub auto-merge guidance when native Auto-merge is %s",
    (nativeAutoMerge) => {
      expect(decideDeliveryReconciler(pullRequestFacts({
        pullRequestMerge: "automatic",
        nativeAutoMerge,
      }))).toMatchObject({
        action: "wait",
        code: "auto_merge_enable_required",
      });
    },
  );

  it.each(["FAILURE", "ERROR"])("dispatches investigation for a required check with %s", (conclusion) => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        checks: [{ name: "test", state: "COMPLETED", conclusion, url: null }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "dispatch", phase: "pr_checks_failed", role: "primary" });
  });

  it.each(["enabled", "unknown"] as const)("delegates failed-check correction when native Auto-fix is %s", (nativeAutoFix) => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      nativeAutoFix,
      pullRequestObservation: { ok: true, revision: "pr-delegated", observation: observation({
        checks: [{ name: "test", state: "COMPLETED", conclusion: "FAILURE", url: null }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "wait", code: "delegated_to_native_auto_fix" });
  });

  it.each(["absent", "disabled"] as const)("preserves failed-check correction when native Auto-fix is %s", (nativeAutoFix) => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      nativeAutoFix,
      pullRequestObservation: { ok: true, revision: "pr-owned", observation: observation({
        checks: [{ name: "test", state: "COMPLETED", conclusion: "FAILURE", url: null }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "dispatch", phase: "pr_checks_failed" });
  });

  it("dispatches no stale handled aggregate changes-requested review", () => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      handledReviewIds: ["review-old"],
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "review-old",
          author: "maintainer",
          authorAssociation: "MEMBER",
          state: "CHANGES_REQUESTED",
          commitId: OLD_SHA,
          submittedAt: "2026-12-08T12:00:00.000Z",
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "wait", code: "pull_request_pending" });
    expect(decision).not.toMatchObject({ phase: "pr_changes" });
  });

  it.each(["OWNER", "MEMBER", "COLLABORATOR"])("dispatches changes from a trusted %s review", (authorAssociation) => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "review-current",
          author: "trusted",
          authorAssociation,
          state: "CHANGES_REQUESTED",
          commitId: SHA,
          submittedAt: "2026-12-09T12:00:00.000Z",
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "dispatch", phase: "pr_changes", reviewIds: ["review-current"] });
  });

  it.each(["enabled", "unknown"] as const)("delegates review feedback when native Auto-fix is %s", (nativeAutoFix) => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      nativeAutoFix,
      pullRequestObservation: { ok: true, revision: "pr-delegated", observation: observation({
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "review-current", author: "trusted", authorAssociation: "MEMBER",
          state: "CHANGES_REQUESTED", commitId: SHA, submittedAt: "2026-12-09T12:00:00.000Z",
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "wait", code: "delegated_to_native_auto_fix" });
  });

  it.each(["absent", "disabled"] as const)("preserves review correction when native Auto-fix is %s", (nativeAutoFix) => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      nativeAutoFix,
      pullRequestObservation: { ok: true, revision: "pr-owned", observation: observation({
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "review-current", author: "trusted", authorAssociation: "MEMBER",
          state: "CHANGES_REQUESTED", commitId: SHA, submittedAt: "2026-12-09T12:00:00.000Z",
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "dispatch", phase: "pr_changes" });
  });

  it("shows but does not dispatch an untrusted author", () => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "untrusted-review",
          author: "external-bot[bot]",
          authorAssociation: "NONE",
          state: "CHANGES_REQUESTED",
          commitId: SHA,
          submittedAt: "2026-12-09T12:00:00.000Z",
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "wait", ignoredReviewIds: ["untrusted-review"] });
    expect(decision).not.toMatchObject({ phase: "pr_changes" });
  });

  it("dispatches an allowlisted bot", () => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      githubBotAllowlist: ["external-bot[bot]"],
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "bot-review",
          author: "External-Bot[bot]",
          authorAssociation: "NONE",
          state: "CHANGES_REQUESTED",
          commitId: SHA,
          submittedAt: "2026-12-09T12:00:00.000Z",
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "dispatch", phase: "pr_changes", reviewIds: ["bot-review"] });
  });

  it("dispatches unhandled trusted threads alongside reviews", () => {
    const decision = decideDeliveryReconciler(pullRequestFacts({
      handledThreadIds: ["handled-thread"],
      pullRequestObservation: { ok: true, revision: "pr-2", observation: observation({
        threads: [{
          id: "thread-new",
          isResolved: false,
          isOutdated: false,
          path: "src/example.ts",
          author: "maintainer",
          firstComment: {
            author: "maintainer",
            authorAssociation: "COLLABORATOR",
            body: "fix this",
            createdAt: "2026-12-09T12:00:00.000Z",
            url: null,
          },
        }, {
          id: "handled-thread",
          isResolved: false,
          isOutdated: false,
          path: null,
          author: "maintainer",
          firstComment: null,
        }],
      }) },
    }));
    expect(decision).toMatchObject({ action: "dispatch", phase: "pr_changes", threadIds: ["thread-new"] });
  });
});
