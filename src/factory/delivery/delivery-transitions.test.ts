import { describe, expect, it } from "vitest";

import {
  parseDeliveryEvidence,
  type DeliveryEvidence,
  type DeliveryEvidenceState,
} from "./delivery-evidence.ts";
import {
  deliveryPolicyRevision,
  resolveDeliveryRequirements,
  readDeliveryRequirementOverrides,
  type DeliveryPolicy,
  type DeliveryPolicyState,
} from "./delivery-policy.ts";
import {
  decideDeliveryTransition,
  deliveryEvidenceRevision,
  deliveryWorkKind,
} from "./delivery-transitions.ts";

const HEAD = "a".repeat(40);
const OTHER = "c".repeat(40);
const MERGE = "b".repeat(40);

function policy(reviewRequired: boolean, independent = false): DeliveryPolicy {
  return {
    schemaVersion: 1,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: reviewRequired, reviewer: "either", independent },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
  };
}

function state(value: DeliveryPolicy): DeliveryPolicyState {
  return {
    status: "initialized",
    policy: value,
    revision: deliveryPolicyRevision(value),
    storedRevision: deliveryPolicyRevision(value),
    defaultsApplied: [],
    unknownKeys: [],
  };
}

function evidence(overrides: Partial<DeliveryEvidence> = {}): DeliveryEvidence {
  return {
    schemaVersion: 1,
    repository: { id: "git:example/repo" },
    target: { branch: "main" },
    primarySession: {
      session: { sessionKey: "agent:programador:primary" },
      linkedAt: "2026-11-22T00:00:00Z",
    },
    roleSessions: [],
    implementation: {
      run: { runId: "run-1" },
      headSha: HEAD,
      checks: [{ name: "npm test", status: "passed" }],
      limitations: [],
    },
    ...overrides,
  };
}

const integrated: Partial<DeliveryEvidence> = {
  integration: {
    mode: "direct_merge",
    state: "integrated",
    targetBranch: "main",
    sourceSha: HEAD,
    resultingSha: MERGE,
  },
};

function valid(value: DeliveryEvidence): DeliveryEvidenceState {
  const parsed = parseDeliveryEvidence(value);
  if (parsed.status !== "valid") throw new Error(JSON.stringify(parsed));
  return parsed;
}

const base = { isContainer: false, openChildren: 0 } as const;

describe("delivery transitions", () => {
  it("hands off to ready_to_integrate when review is off", () => {
    const decision = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(evidence()),
      from: "in_progress",
      to: "ready_to_integrate",
    });
    expect(decision.allowed).toBe(true);
  });

  it("removes the staged wait for inline handoff but preserves existing waits", () => {
    const policyState = state({
      ...policy(false),
      integration: { execution: "linked_session_prompt", trigger: "explicit", handoff: "inline" },
    });
    expect(decideDeliveryTransition({
      ...base,
      policyState,
      evidenceState: valid(evidence()),
      from: "in_progress",
      to: "ready_to_integrate",
    })).toMatchObject({ allowed: false, blockers: ["inline_handoff_has_no_wait"] });
    expect(decideDeliveryTransition({
      ...base,
      policyState,
      evidenceState: valid(evidence(integrated)),
      from: "ready_to_integrate",
      to: "closed",
    }).allowed).toBe(true);
  });

  it("refuses in_review when review is off", () => {
    const decision = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(evidence()),
      from: "in_progress",
      to: "in_review",
    });
    expect(decision).toMatchObject({ allowed: false, code: "review_not_required" });
  });

  it("enters in_review with evidence when review is required", () => {
    const decision = decideDeliveryTransition({
      ...base,
      policyState: state(policy(true)),
      evidenceState: valid(evidence()),
      from: "in_progress",
      to: "in_review",
    });
    expect(decision.allowed).toBe(true);
  });

  it("refuses a handoff without implementation evidence or checks", () => {
    const missing = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: { status: "absent" },
      from: "in_progress",
      to: "ready_to_integrate",
    });
    expect(missing).toMatchObject({ allowed: false, code: "not_ready" });
    const noChecks = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(
        evidence({
          implementation: {
            run: { runId: "run-1" },
            headSha: HEAD,
            checks: [],
            limitations: [],
          },
        }),
      ),
      from: "in_progress",
      to: "ready_to_integrate",
    });
    expect(noChecks).toMatchObject({ allowed: false });
    expect(noChecks.blockers).toContain("implementation_checks_missing");
  });

  it("requires approval of the current SHA before ready_to_integrate", () => {
    const review = (sha: string, status: "approved" | "changes_requested" = "approved") =>
      valid(
        evidence({
          review: {
            status,
            reviewerKind: "human",
            independent: true,
            reviewedSha: sha,
            reviewerIdentity: "human-reviewer",
          },
        }),
      );
    const input = {
      ...base,
      policyState: state(policy(true)),
      from: "in_review",
      to: "ready_to_integrate",
    };
    expect(decideDeliveryTransition({ ...input, evidenceState: review(HEAD) }).allowed).toBe(true);
    expect(decideDeliveryTransition({ ...input, evidenceState: review(OTHER) }).blockers).toContain(
      "review_sha_stale",
    );
    expect(
      decideDeliveryTransition({ ...input, evidenceState: review(HEAD, "changes_requested") })
        .blockers,
    ).toContain("review_not_approved");
    expect(
      decideDeliveryTransition({ ...input, evidenceState: valid(evidence()) }).blockers,
    ).toContain("review_missing");
  });

  it("does not auto-approve a required non-independent review", () => {
    const decision = decideDeliveryTransition({
      ...base,
      policyState: state(policy(true, false)),
      evidenceState: valid(evidence({ review: { status: "pending", reviewerKind: "agent", independent: false } })),
      from: "in_review",
      to: "ready_to_integrate",
    });
    expect(decision.blockers).toContain("review_not_approved");
  });

  it("allows requested changes and failed integration to return to in_progress", () => {
    for (const from of ["in_review", "ready_to_integrate"]) {
      expect(
        decideDeliveryTransition({
          ...base,
          policyState: state(policy(true)),
          evidenceState: valid(evidence()),
          from,
          to: "in_progress",
        }).allowed,
      ).toBe(true);
    }
  });

  it("refuses closure without verified integration", () => {
    const decision = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(evidence()),
      from: "ready_to_integrate",
      to: "closed",
    });
    expect(decision).toMatchObject({ allowed: false, code: "not_ready" });
    expect(decision.blockers).toContain("integration_missing");
  });

  it("refuses closure after a failed integration and for a stale source SHA", () => {
    const failed = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(
        evidence({
          integration: {
            mode: "direct_merge",
            state: "failed",
            targetBranch: "main",
            sourceSha: HEAD,
            failure: "conflict",
          },
        }),
      ),
      from: "ready_to_integrate",
      to: "closed",
    });
    expect(failed.allowed).toBe(false);
    const stale = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(
        evidence({
          integration: { ...integrated.integration!, sourceSha: OTHER },
        }),
      ),
      from: "ready_to_integrate",
      to: "closed",
    });
    expect(stale.blockers).toContain("integration_source_sha_stale");
  });

  it("closes code work only with verified integration", () => {
    const decision = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(evidence(integrated)),
      from: "ready_to_integrate",
      to: "closed",
    });
    expect(decision.allowed).toBe(true);
  });

  it("allows verified inline closure in the active phase and never closes on approval alone", () => {
    const withoutReview = state({
      ...policy(false),
      integration: { execution: "linked_session_prompt", trigger: "explicit", handoff: "inline" },
    });
    expect(decideDeliveryTransition({
      ...base,
      policyState: withoutReview,
      evidenceState: valid(evidence(integrated)),
      from: "in_progress",
      to: "closed",
    }).allowed).toBe(true);

    const withReview = state({
      ...policy(true),
      integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "inline" },
    });
    const approvedReview = {
      status: "approved" as const,
      reviewerKind: "human" as const,
      independent: true,
      reviewedSha: HEAD,
      reviewerIdentity: "human",
    };
    expect(decideDeliveryTransition({
      ...base,
      policyState: withReview,
      evidenceState: valid(evidence({ review: approvedReview })),
      from: "in_review",
      to: "closed",
    })).toMatchObject({ allowed: false });
    expect(decideDeliveryTransition({
      ...base,
      policyState: withReview,
      evidenceState: valid(evidence({ ...integrated, review: approvedReview })),
      from: "in_review",
      to: "closed",
    }).allowed).toBe(true);
  });

  it("closes non-code work on explicit rationale and verification, never a merge", () => {
    const nonCode = evidence({
      implementation: undefined,
      nonCode: { rationale: "Documentation only", verification: "Reviewed rendered doc" },
    });
    const state_ = valid(nonCode);
    expect(deliveryWorkKind(false, nonCode)).toBe("non_code");
    expect(
      decideDeliveryTransition({
        ...base,
        policyState: state(policy(false)),
        evidenceState: state_,
        from: "in_progress",
        to: "closed",
      }).allowed,
    ).toBe(true);
    // A rationale cannot stand in for a merge once a SHA exists.
    expect(deliveryWorkKind(false, evidence({ nonCode: nonCode.nonCode! }))).toBe("code");
  });

  it("closes no-checkout work with task CHECK evidence and refuses unverified closure", () => {
    const requirements = {
      integration: false,
      verification: true,
      review: false,
      mode: "none" as const,
    };
    const close = {
      ...base,
      policyState: state(policy(false)),
      evidenceState: { status: "absent" } as const,
      from: "in_progress",
      to: "closed",
      requirements,
      integrationChoice: "none" as const,
    };
    expect(decideDeliveryTransition({ ...close, taskVerification: true })).toMatchObject({ allowed: true });
    expect(decideDeliveryTransition(close)).toMatchObject({
      allowed: false,
      blockers: ["task_verification_missing"],
    });
    expect(decideDeliveryTransition({ ...close, from: "in_progress", to: "in_review", taskVerification: true }))
      .toMatchObject({ allowed: false, blockers: ["review_not_required"] });
  });

  it("treats a none override as non-code and refuses lost work", () => {
    const nonCode = evidence({
      implementation: undefined,
      integrationMode: "none",
      integrationOverride: "none",
      nonCode: { rationale: "Decision record", verification: "Checked by the operator" },
    });
    const safe = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(nonCode),
      from: "in_progress",
      to: "closed",
      integrationChoice: "none",
    });
    expect(safe.allowed).toBe(true);
    const unsafe = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: valid(nonCode),
      from: "in_progress",
      to: "closed",
      integrationChoice: "none",
      noneLostItems: ["commit abc123 unmerged work", "file M src/example.ts"],
    });
    expect(unsafe).toMatchObject({ allowed: false, blockers: ["none_would_lose_work"] });
    expect(unsafe.message).toContain("src/example.ts");
  });

  it("closes a container on its children alone and blocks open children", () => {
    const input = {
      policyState: state(policy(true)),
      evidenceState: { status: "absent" } as const,
      from: "in_progress",
      to: "closed",
      isContainer: true,
    };
    expect(decideDeliveryTransition({ ...input, openChildren: 0 }).allowed).toBe(true);
    expect(decideDeliveryTransition({ ...input, openChildren: 2 }).blockers).toContain(
      "open_children",
    );
  });

  it("fails closed for unavailable policy or unknown evidence", () => {
    for (const policyState of [
      { status: "uninitialized", deliveryKeys: [] } as DeliveryPolicyState,
      { status: "unsupported_version", schemaVersion: "2", diagnostics: [], deliveryKeys: [] } as DeliveryPolicyState,
    ]) {
      expect(
        decideDeliveryTransition({
          ...base,
          policyState,
          evidenceState: valid(evidence(integrated)),
          from: "in_progress",
          to: "closed",
        }),
      ).toMatchObject({ allowed: false, code: "policy_unavailable" });
    }
    expect(
      decideDeliveryTransition({
        ...base,
        policyState: state(policy(false)),
        evidenceState: parseDeliveryEvidence({ schemaVersion: 2 }),
        from: "in_progress",
        to: "closed",
      }),
    ).toMatchObject({ allowed: false, code: "evidence_unavailable" });
    expect(
      decideDeliveryTransition({
        ...base,
        policyState: state(policy(false)),
        evidenceState: parseDeliveryEvidence("{"),
        from: "in_progress",
        to: "ready_to_integrate",
      }),
    ).toMatchObject({ allowed: false, code: "evidence_unavailable" });
  });

  it("explains stale evidence and policy revisions without suggesting a retry", () => {
    const current = valid(evidence());
    const revision = deliveryEvidenceRevision(current);
    const staleEvidence = decideDeliveryTransition({
      ...base,
      policyState: state(policy(false)),
      evidenceState: current,
      from: "in_progress",
      to: "ready_to_integrate",
      expectedEvidenceRevision: "0000",
    });
    expect(staleEvidence).toMatchObject({ allowed: false, code: "evidence_stale" });
    expect(staleEvidence.allowed === false && staleEvidence.message).toMatch(/Re-read/);
    expect(
      decideDeliveryTransition({
        ...base,
        policyState: state(policy(false)),
        evidenceState: current,
        from: "in_progress",
        to: "ready_to_integrate",
        expectedEvidenceRevision: revision,
        expectedPolicyRevision: "stale",
      }),
    ).toMatchObject({ allowed: false, code: "policy_stale" });
    expect(
      decideDeliveryTransition({
        ...base,
        policyState: state(policy(false)),
        evidenceState: current,
        from: "in_progress",
        to: "ready_to_integrate",
        expectedEvidenceRevision: revision,
      }).allowed,
    ).toBe(true);
  });

  it("never reopens a closed ticket automatically", () => {
    expect(
      decideDeliveryTransition({
        ...base,
        policyState: state(policy(false)),
        evidenceState: valid(evidence(integrated)),
        from: "closed",
        to: "in_progress",
      }),
    ).toMatchObject({ allowed: false, code: "no_automatic_reopen" });
  });

  it("changes revision when evidence changes", () => {
    expect(deliveryEvidenceRevision({ status: "absent" })).toBe("absent");
    expect(deliveryEvidenceRevision(valid(evidence()))).not.toBe(
      deliveryEvidenceRevision(valid(evidence(integrated))),
    );
  });
});

describe("ticket delivery requirements", () => {
  it.each([
    [false, false], [true, false], [false, true], [true, true],
  ])("resolves verification=%s and integration=%s independently", (verification, integration) => {
    const requirements = resolveDeliveryRequirements(policy(true), {
      overrides: { requireVerification: verification, requireIntegration: integration },
      defaults: { requireVerification: !verification, requireIntegration: !integration },
    });
    expect(requirements).toMatchObject({ verification, integration, review: integration });
  });

  it("inherits board defaults, preserves legacy defaults, and diagnoses invalid metadata", () => {
    expect(resolveDeliveryRequirements(policy(false), {})).toMatchObject({ verification: true, integration: true });
    expect(resolveDeliveryRequirements(policy(false), {
      defaults: { requireVerification: false },
    })).toMatchObject({ verification: false, integration: true });
    expect(readDeliveryRequirementOverrides({ "factory.requireVerification": "false" }).diagnostic).toContain("boolean");
    expect(resolveDeliveryRequirements(policy(false), {
      choice: "none", overrides: { requireIntegration: true },
    }).diagnostic).toContain("conflicts");
  });

  it("closes a pod status task without Git, but not without a rationale or over unsafe code", () => {
    const configured = policy(true);
    const input = {
      ...base,
      policyState: state(configured),
      evidenceState: { status: "absent" as const },
      requirements: resolveDeliveryRequirements(configured, {
        overrides: { requireIntegration: false, requireVerification: false },
      }),
      from: "in_progress",
      to: "closed",
    };
    expect(decideDeliveryTransition(input)).toMatchObject({ blockers: ["completion_rationale_missing"] });
    const completed = { ...input, completionRationale: "Checked Pod X in cluster C" };
    expect(decideDeliveryTransition(completed).allowed).toBe(true);
    expect(decideDeliveryTransition({ ...completed, to: "in_review" }).allowed).toBe(false);
    expect(decideDeliveryTransition({ ...completed, noneLostItems: ["unintegrated commit"] }).allowed).toBe(false);

    const verifyOnly = {
      ...input, requirements: { ...input.requirements, verification: true },
    };
    expect(decideDeliveryTransition(verifyOnly)).toMatchObject({ blockers: ["task_verification_missing"] });
    expect(decideDeliveryTransition({ ...verifyOnly, taskVerification: true }).allowed).toBe(true);
  });
});
