import { describe, expect, it } from "vitest";

import {
  DeliveryIntegrationCoordinator,
  type DeliveryIntegrationHost,
  type DeliveryIntegrationHostResult,
  type DeliveryIntegrationObservation,
  type DeliveryIntegrationPreflight,
} from "./delivery-integration.ts";
import type { DeliveryEvidence } from "./delivery-evidence.ts";
import type { DeliveryPolicy } from "./delivery-policy.ts";

const policy: DeliveryPolicy = {
  schemaVersion: 1,
  integrationMode: "direct_merge",
  targetBranch: "main",
  review: { required: false, reviewer: "either", independent: false },
  cleanup: { afterIntegration: "manual" },
  integration: { execution: "manual", trigger: "explicit" },
};

const evidence: DeliveryEvidence = {
  schemaVersion: 1,
  repository: { id: "github.com/acme/project", root: "/repo" },
  target: { branch: "main", expectedBaseSha: "aaaaaaa" },
  worktree: { path: "/repo-work", branch: "feature" },
  primarySession: {
    session: { sessionKey: "agent:programador:main" },
    linkedAt: "2026-11-23T00:00:00Z",
    verifiedWorktree: "/repo-work",
  },
  roleSessions: [],
  implementation: {
    run: { runId: "run-1", sessionKey: "agent:programador:main" },
    headSha: "bbbbbbb",
    checks: [{ name: "test", status: "passed", command: "npm test" }],
    limitations: [],
  },
};

const publishedEvidence: DeliveryEvidence = {
  ...evidence,
  publication: {
    publishingSession: evidence.primarySession!.session,
    requestId: "publication-1",
    pullRequestUrl: "https://github.com/acme/project/pull/7",
    repositoryId: evidence.repository.id,
    workspace: { path: "/repo-published", branch: "openclaw/published" },
    sourceSha: evidence.implementation!.headSha,
    boundAt: "2026-11-24T00:00:00Z",
  },
};

function observation(
  nextEvidence: DeliveryEvidence = evidence,
  currentPolicy: DeliveryPolicy = policy,
): DeliveryIntegrationObservation {
  return {
    status: "ready_to_integrate",
    assignee: "programador",
    policyState: {
      status: "initialized",
      policy: currentPolicy,
      revision: "policy-1",
      defaultsApplied: [],
      unknownKeys: [],
    },
    evidence: nextEvidence,
  };
}

function preflight(overrides: Partial<DeliveryIntegrationPreflight> = {}): DeliveryIntegrationPreflight {
  return {
    repositoryId: evidence.repository.id,
    sourceSha: evidence.implementation!.headSha,
    sourceBranch: "feature",
    targetBranch: "main",
    targetSha: "aaaaaaa",
    worktreePath: "/repo-work",
    worktreeClean: true,
    implementationAlreadyPresent: false,
    ...overrides,
  };
}

function host(overrides: Partial<DeliveryIntegrationHost> = {}): DeliveryIntegrationHost {
  return {
    inspect: async () => preflight(),
    reconcile: async () => ({ state: "failed", failure: "not_integrated:no_effect" }),
    directMerge: async () => ({ state: "integrated", resultingSha: "ccccccc" }),
    publishPullRequest: async () => ({
      state: "pending",
      pullRequest: { url: "https://example.invalid/pull/1", number: 1, state: "open" },
    }),
    ...overrides,
  };
}

function integrate(
  coordinator: DeliveryIntegrationCoordinator,
  nextEvidence = evidence,
  currentPolicy = policy,
) {
  return coordinator.integrate({
    expectedPolicyRevision: "policy-1",
    expectedEvidenceRevision: "evidence-1",
    title: "Deliver feature",
    body: "Verified implementation",
    authorized: true,
    observation: observation(nextEvidence, currentPolicy),
  });
}

describe("DeliveryIntegrationCoordinator", () => {
  it("reconciles first and closes with a direct target commit", async () => {
    let reconciles = 0;
    let merges = 0;
    const result = await integrate(new DeliveryIntegrationCoordinator(host({
      reconcile: async () => {
        reconciles += 1;
        return { state: "failed", failure: "not_integrated:no_effect" };
      },
      directMerge: async () => {
        merges += 1;
        return { state: "integrated", resultingSha: "ccccccc" };
      },
    })));

    expect(result).toMatchObject({ ok: true, state: "integrated", duplicate: false });
    expect(reconciles).toBe(1);
    expect(merges).toBe(1);
    if (result.ok) {
      expect(result.evidence.integration).toMatchObject({
        state: "integrated",
        sourceSha: "bbbbbbb",
        resultingSha: "ccccccc",
        targetBranch: "main",
      });
      expect(result.evidence.primarySession).toEqual(evidence.primarySession);
    }
  });

  it("records a PR receipt without treating publication as integration", async () => {
    const prPolicy: DeliveryPolicy = { ...policy, integrationMode: "pull_request" };
    let publishes = 0;
    const coordinator = new DeliveryIntegrationCoordinator(host({
      publishPullRequest: async () => {
        publishes += 1;
        return {
          state: "pending",
          pullRequest: { url: "https://github.com/acme/project/pull/7", number: 7, state: "open" },
        };
      },
    }));

    const published = await integrate(coordinator, evidence, prPolicy);
    expect(published).toMatchObject({ ok: true, state: "pending" });
    expect(publishes).toBe(1);
    if (published.ok) {
      expect(published.evidence.integration).toMatchObject({
        state: "pending",
        mode: "pull_request",
        pullRequest: { number: 7, state: "open" },
      });
    }
  });

  it("reconciles an uncertain PR effect before publishing again", async () => {
    const prPolicy: DeliveryPolicy = { ...policy, integrationMode: "pull_request" };
    let publishes = 0;
    const merged = {
      state: "integrated" as const,
      resultingSha: "ddddddd",
      pullRequest: {
        url: "https://github.com/acme/project/pull/7",
        number: 7,
        state: "merged" as const,
        mergeCommitSha: "ddddddd",
      },
    };
    const result = await integrate(new DeliveryIntegrationCoordinator(host({
      reconcile: async () => merged,
      publishPullRequest: async (): Promise<DeliveryIntegrationHostResult> => {
        publishes += 1;
        return merged;
      },
    })), evidence, prPolicy);

    expect(result).toMatchObject({ ok: true, state: "integrated", duplicate: false });
    expect(publishes).toBe(0);
  });

  it("requires an observed broker receipt before production PR reconciliation", async () => {
    const prPolicy: DeliveryPolicy = { ...policy, integrationMode: "pull_request" };
    let inspected = 0;
    const result = await integrate(new DeliveryIntegrationCoordinator(host({
      inspect: async () => {
        inspected += 1;
        return preflight();
      },
    }), { pullRequestPublication: "broker" }), evidence, prPolicy);

    expect(result).toMatchObject({ ok: false, code: "publication_required" });
    expect(inspected).toBe(0);
  });

  it("reconciles a broker receipt without invoking compatibility PR publication", async () => {
    const prPolicy: DeliveryPolicy = { ...policy, integrationMode: "pull_request" };
    let publishes = 0;
    const coordinator = new DeliveryIntegrationCoordinator(host({
      inspect: async () => preflight({ worktreePath: "/repo-published" }),
      reconcile: async () => ({
        state: "failed",
        failure: "not_integrated:pull_request_unpublished",
      }),
      publishPullRequest: async () => {
        publishes += 1;
        return {
          state: "pending",
          pullRequest: { url: publishedEvidence.publication!.pullRequestUrl, state: "open" },
        };
      },
    }), { pullRequestPublication: "broker" });

    const result = await integrate(coordinator, publishedEvidence, prPolicy);
    expect(result).toMatchObject({ ok: false, code: "integration_failed" });
    expect(publishes).toBe(0);
  });

  it("blocks a target advance without overwriting unrelated work", async () => {
    let effects = 0;
    const result = await integrate(new DeliveryIntegrationCoordinator(host({
      inspect: async () => preflight({ targetSha: "9999999" }),
      directMerge: async () => {
        effects += 1;
        return { state: "integrated", resultingSha: "ddddddd" };
      },
    })));

    expect(result).toMatchObject({ ok: false, code: "target_advanced" });
    expect(effects).toBe(0);
  });

  it("requires explicit authorization independently of review policy", async () => {
    let effects = 0;
    const result = await new DeliveryIntegrationCoordinator(host({
      directMerge: async () => {
        effects += 1;
        return { state: "integrated", resultingSha: "ccccccc" };
      },
    })).integrate({
      expectedPolicyRevision: "policy-1",
      expectedEvidenceRevision: "evidence-1",
      title: "Deliver",
      body: "Deliver",
      authorized: false,
      observation: observation(),
    });

    expect(result).toMatchObject({ ok: false, code: "authorization_required" });
    expect(effects).toBe(0);
  });

  it("does not substitute a manual adapter for exact linked-session execution", async () => {
    const linkedPolicy: DeliveryPolicy = {
      ...policy,
      integration: { execution: "linked_session_prompt", trigger: "explicit" },
    };
    const result = await integrate(
      new DeliveryIntegrationCoordinator(host()),
      evidence,
      linkedPolicy,
    );

    expect(result).toMatchObject({
      ok: false,
      code: "linked_session_capability_unavailable",
    });
  });

  it("preserves failed attempts for reconciliation and retains the primary session", async () => {
    const result = await integrate(new DeliveryIntegrationCoordinator(host({
      directMerge: async () => ({
        state: "failed",
        failure: "merge_conflict",
        failureCode: "conflict",
        conflictPaths: ["src/example.ts"],
      }),
    })));

    expect(result).toMatchObject({ ok: false, code: "integration_failed" });
    if (!result.ok && result.evidence) {
      expect(result.evidence.integration).toMatchObject({
        state: "failed",
        failure: "merge_conflict",
        failureCode: "conflict",
        conflictPaths: ["src/example.ts"],
      });
      expect(result.evidence.primarySession).toEqual(evidence.primarySession);
    }
  });

  it("serializes effects for the same repository and target", async () => {
    let active = 0;
    let maximum = 0;
    const coordinator = new DeliveryIntegrationCoordinator(host({
      reconcile: async () => ({ state: "failed", failure: "not_integrated:no_effect" }),
      directMerge: async () => {
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active -= 1;
        return { state: "integrated", resultingSha: "ccccccc" };
      },
    }));

    await Promise.all([integrate(coordinator), integrate(coordinator)]);
    expect(maximum).toBe(1);
  });
});
