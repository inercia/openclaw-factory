import { describe, expect, it } from "vitest";

import {
  addRoleSession,
  automaticSessionCleanupAllowed,
  bindPrimarySession,
  bindPublicationWorkspace,
  deliverySourceWorktree,
  evaluateDeliveryCompletion,
  parseDeliveryEvidence,
  primarySessionRetentionRequired,
  retainedDeliveryWorktrees,
  readDeliveryEvidenceMetadata,
  serializeDeliveryEvidence,
  type DeliveryEvidence,
} from "./delivery-evidence.ts";
import {
  deliveryPolicyRevision,
  type DeliveryPolicy,
  type DeliveryPolicyState,
} from "./delivery-policy.ts";

const HEAD = "a".repeat(40);
const MERGE = "b".repeat(40);

function policy(overrides: Partial<DeliveryPolicy> = {}): DeliveryPolicy {
  return {
    schemaVersion: 1,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
    ...overrides,
    ...(overrides.review ? { review: overrides.review } : {}),
    ...(overrides.cleanup ? { cleanup: overrides.cleanup } : {}),
    ...(overrides.integration ? { integration: overrides.integration } : {}),
  };
}

function state(value: DeliveryPolicy = policy()): DeliveryPolicyState {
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
    repository: { id: "git:github.com/inercia/openclaw-factory", root: "/srv/openclaw-factory" },
    target: { branch: "main" },
    worktree: {
      path: "/srv/openclaw/worktrees/example/ob-3i5.110.1",
      branch: "ticket/ob-3i5.110.1",
      verifiedAt: "2026-11-22T00:00:00Z",
    },
    primarySession: {
      session: { sessionKey: "agent:programador:dashboard:primary", agentId: "programador" },
      linkedAt: "2026-11-21T23:00:00Z",
      verifiedWorktree: "/srv/openclaw/worktrees/example/ob-3i5.110.1",
    },
    roleSessions: [],
    implementation: {
      run: { runId: "run-1", sessionKey: "agent:programador:dashboard:primary", agentId: "programador" },
      headSha: HEAD,
      checks: [{ name: "npm test", status: "passed", completedAt: "2026-11-22T00:30:00Z" }],
      limitations: [],
    },
    integration: {
      mode: "direct_merge",
      state: "integrated",
      targetBranch: "main",
      sourceSha: HEAD,
      resultingSha: MERGE,
      integratedAt: "2026-11-22T00:40:00Z",
    },
    ...overrides,
  };
}

function codeEvidence(): DeliveryEvidence {
  return evidence();
}

describe("delivery evidence schema", () => {
  it("parses a JSON metadata value and round-trips it", () => {
    const value = codeEvidence();
    const serialized = serializeDeliveryEvidence(value);
    const parsed = parseDeliveryEvidence(serialized);
    expect(parsed.status).toBe("valid");
    if (parsed.status !== "valid") return;
    expect(parsed.evidence).toMatchObject({
      repository: { id: value.repository.id },
      target: { branch: "main" },
      implementation: { headSha: HEAD },
      integration: { state: "integrated", sourceSha: HEAD, resultingSha: MERGE },
    });
  });

  it("accepts an object value and reports absence separately", () => {
    expect(parseDeliveryEvidence(undefined).status).toBe("absent");
    expect(parseDeliveryEvidence("   ").status).toBe("absent");
    expect(readDeliveryEvidenceMetadata({ openclawDelivery: codeEvidence() }).status).toBe("valid");
    expect(readDeliveryEvidenceMetadata({}).status).toBe("absent");
  });

  it("ignores legacy reviewRequests metadata without rejecting the evidence", () => {
    const parsed = parseDeliveryEvidence({
      ...codeEvidence(),
      reviewRequests: "legacy value is not validated",
    });
    expect(parsed.status).toBe("valid");
    if (parsed.status !== "valid") return;
    expect(parsed.evidence).not.toHaveProperty("reviewRequests");
    expect(serializeDeliveryEvidence(parsed.evidence, parsed.raw)).not.toContain("reviewRequests");
  });

  it("round-trips operator override provenance without breaking schema-v1 readers", () => {
    const value = evidence({
      integration: {
        mode: "direct_merge",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
        resultingSha: MERGE,
        integratedAt: "2026-11-22T00:40:00Z",
        provenance: {
          kind: "operator_override",
          reason: "The primary session link was lost",
          at: "2026-11-26T00:00:00Z",
          worktreePath: "/srv/openclaw/worktrees/example/ob-3i5.110.23",
          branch: "openclaw/ob-3i5.110.23",
          expectedSha: HEAD,
        },
      },
    });
    const serialized = serializeDeliveryEvidence(value);
    const parsed = parseDeliveryEvidence(serialized);
    expect(parsed.status).toBe("valid");
    if (parsed.status !== "valid") return;
    expect(parsed.evidence.integration?.provenance).toEqual({
      kind: "operator_override",
      reason: "The primary session link was lost",
      at: "2026-11-26T00:00:00Z",
      worktreePath: "/srv/openclaw/worktrees/example/ob-3i5.110.23",
      branch: "openclaw/ob-3i5.110.23",
      expectedSha: HEAD,
    });
  });

  it("still parses schema-v1 integration evidence that has no provenance", () => {
    const parsed = parseDeliveryEvidence({
      schemaVersion: 1,
      repository: { id: "git:github.com/inercia/openclaw-factory" },
      target: { branch: "main" },
      roleSessions: [],
      integration: {
        mode: "direct_merge",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
        resultingSha: MERGE,
      },
    });
    expect(parsed.status).toBe("valid");
    if (parsed.status !== "valid") return;
    expect(parsed.evidence.integration?.provenance).toBeUndefined();
  });

  it("preserves unknown top-level keys when rewriting", () => {
    const serialized = serializeDeliveryEvidence(codeEvidence(), {
      futureField: "keep-me",
      repository: "not the known value",
    });
    const parsed = parseDeliveryEvidence(serialized);
    expect(parsed.status).toBe("valid");
    const object = JSON.parse(serialized) as Record<string, unknown>;
    expect(object.futureField).toBe("keep-me");
    expect(object.repository).toMatchObject({ id: "git:github.com/inercia/openclaw-factory" });
  });

  it("diagnoses malformed, missing and future versions", () => {
    expect(parseDeliveryEvidence("{")).toMatchObject({ status: "invalid" });
    expect(parseDeliveryEvidence({ target: { branch: "main" } })).toMatchObject({
      status: "invalid",
    });
    expect(parseDeliveryEvidence({ schemaVersion: 2 })).toMatchObject({
      status: "unsupported_version",
      schemaVersion: "2",
    });
  });

  it("rejects direct-merge completion without a resulting commit", () => {
    const broken = evidence({
      integration: {
        mode: "direct_merge",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
      },
    });
    expect(parseDeliveryEvidence(broken)).toMatchObject({ status: "invalid" });
  });

  it("requires authoritative PR merge evidence", () => {
    const open = evidence({
      integration: {
        mode: "pull_request",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
        pullRequest: { url: "https://example.test/pr/1", state: "open" },
      },
    });
    expect(parseDeliveryEvidence(open)).toMatchObject({ status: "invalid" });

    const merged = evidence({
      integration: {
        mode: "pull_request",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
        pullRequest: {
          url: "https://example.test/pr/1",
          state: "merged",
          mergeCommitSha: MERGE,
        },
      },
    });
    expect(parseDeliveryEvidence(merged).status).toBe("valid");
  });

  it("rejects malformed paths and sessions", () => {
    expect(
      parseDeliveryEvidence(evidence({ worktree: { path: "relative/path" } })).status,
    ).toBe("invalid");
    expect(
      parseDeliveryEvidence(
        evidence({
          primarySession: {
            session: { sessionKey: "" },
            linkedAt: "2026-11-22T00:00:00Z",
          },
        }),
      ).status,
    ).toBe("invalid");
  });
});

describe("delivery completion", () => {
  it("blocks everything when the policy is not initialized", () => {
    expect(
      evaluateDeliveryCompletion({
        policyState: { status: "uninitialized", deliveryKeys: [] },
        kind: "code",
        evidence: codeEvidence(),
      }),
    ).toEqual({ ready: false, blockers: ["delivery_policy_uninitialized"] });

    expect(
      evaluateDeliveryCompletion({
        policyState: { status: "unsupported_version", schemaVersion: "2", diagnostics: [], deliveryKeys: [] },
        kind: "container",
      }).blockers,
    ).toEqual(["delivery_policy_unsupported_version"]);
  });

  it("accepts verified local integration for a code ticket without review", () => {
    expect(
      evaluateDeliveryCompletion({ policyState: state(), kind: "code", evidence: codeEvidence() }),
    ).toEqual({ ready: true, blockers: [] });
    // An optional review, even one for an older SHA, is not a closure gate.
    expect(
      evaluateDeliveryCompletion({
        policyState: state(),
        kind: "code",
        evidence: evidence({
          review: {
            status: "approved",
            reviewerKind: "agent",
            independent: true,
            reviewedSha: "d".repeat(40),
          },
        }),
      }),
    ).toEqual({ ready: true, blockers: [] });
  });

  it("does not accept a commit, a pending integration or a stale source SHA", () => {
    const pending = evidence({
      integration: {
        mode: "direct_merge",
        state: "pending",
        targetBranch: "main",
        sourceSha: HEAD,
      },
    });
    expect(
      evaluateDeliveryCompletion({ policyState: state(), kind: "code", evidence: pending }).blockers,
    ).toContain("integration_not_verified");

    const stale = evidence({
      integration: {
        mode: "direct_merge",
        state: "integrated",
        targetBranch: "main",
        sourceSha: "c".repeat(40),
        resultingSha: MERGE,
      },
    });
    expect(
      evaluateDeliveryCompletion({ policyState: state(), kind: "code", evidence: stale }).blockers,
    ).toContain("integration_source_sha_stale");

    expect(
      evaluateDeliveryCompletion({
        policyState: state(),
        kind: "code",
        evidence: evidence({ integration: undefined }),
      }).blockers,
    ).toContain("integration_missing");
  });

  it("requires approval for the current SHA when review is enabled", () => {
    const reviewed = policy({ review: { required: true, reviewer: "agent", independent: true } });
    const missing = evaluateDeliveryCompletion({
      policyState: state(reviewed),
      kind: "code",
      evidence: codeEvidence(),
    });
    expect(missing.blockers).toContain("review_missing");

    const sameSession = evaluateDeliveryCompletion({
      policyState: state(reviewed),
      kind: "code",
      evidence: evidence({
        review: {
          status: "approved",
          reviewerKind: "agent",
          independent: true,
          reviewedSha: HEAD,
          reviewerSession: { sessionKey: "agent:programador:dashboard:primary" },
        },
      }),
    });
    expect(sameSession.blockers).toContain("review_not_independent");

    const approved = evaluateDeliveryCompletion({
      policyState: state(reviewed),
      kind: "code",
      evidence: evidence({
        review: {
          status: "approved",
          reviewerKind: "agent",
          independent: true,
          reviewedSha: HEAD,
          reviewerIdentity: "reviewer",
          reviewRunId: "review-run-1",
          reviewerSession: { sessionKey: "agent:reviewer:review-1" },
        },
        roleSessions: [
          {
            role: "reviewer",
            session: { sessionKey: "agent:reviewer:review-1" },
            linkedAt: "2026-11-22T00:35:00Z",
          },
        ],
      }),
    });
    expect(approved).toEqual({ ready: true, blockers: [] });

    const stale = evaluateDeliveryCompletion({
      policyState: state(reviewed),
      kind: "code",
      evidence: evidence({
        review: {
          status: "approved",
          reviewerKind: "agent",
          independent: true,
          reviewedSha: "d".repeat(40),
          reviewerSession: { sessionKey: "agent:reviewer:review-1" },
        },
      }),
    });
    expect(stale.blockers).toContain("review_sha_stale");

    const wrongKind = evaluateDeliveryCompletion({
      policyState: state(reviewed),
      kind: "code",
      evidence: evidence({
        review: {
          status: "approved",
          reviewerKind: "human",
          independent: true,
          reviewedSha: HEAD,
        },
      }),
    });
    expect(wrongKind.blockers).toContain("reviewer_kind_mismatch");
  });

  it("accepts PR completion only with a confirmed merge", () => {
    const pr = policy({ integrationMode: "pull_request" });
    const merged = evidence({
      integration: {
        mode: "pull_request",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
        pullRequest: {
          url: "https://example.test/pr/1",
          state: "merged",
          mergeCommitSha: MERGE,
        },
      },
    });
    expect(
      evaluateDeliveryCompletion({ policyState: state(pr), kind: "code", evidence: merged }),
    ).toEqual({ ready: true, blockers: [] });

    const open = evidence({
      integration: {
        mode: "pull_request",
        state: "integrated",
        targetBranch: "main",
        sourceSha: HEAD,
        pullRequest: { url: "https://example.test/pr/1", state: "open" },
        resultingSha: MERGE,
      },
    });
    expect(
      evaluateDeliveryCompletion({ policyState: state(pr), kind: "code", evidence: open }).blockers,
    ).toContain("pull_request_not_merged");
  });

  it("does not require a fictitious merge for non-code work", () => {
    const nonCode = evidence({
      implementation: undefined,
      integration: undefined,
      nonCode: { rationale: "Policy document only", verification: "Reviewed documented contract" },
    });
    expect(
      evaluateDeliveryCompletion({ policyState: state(), kind: "non_code", evidence: nonCode }),
    ).toEqual({ ready: true, blockers: [] });

    expect(
      evaluateDeliveryCompletion({
        policyState: state(),
        kind: "non_code",
        evidence: evidence({ implementation: undefined, integration: undefined }),
      }).blockers,
    ).toContain("non_code_evidence_missing");
  });

  it("closes a container only when its children are closed", () => {
    expect(
      evaluateDeliveryCompletion({ policyState: state(), kind: "container", openChildren: 0 }),
    ).toEqual({ ready: true, blockers: [] });
    expect(
      evaluateDeliveryCompletion({ policyState: state(), kind: "container", openChildren: 2 }).blockers,
    ).toEqual(["open_children"]);
    expect(
      evaluateDeliveryCompletion({
        policyState: state(),
        kind: "code",
        openChildren: 1,
        evidence: codeEvidence(),
      }).blockers,
    ).toContain("open_children");
  });
});

describe("primary implementation session lifecycle", () => {
  it("binds one primary session and is idempotent for the same identity", () => {
    const withoutPrimary = evidence({ primarySession: undefined });
    const first = bindPrimarySession(withoutPrimary, {
      session: { sessionKey: "agent:primary", agentId: "programador" },
      linkedAt: "2026-11-22T00:00:00Z",
      verifiedWorktree: "/work/ob-1",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.evidence.primarySession?.session.sessionKey).toBe("agent:primary");

    const again = bindPrimarySession(first.evidence, {
      session: { sessionKey: "agent:primary", agentId: "programador" },
      linkedAt: "2026-11-22T00:10:00Z",
    });
    expect(again.ok).toBe(true);
    if (!again.ok) return;
    expect(again.evidence.primarySession?.replaced).toBeUndefined();
  });

  it("requires explicit provenance to replace the primary session", () => {
    const replaced = bindPrimarySession(codeEvidence(), {
      session: { sessionKey: "agent:replacement" },
      linkedAt: "2026-11-22T01:00:00Z",
    });
    expect(replaced).toMatchObject({ ok: false, code: "replacement_requires_authorization" });

    const authorized = bindPrimarySession(
      codeEvidence(),
      { session: { sessionKey: "agent:replacement" }, linkedAt: "2026-11-22T01:00:00Z" },
      {
        authorizedBy: "operator",
        reason: "Primary session lost",
        at: "2026-11-22T01:00:00Z",
      },
    );
    expect(authorized.ok).toBe(true);
    if (!authorized.ok) return;
    expect(authorized.evidence.primarySession).toMatchObject({
      session: { sessionKey: "agent:replacement" },
      replaced: {
        previousSessionKey: "agent:programador:dashboard:primary",
        authorizedBy: "operator",
      },
    });
  });

  it("retains implementation and broker publication workspaces as one delivery unit", () => {
    const binding = bindPublicationWorkspace(codeEvidence(), {
      publishingSession: { sessionKey: "agent:programador:dashboard:primary", agentId: "programador" },
      requestId: "publish-1",
      pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/3",
      repositoryId: "git:github.com/inercia/openclaw-factory",
      workspace: {
        path: "/srv/openclaw/worktrees/example/published",
        branch: "openclaw/published",
        verifiedAt: "2026-11-22T00:45:00Z",
      },
      sourceSha: "c".repeat(40),
      boundAt: "2026-11-22T00:45:00Z",
    });
    expect(binding.ok).toBe(true);
    if (!binding.ok) return;
    expect(binding.evidence.worktree?.path).toContain("ob-3i5.110.1");
    expect(binding.evidence.primarySession?.verifiedWorktree).toContain("published");
    expect(binding.evidence.primarySession?.verifiedWorktreeBranch).toBe("openclaw/published");
    expect(retainedDeliveryWorktrees(binding.evidence).map((entry) => entry.path)).toEqual([
      "/srv/openclaw/worktrees/example/ob-3i5.110.1",
      "/srv/openclaw/worktrees/example/published",
    ]);
    expect(deliverySourceWorktree(binding.evidence)?.path).toContain("published");
    expect(parseDeliveryEvidence(serializeDeliveryEvidence(binding.evidence)).status).toBe("valid");
  });

  it("keeps the same PR binding valid when its primary republishes a new head", () => {
    const first = bindPublicationWorkspace(codeEvidence(), {
      publishingSession: { sessionKey: "agent:programador:dashboard:primary", agentId: "programador" },
      requestId: "publish-1",
      pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/3",
      repositoryId: "git:github.com/inercia/openclaw-factory",
      workspace: { path: "/work/published", branch: "openclaw/published" },
      sourceSha: "c".repeat(40),
      boundAt: "2026-11-22T00:45:00Z",
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const republished = bindPublicationWorkspace(first.evidence, {
      publishingSession: { sessionKey: "agent:programador:dashboard:primary", agentId: "programador" },
      requestId: "publish-2",
      pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/3",
      repositoryId: "git:github.com/inercia/openclaw-factory",
      workspace: { path: "/work/published", branch: "openclaw/published" },
      sourceSha: "d".repeat(40),
      boundAt: "2026-11-22T01:00:00Z",
    });

    expect(republished).toMatchObject({ ok: true, duplicate: false });
    if (!republished.ok) return;
    expect(republished.evidence.publication).toMatchObject({
      publishingSession: { sessionKey: "agent:programador:dashboard:primary" },
      requestId: "publish-2",
      pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/3",
      sourceSha: "d".repeat(40),
    });
  });

  it("refuses publication adoption from another session or repository", () => {
    const wrongSession = bindPublicationWorkspace(codeEvidence(), {
      publishingSession: { sessionKey: "agent:other" },
      requestId: "publish-1",
      pullRequestUrl: "https://github.com/inercia/openclaw-factory/pull/3",
      repositoryId: "git:github.com/inercia/openclaw-factory",
      workspace: { path: "/work/published", branch: "openclaw/published" },
      sourceSha: "c".repeat(40),
      boundAt: "2026-11-22T00:45:00Z",
    });
    expect(wrongSession).toMatchObject({ ok: false, code: "primary_session_mismatch" });

    const wrongRepository = bindPublicationWorkspace(codeEvidence(), {
      publishingSession: { sessionKey: "agent:programador:dashboard:primary" },
      requestId: "publish-1",
      pullRequestUrl: "https://github.com/foreign/repository/pull/3",
      repositoryId: "git:github.com/foreign/repository",
      workspace: { path: "/work/published", branch: "openclaw/published" },
      sourceSha: "c".repeat(40),
      boundAt: "2026-11-22T00:45:00Z",
    });
    expect(wrongRepository).toMatchObject({ ok: false, code: "repository_mismatch" });
  });

  it("adds review sessions without replacing the primary", () => {
    const updated = addRoleSession(codeEvidence(), {
      role: "reviewer",
      session: { sessionKey: "agent:reviewer:1" },
      linkedAt: "2026-11-22T00:35:00Z",
    });
    expect(updated.primarySession).toEqual(codeEvidence().primarySession);
    expect(updated.roleSessions).toHaveLength(1);
  });

  it("prevents automatic cleanup before verified completion", () => {
    const pending = evaluateDeliveryCompletion({
      policyState: state(),
      kind: "code",
      evidence: evidence({ integration: undefined }),
    });
    expect(automaticSessionCleanupAllowed(pending)).toBe(false);
    expect(primarySessionRetentionRequired(pending)).toBe(true);

    const done = evaluateDeliveryCompletion({ policyState: state(), kind: "code", evidence: codeEvidence() });
    expect(automaticSessionCleanupAllowed(done)).toBe(true);
    expect(primarySessionRetentionRequired(done)).toBe(false);
  });
});
