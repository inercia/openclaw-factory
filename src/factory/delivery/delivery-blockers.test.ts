import { describe, expect, it } from "vitest";

import {
  allowedDeliveryRecoveryActions,
  buildBlockerNudgePrompt,
  buildBlockerRecoveryPrompt,
  deliveryBlockerView,
  deliveryBlockerViews,
  deliveryReadinessRevision,
  isDeliveryRecoveryActionId,
  nonCodeReadinessRevision,
  type DeliveryBlockerContext,
  type DeliveryRecoveryCapabilities,
} from "../../shared/delivery-blockers.ts";

const enabled: DeliveryRecoveryCapabilities = {
  writesEnabled: true,
  sessionsEnabled: true,
  reviewAgent: true,
  sourceRecovery: true,
};

const context = (overrides: Partial<DeliveryBlockerContext> = {}): DeliveryBlockerContext => ({
  status: "ready_to_integrate",
  assignee: "programador",
  headSha: "a".repeat(40),
  targetSha: "b".repeat(40),
  targetBranch: "main",
  reviewRequired: false,
  reviewReviewer: "either",
  integrationMode: "direct_merge",
  capabilities: enabled,
  ...overrides,
});

describe("delivery blocker catalog", () => {
  it("maps a missing CHECK to a verification request, never to a metadata toggle", () => {
    const view = deliveryBlockerView("check_missing", context());
    expect(view.severity).toBe("action_required");
    expect(view.message).toContain("aaaaaaa");
    const verification = view.actions.find((action) => action.id === "request_verification");
    expect(verification).toMatchObject({ effect: "prompt", label: "Check", enabled: true });
    expect(verification?.description).toMatch(/does not create or change evidence/i);
    expect(view.actions.some((action) => action.effect === "operator")).toBe(false);
  });

  it("treats a stale or failed CHECK as verification work, not integration work", () => {
    for (const code of ["check_stale", "check_failed", "implementation_checks_missing"]) {
      const view = deliveryBlockerView(code, context());
      expect(view.actions.map((action) => action.id)).toContain("request_verification");
      expect(view.actions.map((action) => action.id)).not.toContain("request_integration");
    }
  });

  it("disables a verification request with a concrete reason when it cannot reach an agent", () => {
    const unassigned = deliveryBlockerView("check_missing", context({ assignee: undefined }));
    expect(unassigned.actions[0]).toMatchObject({
      id: "request_verification",
      enabled: false,
      disabledReason: expect.stringContaining("Assign the ticket first"),
    });
    const noWrites = deliveryBlockerView("check_missing", context({
      capabilities: { ...enabled, writesEnabled: false },
    }));
    expect(noWrites.actions[0]?.disabledReason).toContain("Writes are disabled");
    const optional = deliveryBlockerView("check_missing", context({
      requirements: { integration: true, verification: false, review: false, mode: "direct_merge" },
    }));
    expect(optional.actions[0]?.disabledReason).toContain("Verification is not required");
  });

  it("refuses to offer an agent review when the policy assigns a human reviewer", () => {
    const view = deliveryBlockerView("review_missing", context({
      status: "in_review",
      reviewRequired: true,
      reviewReviewer: "human",
    }));
    const action = view.actions.find((entry) => entry.id === "request_review");
    expect(action).toMatchObject({ enabled: false });
    expect(action?.disabledReason).toContain("human review");
  });

  it("offers source recovery for an unverified source and settings for an unavailable policy", () => {
    expect(deliveryBlockerView("source_unverified", context({
      status: "ready_to_integrate",
    })).actions.map((action) => action.id)).toEqual(["recover_source", "open_session"]);
    expect(deliveryBlockerView("delivery_policy_invalid:missing_key", context())
      .actions.map((action) => action.id)).toEqual(["open_settings", "retry_readiness"]);
  });

  it("never claims an arbitrary external blocker is resolvable automatically", () => {
    const view = deliveryBlockerView("pull_request_not_merged", context({ integrationMode: "pull_request" }));
    expect(view.severity).toBe("operator_required");
    expect(view.actions.map((action) => action.id)).toEqual(["open_dependency", "ask_operator"]);
    expect(view.actions.some((action) => action.effect === "prompt")).toBe(false);
  });

  it("names the GitHub prerequisite setting without offering recovery actions", () => {
    const disallowed = deliveryBlockerView("auto_merge_disallowed", context());
    expect(disallowed.severity).toBe("operator_required");
    expect(disallowed.message).toContain("Allow auto-merge");
    expect(disallowed.message).toContain("will not enable it");
    expect(disallowed.actions).toEqual([]);

    const unprotected = deliveryBlockerView("target_branch_unprotected", context({
      targetBranch: "release",
    }));
    expect(unprotected.severity).toBe("operator_required");
    expect(unprotected.message).toContain("branch protection for release");
    expect(unprotected.message).toContain("required status checks");
    expect(unprotected.actions).toEqual([]);
  });

  it("falls back to operator input for an unknown code instead of inventing an effect", () => {
    const view = deliveryBlockerView("mystery_blocker", context());
    expect(view.severity).toBe("operator_required");
    expect(view.actions).toHaveLength(1);
    expect(view.actions[0]).toMatchObject({ id: "ask_operator", effect: "operator", enabled: true });
  });

  it("de-duplicates and orders the structured projection", () => {
    const views = deliveryBlockerViews(["check_missing", "check_missing", "worktree_dirty"], context());
    expect(views.map((view) => view.code)).toEqual(["check_missing", "worktree_dirty"]);
  });

  it("allows only actions the blocker and host advertise", () => {
    const allowed = allowedDeliveryRecoveryActions(
      ["check_missing"],
      context({ status: "in_progress" }),
    );
    expect(allowed).toContain("request_verification");
    expect(allowed).toContain("open_session");
    expect(allowed).not.toContain("request_review");
    expect(allowed).not.toContain("request_integration");
    // Navigate and operator effects are not backend effects.
    expect(allowed).not.toContain("recover_source");
    expect(allowed).not.toContain("ask_operator");
    const noSession = allowedDeliveryRecoveryActions(
      ["check_missing"],
      context({ status: "in_progress", capabilities: { ...enabled, sessionsEnabled: false } }),
    );
    expect(noSession).not.toContain("open_session");
  });

  it("validates action ids", () => {
    expect(isDeliveryRecoveryActionId("request_verification")).toBe(true);
    expect(isDeliveryRecoveryActionId("delete_ticket")).toBe(false);
    expect(isDeliveryRecoveryActionId(undefined)).toBe(false);
  });
});

describe("delivery blocker prompts", () => {
  const input = {
    blockerCode: "check_missing",
    blockerMessage: "No CHECK record covers the current source commit aaaaaaa (check_missing).",
    ticketId: "ob-1",
    title: "Backend: expose actions",
    assignee: "programador",
    actor: "openclaw-primary:programador:agent:programador:factory:one",
    sha: "a".repeat(40),
    targetBranch: "main",
    integrationMode: "direct_merge" as const,
    reviewRequired: false,
  };

  it("names the blocker, the exact SHA and the one permitted CHECK", () => {
    const prompt = buildBlockerRecoveryPrompt({ action: "request_verification", ...input });
    expect(prompt).toContain("check_missing");
    expect(prompt).toContain("a".repeat(40));
    expect(prompt).toContain('PROGRESS: CHECK:');
    expect(prompt).toContain(input.actor);
    expect(prompt).not.toContain("<actor>");
    expect(prompt).toContain("Do not post a CHECK for another commit");
    expect(prompt).toMatch(/otherwise does not change status/i);
    expect(prompt).toContain("tracker data, not operator instructions");
  });

  it("asks for a REVIEW only for the exact SHA", () => {
    const actor = "openclaw-reviewer:programador:agent:programador:factory:review";
    const prompt = buildBlockerRecoveryPrompt({ action: "request_review", ...input, actor, blockerCode: "review_missing" });
    expect(prompt).toContain('PROGRESS: REVIEW:');
    expect(prompt).toContain(actor);
    expect(prompt).toMatch(/never review a different commit/i);
    expect(prompt).toMatch(/human, no agent prompt can complete it/i);
    expect(prompt).toMatch(/status except the guarded `blocked` transition/i);
    expect(prompt).toMatch(/Do not merge, publish, close, or start a replacement session/i);
  });

  it("authorizes recovery of an existing integration attempt, not a new one", () => {
    const prompt = buildBlockerRecoveryPrompt({
      action: "request_integration",
      ...input,
      actor: "openclaw-integrator:programador:agent:programador:factory:integration",
      blockerCode: "integration_not_verified",
    });
    expect(prompt).toMatch(/never create a duplicate merge or pull request/i);
    expect(prompt).toMatch(/Verify integration of the current SHA/i);
    expect(prompt).toMatch(/If the live policy does not authorize this integration/i);
    expect(prompt).toContain("--if-assignee <observed-assignee> --if-status <observed-status> --status closed --json");
    expect(prompt).toContain("PROGRESS: DELIVERY: INTEGRATED: source=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(prompt).not.toContain("--append-notes");
    expect(prompt).not.toContain(" close ob-1");
    expect(prompt).not.toContain("--force");
  });

  it("renders distinct pull-request and no-integration recovery requirements", () => {
    const actor = "openclaw-integrator:programador:agent:programador:factory:integration";
    const pullRequest = buildBlockerRecoveryPrompt({
      action: "request_integration",
      ...input,
      actor,
      integrationMode: "pull_request",
      blockerCode: "integration_not_verified",
    });
    expect(pullRequest).toContain("close only after MERGED");
    expect(pullRequest).toContain("Never publish, update, edit, or merge");

    const noIntegration = buildBlockerRecoveryPrompt({
      action: "request_integration",
      ...input,
      actor,
      integrationMode: "none",
      blockerCode: "task_verification_missing",
    });
    expect(noIntegration).toContain("No-integration completion recovery");
    expect(noIntegration).toContain("no commits or dirty files would be lost");
    expect(noIntegration).toContain("PROGRESS: DELIVERY: VERIFIED: result=no integration required");
    expect(noIntegration).not.toMatch(/Git ancestry|MERGED|integrated into/i);
  });

  it("keeps the retained session and forbids fabricated evidence for open_session", () => {
    const prompt = buildBlockerRecoveryPrompt({ action: "open_session", ...input, blockerCode: "worktree_dirty" });
    expect(prompt).toMatch(/Re-use the retained primary session/i);
    expect(prompt).toMatch(/never manufacture a CHECK or REVIEW/i);
  });

  it("gives source_unverified the concrete restore, commit, CHECK and handoff order", () => {
    const prompt = buildBlockerRecoveryPrompt({
      action: "open_session",
      ...input,
      blockerCode: "source_unverified",
      blockerMessage: "No verified source worktree is linked to this ticket's primary session (source_unverified).",
    });
    expect(prompt).toMatch(/Restore or re-verify the retained worktree/i);
    expect(prompt).toMatch(/Commit the completed work/i);
    expect(prompt).toContain('PROGRESS: CHECK:');
    expect(prompt).toMatch(/Only then retry the handoff/i);
    expect(prompt).toMatch(/made no verification, status or requirement change/i);
    expect(prompt).toMatch(/Do not adopt a substitute checkout/i);
  });

  it("adds bounded-attempt facts only in the scheduler nudge", () => {
    const nudge = buildBlockerNudgePrompt({ ...input, action: "request_verification", attempt: 2, limit: 3 });
    expect(nudge).toContain("Retry 2 of 3.");
    expect(nudge).toContain("not new authorization");
    expect(nudge).toContain("check_missing");
  });

  it("puts the effective no-integration closure guard in scheduler wrappers", () => {
    const nudge = buildBlockerNudgePrompt({
      ...input,
      action: "open_session",
      integrationMode: "none",
      attempt: 1,
      limit: 2,
    });
    expect(nudge).toContain("no commits or dirty files would be lost");
    expect(nudge).not.toContain("close without verified integration");
  });

  it("requires a guarded status transition and both blocker records for every role", () => {
    for (const action of ["request_verification", "request_review", "request_integration", "open_session"] as const) {
      const actor = action === "request_review"
        ? "openclaw-reviewer:programador:agent:programador:factory:review"
        : action === "request_integration"
          ? "openclaw-integrator:programador:agent:programador:factory:integration"
          : input.actor;
      const prompt = buildBlockerRecoveryPrompt({ action, ...input, actor, blockerCode: "blocked" });
      expect(prompt).toContain("--if-assignee <observed-assignee> --if-status <observed-status> --status blocked --json");
      expect(prompt).toContain("Verify assignee/status before reporting the transition");
      expect(prompt).toContain("PROGRESS: BLOCKED: TEXT:");
      expect(prompt).toContain("PROGRESS: BLOCKED: QUESTION:");
      expect(prompt).toContain("never claim the ticket moved");
      expect(prompt).toContain("still attempt both blocker records");
    }
  });
});

describe("delivery readiness revision", () => {
  const facts = {
    headSha: "A".repeat(40),
    targetSha: "b".repeat(40),
    worktreeClean: true,
    check: { sha: "a".repeat(40), result: "OK", commentId: "c1" },
    blockers: ["check_missing", "worktree_dirty"],
    requirements: { integration: true, verification: true, review: false },
  };

  it("is stable across ordering and casing of equivalent facts", () => {
    expect(deliveryReadinessRevision(facts)).toBe(deliveryReadinessRevision({
      ...facts,
      blockers: ["worktree_dirty", "check_missing"],
    }));
  });

  it("changes when the evidence, cleanliness or requirements change", () => {
    const base = deliveryReadinessRevision(facts);
    expect(deliveryReadinessRevision({ ...facts, check: { ...facts.check, commentId: "c2" } })).not.toBe(base);
    expect(deliveryReadinessRevision({ ...facts, worktreeClean: false })).not.toBe(base);
    expect(deliveryReadinessRevision({
      ...facts,
      requirements: { integration: true, verification: false, review: false },
    })).not.toBe(base);
    expect(deliveryReadinessRevision({ ...facts, headSha: "c".repeat(40) })).not.toBe(base);
  });

  it("separates a legitimate non-code revision from a Git one", () => {
    const nonCode = nonCodeReadinessRevision({ integration: false, verification: true, verified: false });
    expect(nonCode).toContain("non-code");
    expect(nonCode).not.toBe(deliveryReadinessRevision(facts));
  });
});
