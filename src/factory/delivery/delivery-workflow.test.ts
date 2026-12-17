import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  parseDeliveryEvidence,
  serializeDeliveryEvidence,
  evaluateDeliveryCompletion,
  type DeliveryEvidence,
} from "./delivery-evidence.ts";
import { GitDeliveryIntegrationHost, normalizeRepositoryIdentity } from "./delivery-integration-host.ts";
import {
  DeliveryIntegrationCoordinator,
  type DeliveryIntegrationHost,
  type DeliveryIntegrationHostResult,
  type DeliveryIntegrationObservation,
} from "./delivery-integration.ts";
import {
  deliveryPolicyConfigEntries,
  deliveryPolicyRevision,
  parseDeliveryPolicy,
  type DeliveryPolicy,
  type DeliveryPolicyState,
} from "./delivery-policy.ts";
import { decideDeliveryReconciler, type ReconcilerFacts, type ReconcilerReview } from "./delivery-reconciler.ts";
import { decideDeliveryTransition } from "./delivery-transitions.ts";
import {
  observePullRequest,
  type PullRequestObservation,
} from "./pull-request-observation.ts";
import {
  createPrObservationStore,
  type PrObservationKeyedStore,
} from "../scheduler/pr-observation-store.ts";

const paths: string[] = [];

afterEach(() => {
  for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function policy(
  overrides: Partial<DeliveryPolicy> = {},
): DeliveryPolicy {
  const review = {
    required: false,
    reviewer: "both" as const,
    independent: false,
    maxRounds: 5,
  };
  const base: DeliveryPolicy = {
    schemaVersion: 2,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review,
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
    pullRequest: { merge: "manual", method: "merge" },
  };
  return {
    ...base,
    ...overrides,
    review: { ...base.review, ...overrides.review },
    cleanup: { ...base.cleanup, ...overrides.cleanup },
    integration: { ...base.integration, ...overrides.integration },
    pullRequest: { ...base.pullRequest, ...overrides.pullRequest },
  };
}

function policyState(current: DeliveryPolicy): Extract<DeliveryPolicyState, { status: "initialized" }> {
  return {
    status: "initialized",
    policy: current,
    revision: deliveryPolicyRevision(current),
    defaultsApplied: [],
    unknownKeys: [],
    migrationAvailable: false,
  };
}

function evidence(sourceSha = "bbbbbbb"): DeliveryEvidence {
  return {
    schemaVersion: 1,
    repository: { id: "github.com/acme/project", root: "/repo" },
    target: { branch: "main", expectedBaseSha: "aaaaaaa" },
    worktree: { path: "/repo-work", branch: "feature", verifiedAt: "2026-11-24T00:00:00Z" },
    primarySession: {
      session: { sessionKey: "agent:programador:primary", agentId: "programador" },
      linkedAt: "2026-11-24T00:00:00Z",
      verifiedWorktree: "/repo-work",
    },
    roleSessions: [],
    implementation: {
      run: { runId: "implementation-1", sessionKey: "agent:programador:primary" },
      headSha: sourceSha,
      checks: [{ name: "npm test", command: "npm test", status: "passed" }],
      limitations: [],
    },
  };
}

function approve(
  initial: DeliveryEvidence,
  current: DeliveryPolicy,
): DeliveryEvidence {
  const kind = current.review.reviewer === "human" || current.review.reviewer === "both"
    ? "human"
    : "agent";
  return {
    ...initial,
    review: {
      status: "approved",
      reviewerKind: kind,
      independent: current.review.independent,
      reviewedSha: initial.implementation!.headSha,
      reviewerIdentity: kind === "human" ? "operator" : "reviewer",
      ...(kind === "agent"
        ? {
            reviewerSession: { sessionKey: "agent:reviewer:independent" },
            reviewRunId: "review-1",
          }
        : {}),
      reviewedAt: "2026-11-24T00:15:00Z",
      findings: [],
    },
    roleSessions: kind === "agent"
      ? [{
          role: "reviewer",
          session: { sessionKey: "agent:reviewer:independent" },
          linkedAt: "2026-11-24T00:10:00Z",
        }]
      : initial.roleSessions,
  };
}

function handoffDecision(
  current: DeliveryPolicy,
  currentEvidence: DeliveryEvidence,
  from: string,
  to: string,
) {
  return decideDeliveryTransition({
    policyState: policyState(current),
    evidenceState: parseDeliveryEvidence(currentEvidence),
    from,
    to,
    isContainer: false,
    openChildren: 0,
  });
}

function integratedEvidence(current: DeliveryPolicy, initial: DeliveryEvidence): DeliveryEvidence {
  return {
    ...initial,
    integration: {
      mode: current.integrationMode,
      state: "integrated",
      targetBranch: current.targetBranch,
      sourceSha: initial.implementation!.headSha,
      resultingSha: "ccccccc",
      integratedAt: "2026-11-24T00:20:00Z",
      ...(current.integrationMode === "pull_request"
        ? {
            pullRequest: {
              url: "https://github.invalid/acme/project/pull/1",
              state: "merged" as const,
              mergeCommitSha: "ccccccc",
            },
          }
        : {}),
    },
  };
}

describe("complete delivery workflow matrix", () => {
  const matrix = ["direct_merge", "pull_request"].flatMap((integrationMode) =>
    [false, true].flatMap((required) =>
      ["agent", "human", "both"].flatMap((reviewer) =>
        [false, true].map((independent) => ({
          integrationMode: integrationMode as DeliveryPolicy["integrationMode"],
          required,
          reviewer: reviewer as DeliveryPolicy["review"]["reviewer"],
          independent,
        })),
      ),
    ),
  );

  it.each(matrix)(
    "validates $integrationMode review=$required reviewer=$reviewer independent=$independent",
    ({ integrationMode, required, reviewer, independent }) => {
      const current = policy({
        integrationMode,
        review: { required, reviewer, independent },
      });
      const config = Object.fromEntries(deliveryPolicyConfigEntries(current).map(({ key, value }) => [key, value]));
      expect(parseDeliveryPolicy(config)).toMatchObject({ status: "initialized", policy: current });

      let currentEvidence = evidence();
      if (required) {
        expect(handoffDecision(current, currentEvidence, "in_progress", "in_review")).toMatchObject({ allowed: true });
        currentEvidence = approve(currentEvidence, current);
      }

      expect(handoffDecision(current, currentEvidence, required ? "in_review" : "in_progress", "ready_to_integrate"))
        .toMatchObject({ allowed: true });
      expect(handoffDecision(current, currentEvidence, "ready_to_integrate", "closed")).toMatchObject({ allowed: false });

      currentEvidence = integratedEvidence(current, currentEvidence);
      expect(handoffDecision(current, currentEvidence, "ready_to_integrate", "closed")).toMatchObject({
        allowed: true,
        to: "closed",
      });
    },
  );

  it("invalidates an approval and integration when implementation changes", () => {
    const current = policy({ review: { required: true, reviewer: "agent", independent: true } });
    const approved = approve(evidence(), current);
    const changed = { ...approved, implementation: { ...approved.implementation!, headSha: "ddddddd" } };

    expect(handoffDecision(current, changed, "in_review", "ready_to_integrate")).toMatchObject({
      allowed: false,
      blockers: expect.arrayContaining(["review_sha_stale"]),
    });
    expect(handoffDecision(current, changed, "ready_to_integrate", "closed")).toMatchObject({
      allowed: false,
      blockers: expect.arrayContaining(["review_sha_stale", "integration_missing"]),
    });
  });

  it("composes agent and registered human decisions without weakening readiness guards", () => {
    const sha = "a".repeat(40);
    const review = (input: Partial<ReconcilerReview> = {}): ReconcilerReview => ({
      sha,
      result: "OK",
      text: "reviewed",
      commentId: "agent-review",
      ...input,
    });
    const facts = (input: Partial<ReconcilerFacts> = {}): ReconcilerFacts => ({
      status: "in_review",
      headSha: sha,
      reviewer: "both",
      reviewRound: 1,
      reviewMaxRounds: 5,
      readinessBlockers: [],
      handoff: "staged",
      integrationTrigger: "automatic",
      ...input,
    });

    const agentOk = review();
    expect(decideDeliveryReconciler(facts({ agentReview: agentOk }))).toMatchObject({
      action: "wait",
      code: "review_human_pending",
    });
    expect(decideDeliveryReconciler(facts({
      agentReview: agentOk,
      humanReview: review({ commentId: "human-ok" }),
    }))).toMatchObject({ action: "transition", status: "ready_to_integrate" });

    for (const agentReview of [undefined, review({ result: "FAILED", commentId: "agent-failed" })]) {
      expect(decideDeliveryReconciler(facts({
        agentReview,
        humanReview: review({ commentId: "human-override", override: true, text: "documented exception" }),
      }))).toMatchObject({ action: "transition", status: "ready_to_integrate" });
    }

    expect(decideDeliveryReconciler(facts({
      agentReview: agentOk,
      humanReview: review({
        result: "FAILED",
        commentId: "human-failed",
        text: "Operator correction reason",
      }),
    }))).toMatchObject({
      action: "transition",
      status: "in_progress",
      reason: expect.stringContaining("requested changes"),
    });

    expect(decideDeliveryReconciler(facts({
      agentReview: review({ sha: "b".repeat(40), commentId: "agent-old" }),
      humanReview: review({ sha: "b".repeat(40), commentId: "human-old", override: true }),
      readinessBlockers: ["review_missing"],
    }))).toMatchObject({ action: "dispatch", phase: "review", role: "reviewer" });
    for (const blocker of ["check_missing", "worktree_dirty", "policy_unavailable", "target_advanced"]) {
      expect(decideDeliveryReconciler(facts({
        agentReview: review({ result: "FAILED" }),
        humanReview: review({ commentId: "human-override", override: true }),
        readinessBlockers: [blocker],
      }))).toMatchObject({ action: "wait", code: "readiness_blocked", blockers: [blocker] });
    }
  });

  it("closes non-code and container work without fabricating a merge", () => {
    const storePolicy = policy({ integrationMode: "direct_merge" });
    const overridden = {
      ...evidence(),
      integrationMode: "pull_request" as const,
      integrationOverride: "pull_request" as const,
    };
    const integrated = integratedEvidence(
      { ...storePolicy, integrationMode: "pull_request" },
      overridden,
    );
    expect(evaluateDeliveryCompletion({
      policyState: policyState(storePolicy),
      kind: "code",
      evidence: integrated,
    })).toEqual({ ready: true, blockers: [] });

    const current = policy();
    const nonCode: DeliveryEvidence = {
      schemaVersion: 1,
      repository: { id: "local:operator-decision" },
      target: { branch: "main" },
      roleSessions: [],
      nonCode: { rationale: "Documented operator decision", verification: "Reviewed by the operator" },
    };
    expect(evaluateDeliveryCompletion({ policyState: policyState(current), kind: "non_code", evidence: nonCode }))
      .toEqual({ ready: true, blockers: [] });
    expect(evaluateDeliveryCompletion({ policyState: policyState(current), kind: "container", openChildren: 1 }))
      .toEqual({ ready: false, blockers: ["open_children"] });
  });
});

function prGraphqlResponse(input: {
  readonly headSha: string;
  readonly reviewDecision?: string | null;
  readonly reviews?: readonly Record<string, unknown>[];
  readonly checks?: readonly Record<string, unknown>[];
}) {
  return {
    data: {
      repository: {
        nameWithOwner: "acme/project",
        pullRequest: {
          url: "https://github.com/acme/project/pull/7",
          number: 7,
          baseRefName: "main",
          headRefName: "feature/correction-loop",
          headRefOid: input.headSha,
          state: "OPEN",
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: input.reviewDecision ?? null,
          mergeCommit: null,
          autoMergeRequest: null,
          reviews: { nodes: input.reviews ?? [] },
          reviewThreads: { nodes: [] },
          commits: {
            nodes: [{
              commit: {
                statusCheckRollup: { contexts: { nodes: input.checks ?? [] } },
              },
            }],
          },
        },
      },
    },
  };
}

function retainedObservationMemory(): PrObservationKeyedStore & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    async lookup(key) { return values.get(key); },
    async register(key, value) { values.set(key, structuredClone(value)); },
  };
}

async function observeFakeGithub(response: unknown): Promise<PullRequestObservation> {
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const result = await observePullRequest({
    repositoryRoot: "/repo/publication",
    pullRequestUrl: "https://github.com/acme/project/pull/7",
    run: async (command, args, cwd) => {
      calls.push({ command, args, cwd });
      return JSON.stringify(response);
    },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`observation failed: ${result.kind}`);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ command: "gh", cwd: "/repo/publication" });
  expect(calls[0]?.args).toEqual(expect.arrayContaining(["api", "graphql"]));
  return result.observation;
}

describe("pull-request correction loop end to end", () => {
  const pullRequestUrl = "https://github.com/acme/project/pull/7";
  const firstHead = "1".repeat(40);
  const secondHead = "2".repeat(40);
  const identity = { workspaceId: "workspace", ticketId: "ticket" };

  function facts(input: Partial<ReconcilerFacts>): ReconcilerFacts {
    return {
      status: "ready_to_integrate",
      headSha: firstHead,
      reviewer: "agent",
      reviewRound: 1,
      reviewMaxRounds: 5,
      handoff: "staged",
      integrationTrigger: "automatic",
      integrationMode: "pull_request",
      hasPublicationBinding: true,
      publicationHeadSha: firstHead,
      reviewRequired: false,
      ...input,
    };
  }

  it("persists correction, republish and check state across restart without stale re-dispatch", async () => {
    const keyed = retainedObservationMemory();
    let store = createPrObservationStore(keyed);
    const requested = await observeFakeGithub(prGraphqlResponse({
      headSha: firstHead,
      reviewDecision: "CHANGES_REQUESTED",
      reviews: [{
        id: "review-1",
        author: { login: "maintainer" },
        authorAssociation: "MEMBER",
        state: "CHANGES_REQUESTED",
        commit: { oid: firstHead },
        submittedAt: "2026-12-09T12:00:00Z",
      }],
      checks: [{
        __typename: "CheckRun",
        name: "test",
        status: "COMPLETED",
        conclusion: "SUCCESS",
        detailsUrl: "https://github.example/check/1",
      }],
    }));
    await store.recordSuccess({
      ...identity,
      pullRequestUrl,
      observation: requested,
      revision: "observation-1",
      now: "2026-12-09T12:00:00Z",
    });
    expect(decideDeliveryReconciler(facts({
      pullRequestObservation: { ok: true, observation: requested, revision: "observation-1" },
    }))).toMatchObject({
      action: "dispatch",
      phase: "pr_changes",
      reviewIds: ["review-1"],
      pullRequestHeadSha: firstHead,
    });

    await store.markHandled({ ...identity, reviewIds: ["review-1"] });
    store = createPrObservationStore(keyed);
    const afterCorrection = await store.read(identity);
    expect(decideDeliveryReconciler(facts({
      handledReviewIds: afterCorrection?.handledReviewIds,
      pullRequestObservation: { ok: true, observation: requested, revision: "observation-1" },
    }))).toMatchObject({ action: "wait", code: "pull_request_pending" });

    const externallyPushed = await observeFakeGithub(prGraphqlResponse({
      headSha: secondHead,
      reviewDecision: "APPROVED",
      checks: [{
        __typename: "CheckRun", name: "test", status: "IN_PROGRESS", conclusion: null,
        detailsUrl: "https://github.example/check/2",
      }],
    }));
    await store.recordSuccess({
      ...identity, pullRequestUrl, observation: externallyPushed, revision: "observation-2",
      now: "2026-12-09T12:05:00Z",
    });
    store = createPrObservationStore(keyed);
    expect(decideDeliveryReconciler(facts({
      publicationHeadCovered: false,
      pullRequestObservation: { ok: true, observation: externallyPushed, revision: "observation-2" },
    }))).toMatchObject({ action: "wait", code: "publication_head_changed" });

    const pending = await store.read(identity);
    expect(pending?.observation?.headSha).toBe(secondHead);
    const republished = facts({
      headSha: secondHead,
      publicationHeadSha: secondHead,
      publicationHeadCovered: true,
      pullRequestObservation: { ok: true, observation: externallyPushed, revision: "observation-2" },
    });
    expect(decideDeliveryReconciler(republished)).toMatchObject({ action: "wait", code: "checks_pending" });

    const failed = { ...externallyPushed, checks: [{
      name: "test", state: "COMPLETED", conclusion: "FAILURE", url: "https://github.example/check/2",
    }] } satisfies PullRequestObservation;
    await store.recordSuccess({
      ...identity, pullRequestUrl, observation: failed, revision: "observation-3",
      now: "2026-12-09T12:10:00Z",
    });
    store = createPrObservationStore(keyed);
    expect(decideDeliveryReconciler({
      ...republished,
      pullRequestObservation: { ok: true, observation: failed, revision: "observation-3" },
    })).toMatchObject({ action: "dispatch", phase: "pr_checks_failed" });

    const passed = { ...failed, checks: [{
      name: "test", state: "COMPLETED", conclusion: "SUCCESS", url: "https://github.example/check/2",
    }] } satisfies PullRequestObservation;
    await store.recordSuccess({
      ...identity, pullRequestUrl, observation: passed, revision: "observation-4",
      now: "2026-12-09T12:15:00Z",
    });
    store = createPrObservationStore(keyed);
    expect((await store.read(identity))?.observation).toEqual(passed);
    expect(decideDeliveryReconciler({
      ...republished,
      pullRequestObservation: { ok: true, observation: passed, revision: "observation-4" },
    })).toMatchObject({ action: "wait", code: "merge_ready" });
  });
});

function mergedPullRequestObservation(input: {
  readonly headSha: string;
  readonly mergeCommitSha: string;
  readonly autoMerge?: PullRequestObservation["autoMerge"];
}): PullRequestObservation {
  return {
    url: "https://github.com/acme/project/pull/7",
    number: 7,
    repository: "acme/project",
    base: "main",
    head: "feature/reconciled-merge",
    headSha: input.headSha,
    state: "merged",
    isDraft: false,
    mergeable: "UNKNOWN",
    mergeStateStatus: "UNKNOWN",
    reviewDecision: "APPROVED",
    reviews: [],
    threads: [],
    checks: [],
    mergeCommitSha: input.mergeCommitSha,
    ...(input.autoMerge ? { autoMerge: input.autoMerge } : {}),
    observedAt: "2026-12-09T15:00:00Z",
  };
}

describe("GitHub pull-request merge reconciliation", () => {
  it.each([
    {
      name: "GitHub auto-merge with a merge commit",
      pullRequestMerge: "automatic" as const,
      autoMerge: { enabledAt: "2026-12-09T14:00:00Z", mergeMethod: "MERGE" },
      mergeSha: "c".repeat(40),
    },
    {
      name: "a manual squash merge without source ancestry",
      pullRequestMerge: "manual" as const,
      autoMerge: undefined,
      mergeSha: "d".repeat(40),
    },
  ])("records and closes $name exactly once", async ({ pullRequestMerge, autoMerge, mergeSha }) => {
    const current = policy({
      integrationMode: "pull_request",
      pullRequest: { merge: pullRequestMerge, method: autoMerge ? "merge" : "squash" },
    });
    const initial = evidence();
    const providerObservation = mergedPullRequestObservation({
      headSha: initial.implementation!.headSha,
      mergeCommitSha: mergeSha,
      ...(autoMerge ? { autoMerge } : {}),
    });
    let reconciles = 0;
    let mergeEffects = 0;
    let closeEffects = 0;
    const provider: DeliveryIntegrationHost = {
      inspect: async () => ({
        repositoryId: initial.repository.id,
        sourceSha: initial.implementation!.headSha,
        sourceBranch: "feature",
        targetBranch: current.targetBranch,
        targetSha: initial.target.expectedBaseSha!,
        worktreePath: initial.worktree!.path,
        worktreeClean: true,
        // A squash or rebase merge need not contain the source commit as an
        // ancestor. The authoritative provider merge commit is the proof.
        implementationAlreadyPresent: false,
      }),
      reconcile: async () => {
        reconciles += 1;
        return {
          state: "integrated",
          resultingSha: providerObservation.mergeCommitSha!,
          pullRequest: {
            url: providerObservation.url,
            number: providerObservation.number,
            state: "merged",
            mergeCommitSha: providerObservation.mergeCommitSha!,
          },
        };
      },
      directMerge: async () => {
        mergeEffects += 1;
        return { state: "failed", failure: "unexpected direct merge" };
      },
      publishPullRequest: async () => {
        mergeEffects += 1;
        return { state: "failed", failure: "unexpected PR publication" };
      },
    };
    const facts: ReconcilerFacts = {
      status: "ready_to_integrate",
      headSha: initial.implementation!.headSha,
      reviewer: "agent",
      reviewRound: 1,
      reviewMaxRounds: 5,
      readinessBlockers: [],
      handoff: "staged",
      integrationTrigger: "automatic",
      integrationMode: "pull_request",
      hasPublicationBinding: true,
      publicationHeadSha: initial.implementation!.headSha,
      pullRequestMerge,
      pullRequestObservation: {
        ok: true,
        revision: "provider-merged-1",
        observation: providerObservation,
      },
    };

    expect(decideDeliveryReconciler(facts)).toMatchObject({
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      reconcileOnly: true,
    });
    const integrated = await new DeliveryIntegrationCoordinator(provider).integrate({
      expectedPolicyRevision: deliveryPolicyRevision(current),
      expectedEvidenceRevision: "fixture-before-merge",
      title: "Merged PR",
      body: "Provider reconciliation only",
      authorized: true,
      reconcileOnly: true,
      observation: observation(current, initial),
    });
    expect(integrated).toMatchObject({ ok: true, state: "integrated" });
    if (!integrated.ok) throw new Error(integrated.message);
    expect(integrated.evidence.integration).toMatchObject({
      state: "integrated",
      resultingSha: mergeSha,
      pullRequest: { state: "merged", mergeCommitSha: mergeSha },
    });
    expect(evaluateDeliveryCompletion({
      policyState: policyState(current),
      kind: "code",
      evidence: integrated.evidence,
    })).toEqual({ ready: true, blockers: [] });
    expect(handoffDecision(current, integrated.evidence, "ready_to_integrate", "closed"))
      .toMatchObject({ allowed: true, to: "closed" });
    closeEffects += 1;

    for (let pass = 0; pass < 2; pass += 1) {
      expect(decideDeliveryReconciler({ ...facts, status: "closed" })).toMatchObject({
        action: "wait",
        code: "status_not_reconcilable",
      });
    }
    expect(reconciles).toBe(1);
    expect(mergeEffects).toBe(0);
    expect(closeEffects).toBe(1);
  });

  it("reports automatic-merge prerequisites without attempting an integration", () => {
    const decision = decideDeliveryReconciler({
      status: "ready_to_integrate",
      headSha: "b".repeat(40),
      reviewer: "agent",
      reviewRound: 1,
      reviewMaxRounds: 5,
      readinessBlockers: ["auto_merge_disallowed", "target_branch_unprotected"],
      handoff: "staged",
      integrationTrigger: "automatic",
      integrationMode: "pull_request",
      hasPublicationBinding: true,
      publicationHeadSha: "b".repeat(40),
      pullRequestMerge: "automatic",
      pullRequestObservation: {
        ok: true,
        revision: "provider-open-1",
        observation: {
          url: "https://github.com/acme/project/pull/7",
          number: 7,
          repository: "acme/project",
          base: "main",
          head: "feature/reconciled-merge",
          headSha: "b".repeat(40),
          state: "open",
          isDraft: false,
          mergeable: "MERGEABLE",
          mergeStateStatus: "CLEAN",
          reviewDecision: "APPROVED",
          reviews: [],
          threads: [],
          checks: [],
          mergeCommitSha: null,
          observedAt: "2026-12-09T15:00:00Z",
        },
      },
    });

    expect(decision).toMatchObject({
      action: "wait",
      code: "readiness_blocked",
      blockers: ["auto_merge_disallowed", "target_branch_unprotected"],
      reason: expect.stringContaining("prerequisites remain blocked"),
    });
  });
});

function gitFixture(): { root: string; worktree: string; evidence: DeliveryEvidence; policy: DeliveryPolicy; remote: string } {
  const base = mkdtempSync(join(tmpdir(), "beads-delivery-workflow-"));
  paths.push(base);
  const remote = join(base, "remote.git");
  const root = join(base, "checkout");
  const worktree = join(base, "feature-worktree");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "-b", "main", root]);
  git(root, "config", "user.name", "Beads Test");
  git(root, "config", "user.email", "beads@example.invalid");
  git(root, "remote", "add", "origin", remote);
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "base");
  const expectedBaseSha = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-b", "feature", worktree);
  writeFileSync(join(worktree, "feature.txt"), "feature\n");
  git(worktree, "add", "feature.txt");
  git(worktree, "commit", "-m", "feature");
  const sourceSha = git(worktree, "rev-parse", "HEAD");
  const current = policy();
  const currentEvidence: DeliveryEvidence = {
    ...evidence(sourceSha),
    repository: { id: normalizeRepositoryIdentity(remote), root },
    target: { branch: "main", expectedBaseSha },
    worktree: { path: worktree, branch: "feature", verifiedAt: "2026-11-24T00:00:00Z" },
    primarySession: {
      session: { sessionKey: "agent:programador:primary" },
      linkedAt: "2026-11-24T00:00:00Z",
      verifiedWorktree: worktree,
    },
  };
  return { root, worktree, evidence: currentEvidence, policy: current, remote };
}

function observation(current: DeliveryPolicy, currentEvidence: DeliveryEvidence): DeliveryIntegrationObservation {
  return {
    status: "ready_to_integrate",
    assignee: "programador",
    policyState: policyState(current),
    evidence: currentEvidence,
  };
}

describe("delivery integration recovery", () => {
  it("refuses to overwrite an external PR-branch push and can prepare the saved work by merging it", async () => {
    const fixture = gitFixture();
    const current = { ...fixture.policy, integrationMode: "pull_request" as const };
    const branch = "feature";
    git(fixture.worktree, "push", "origin", branch);

    const external = join(fixture.root, "..", "external-checkout");
    execFileSync("git", ["clone", fixture.remote, external]);
    git(external, "config", "user.name", "External Writer");
    git(external, "config", "user.email", "external@example.invalid");
    git(external, "checkout", "-b", branch, `origin/${branch}`);
    writeFileSync(join(external, "external.txt"), "keep external commit\n");
    git(external, "add", "external.txt");
    git(external, "commit", "-m", "external correction");
    const externalSha = git(external, "rev-parse", "HEAD");
    git(external, "push", "origin", branch);

    const commands: string[] = [];
    const host = new GitDeliveryIntegrationHost(async (command, args, cwd) => {
      commands.push(`${command} ${args.join(" ")}`);
      return execFileSync(command, args, { cwd, encoding: "utf8" }).trim();
    });
    const preflight = await host.inspect({ evidence: fixture.evidence, policy: current });
    const refused = await host.publishPullRequest({
      evidence: fixture.evidence,
      policy: current,
      preflight,
      title: "Correction loop",
      body: "Fixture only",
    });

    expect(refused).toMatchObject({
      state: "failed",
      failure: "Git integration failed safely; inspect conflicts or the remote branch state",
    });
    expect(commands.filter((entry) => entry.includes(" push "))).toHaveLength(1);
    expect(commands.join("\n")).not.toMatch(/--force|--force-with-lease/);
    expect(git(fixture.worktree, "rev-parse", "HEAD")).toBe(fixture.evidence.implementation!.headSha);

    git(fixture.worktree, "fetch", "origin", branch);
    git(fixture.worktree, "merge", `origin/${branch}`);
    expect(git(fixture.worktree, "merge-base", "--is-ancestor", externalSha, "HEAD")).toBe("");
    expect(git(fixture.worktree, "status", "--porcelain")).toBe("");
    expect(await host.inspect({
      evidence: fixture.evidence,
      policy: current,
    })).toMatchObject({ sourceBranch: branch, worktreeClean: true });
  });

  it("records already-integrated work without invoking a merge and tolerates the advanced target", async () => {
    const fixture = gitFixture();
    // Record the result as already containing the source while the target has
    // advanced beyond the verification-time base.
    let merges = 0;
    const host: DeliveryIntegrationHost = {
      inspect: async () => ({
        repositoryId: fixture.evidence.repository.id,
        sourceSha: fixture.evidence.implementation!.headSha,
        sourceBranch: "feature",
        targetBranch: "main",
        targetSha: "ddddddd",
        worktreePath: fixture.worktree,
        worktreeClean: true,
        implementationAlreadyPresent: true,
      }),
      reconcile: async () => ({ state: "integrated", resultingSha: "ddddddd" }),
      directMerge: async () => { merges += 1; return { state: "integrated", resultingSha: "eeeeeee" }; },
      publishPullRequest: async () => ({ state: "failed", failure: "unexpected" }),
    };
    const result = await new DeliveryIntegrationCoordinator(host).integrate({
      expectedPolicyRevision: deliveryPolicyRevision(fixture.policy),
      expectedEvidenceRevision: "fixture",
      title: "Already integrated",
      body: "No new merge",
      authorized: true,
      reconcileOnly: true,
      observation: observation(fixture.policy, fixture.evidence),
    });
    expect(result).toMatchObject({ ok: true, state: "integrated", duplicate: true });
    expect(merges).toBe(0);
  });

  it("refuses record-integration when reconciliation cannot prove ancestry", async () => {
    const initial = evidence();
    const current = policy();
    let merges = 0;
    const host: DeliveryIntegrationHost = {
      inspect: async () => ({
        repositoryId: initial.repository.id,
        sourceSha: initial.implementation!.headSha,
        sourceBranch: "feature",
        targetBranch: "main",
        targetSha: initial.target.expectedBaseSha!,
        worktreePath: initial.worktree!.path,
        worktreeClean: true,
        implementationAlreadyPresent: false,
      }),
      reconcile: async () => ({ state: "failed", failure: "not_integrated:source_is_not_an_ancestor_of_target" }),
      directMerge: async () => { merges += 1; return { state: "integrated", resultingSha: "ccccccc" }; },
      publishPullRequest: async () => ({ state: "failed", failure: "unexpected" }),
    };
    const result = await new DeliveryIntegrationCoordinator(host).integrate({
      expectedPolicyRevision: deliveryPolicyRevision(current),
      expectedEvidenceRevision: "fixture",
      title: "Not integrated",
      body: "Record only",
      authorized: true,
      reconcileOnly: true,
      observation: observation(current, initial),
    });
    expect(result).toMatchObject({ ok: false, code: "not_already_integrated" });
    expect(merges).toBe(0);
  });

  it("integrates a disposable local repository without push and retains the primary work session", async () => {
    const fixture = gitFixture();
    expect(handoffDecision(fixture.policy, fixture.evidence, "in_progress", "ready_to_integrate")).toMatchObject({ allowed: true });
    const revision = deliveryPolicyRevision(fixture.policy);
    const result = await new DeliveryIntegrationCoordinator(new GitDeliveryIntegrationHost()).integrate({
      expectedPolicyRevision: revision,
      expectedEvidenceRevision: "fixture",
      title: "Disposable delivery",
      body: "A local fixture only",
      authorized: true,
      observation: observation(fixture.policy, fixture.evidence),
    });

    expect(result).toMatchObject({ ok: true, state: "integrated" });
    if (!result.ok) throw new Error(result.message);
    expect(result.evidence.primarySession).toEqual(fixture.evidence.primarySession);
    expect(git(fixture.root, "merge-base", "--is-ancestor", fixture.evidence.implementation!.headSha, "main")).toBe("");
    expect(git(fixture.worktree, "status", "--porcelain")).toBe("");
    expect(git(fixture.root, "for-each-ref", "--format=%(refname)", "refs/remotes/origin")).toBe("");
    expect(evaluateDeliveryCompletion({ policyState: policyState(fixture.policy), kind: "code", evidence: result.evidence }))
      .toEqual({ ready: true, blockers: [] });
  });

  it("reconciles an uncertain PR outcome after a coordinator restart before publishing again", async () => {
    const current = policy({ integrationMode: "pull_request" });
    const initial = evidence();
    let publishCount = 0;
    const host = (merged: boolean): DeliveryIntegrationHost => ({
      inspect: async () => ({
        repositoryId: initial.repository.id,
        sourceSha: initial.implementation!.headSha,
        sourceBranch: "feature",
        targetBranch: current.targetBranch,
        targetSha: initial.target.expectedBaseSha!,
        worktreePath: initial.worktree!.path,
        worktreeClean: true,
        implementationAlreadyPresent: false,
      }),
      reconcile: async (): Promise<DeliveryIntegrationHostResult> => merged
        ? {
            state: "integrated",
            resultingSha: "ccccccc",
            pullRequest: {
              url: "https://github.invalid/acme/project/pull/7",
              state: "merged",
              number: 7,
              mergeCommitSha: "ccccccc",
            },
          }
        : { state: "failed", failure: "not_integrated:open_pr" },
      directMerge: async () => ({ state: "failed", failure: "unexpected_direct_merge" }),
      publishPullRequest: async () => {
        publishCount += 1;
        return {
          state: "pending",
          pullRequest: { url: "https://github.invalid/acme/project/pull/7", state: "open", number: 7 },
        };
      },
    });
    const input = {
      expectedPolicyRevision: deliveryPolicyRevision(current),
      expectedEvidenceRevision: "fixture",
      title: "PR delivery",
      body: "Fixture PR receipt only",
      authorized: true,
      observation: observation(current, initial),
    };
    const published = await new DeliveryIntegrationCoordinator(host(false)).integrate(input);
    expect(published).toMatchObject({ ok: true, state: "pending" });
    expect(publishCount).toBe(1);
    if (!published.ok) throw new Error(published.message);
    expect(evaluateDeliveryCompletion({ policyState: policyState(current), kind: "code", evidence: published.evidence }))
      .toMatchObject({ ready: false, blockers: expect.arrayContaining(["integration_not_verified"]) });

    const recovered = await new DeliveryIntegrationCoordinator(host(true)).integrate({
      ...input,
      observation: observation(current, published.evidence),
    });
    expect(recovered).toMatchObject({ ok: true, state: "integrated" });
    expect(publishCount).toBe(1);
    if (recovered.ok) {
      expect(recovered.evidence.primarySession).toEqual(initial.primarySession);
      expect(evaluateDeliveryCompletion({ policyState: policyState(current), kind: "code", evidence: recovered.evidence }))
        .toEqual({ ready: true, blockers: [] });
    }
  });

  it("preserves additive evidence and refuses stale target or authority before an effect", async () => {
    const current = policy();
    const initial = { ...evidence(), futureOperatorNote: "keep" } as DeliveryEvidence & { futureOperatorNote: string };
    const roundTrip = JSON.parse(serializeDeliveryEvidence(initial, initial)) as Record<string, unknown>;
    expect(roundTrip.futureOperatorNote).toBe("keep");

    let effects = 0;
    const unavailableHost: DeliveryIntegrationHost = {
      inspect: async () => ({
        repositoryId: initial.repository.id,
        sourceSha: initial.implementation!.headSha,
        targetBranch: "main",
        targetSha: "ddddddd",
        worktreePath: initial.worktree!.path,
        worktreeClean: true,
        implementationAlreadyPresent: false,
      }),
      reconcile: async () => ({ state: "failed", failure: "not_integrated:fixture" }),
      directMerge: async () => {
        effects += 1;
        return { state: "integrated", resultingSha: "eeeeeee" };
      },
      publishPullRequest: async () => ({ state: "failed", failure: "unexpected_pr" }),
    };
    const targetConflict = await new DeliveryIntegrationCoordinator(unavailableHost).integrate({
      expectedPolicyRevision: deliveryPolicyRevision(current),
      expectedEvidenceRevision: "fixture",
      title: "Conflict",
      body: "No effect expected",
      authorized: true,
      observation: observation(current, initial),
    });
    expect(targetConflict).toMatchObject({ ok: false, code: "target_advanced" });
    const unauthorized = await new DeliveryIntegrationCoordinator(unavailableHost).integrate({
      expectedPolicyRevision: deliveryPolicyRevision(current),
      expectedEvidenceRevision: "fixture",
      title: "Unauthorized",
      body: "No effect expected",
      authorized: false,
      observation: observation(current, initial),
    });
    expect(unauthorized).toMatchObject({ ok: false, code: "authorization_required" });
    expect(effects).toBe(0);
  });
});
