import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { registerFactoryViewerGateway } from "./register.ts";
import {
  automaticSessionCleanupAllowed,
  bindPublicationWorkspace,
  deliverySourceWorktree,
  evaluateDeliveryCompletion,
  parseDeliveryEvidence,
  readDeliveryEvidenceMetadata,
  retainedDeliveryWorktrees,
  serializeDeliveryEvidence,
  type DeliveryEvidence,
} from "../delivery/delivery-evidence.ts";
import { deliveryEvidenceRevision } from "../delivery/delivery-transitions.ts";
import { DeliveryIntegrationCoordinator } from "../delivery/delivery-integration.ts";
import { GitDeliveryEvidenceHost } from "../delivery/delivery-evidence-writer.ts";
import { GitDeliveryIntegrationHost, normalizeRepositoryIdentity } from "../delivery/delivery-integration-host.ts";
import { nativeAutomationView } from "./native-pr-automation-view.ts";
import { createFactorySchedulerService } from "../scheduler/scheduler-service.ts";
import {
  deliveryPolicyConfigEntries,
  deliveryPolicyRevision,
  type DeliveryPolicy,
} from "../delivery/delivery-policy.ts";
import { createCachedFactoryRepository } from "../store/repository.ts";
import { repositoryFor } from "../test-support/repository.ts";
import { DETAIL, scratch, call, dependencies, resolution, setup } from "./fixtures.test-support.ts";

it.each([
  ["absent", "factory"],
  ["disabled", "factory"],
  ["enabled", "openclaw"],
  ["unknown", "openclaw"],
] as const)("projects native automation state %s with its owner", (state, owner) => {
  expect(nativeAutomationView(state)).toEqual({ state, owner });
});

it("coalesces the store-wide policy read across concurrent delivery status requests", async () => {
  const { registered } = setup();
  const responses = await Promise.all(Array.from({ length: 12 }, () =>
    call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]),
  ));

  expect(dependencies.reader.configCalls).toBe(1);
  // Every caller gets the same actionable blocked read (no verified source),
  // not an opaque error, and the policy read was still coalesced.
  expect(responses.every((response) =>
    response.ok &&
    (response.payload as { blockers?: string[] }).blockers?.includes("delivery_unreadable") === true,
  )).toBe(true);
});

it("invalidates a cached policy after a published store refresh", async () => {
  const { registered } = setup();
  const params = { workspaceId: "alpha", issueId: "fx-b1.1" };
  const scopes = ["operator.read", "ws:alpha"];

  await call(registered, "factory.viewer.delivery.status", params, scopes);
  await call(registered, "factory.viewer.snapshot.refresh", { workspaceId: "alpha" }, scopes);
  await call(registered, "factory.viewer.delivery.status", params, scopes);

  expect(dependencies.reader.configCalls).toBe(2);
});

it("accepts authored CHECK and REVIEW records for the session worktree head", async () => {
  dependencies.reader.configImpl = () => ({
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "true",
    "custom.delivery.review.reviewer": "either",
    "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
  });
  dependencies.reader.showImpl = () => [{
    ...(DETAIL as Array<Record<string, unknown>>)[0],
    status: "ready_to_integrate",
    metadata: { "factory.repo": "/repo" },
  }];
  const worktree = "/srv/openclaw/worktrees/example/ob-3i5.191";
  const branch = "openclaw/ob-3i5.191";
  const sha = "a9e7a6051e76".padEnd(40, "0");
  dependencies.reader.commentsImpl = () => [{
    id: "check-1",
    text: `PROGRESS: CHECK: ${sha.slice(0, 12)}: OK: verified`,
    created_at: "2026-11-26T00:00:00Z",
    author: "programador",
  }, {
    id: "review-1",
    text: `PROGRESS: REVIEW: ${sha.slice(0, 12)}: OK: approved`,
    created_at: "2026-11-26T00:01:00Z",
    author: "openclaw-reviewer:programador:agent:programador:reviewer",
  }];
  const inspect = vi.fn(async () => ({
    repositoryId: "github.com/acme/app",
    repositoryRoot: "/repo",
    sourceSha: sha,
    sourceBranch: branch,
    worktreePath: worktree,
    targetBranch: "main",
    targetSha: "f".repeat(40),
    commitsAhead: 1,
    worktreeClean: true,
  }));
  const { registered } = setup({
    deliveryEvidenceHost: { inspect, resolveCommit: async () => sha },
    resolvePrimarySession: () => ({
      session: { sessionKey: "agent:programador:primary", agentId: "programador" },
      linkedAt: "2026-11-26T00:00:00Z",
      actor: "openclaw-primary:programador:agent:programador:primary",
      runId: "run-implementation",
      verifiedWorktree: worktree,
      verifiedWorktreeBranch: branch,
      reviewer: {
        sessionKey: "agent:programador:reviewer",
        agentId: "programador",
        actor: "openclaw-reviewer:programador:agent:programador:reviewer",
        runId: "run-review",
        hasActiveRun: false,
      },
    }),
  });

  const response = await call(registered, "factory.viewer.delivery.status", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
  }, ["operator.read", "ws:alpha"]);

  expect(response.ok, JSON.stringify(response.error)).toBe(true);
  expect(response.payload).toMatchObject({
    headSha: sha,
    check: { sha, result: "OK", author: "programador" },
    review: { sha, result: "OK", author: "openclaw-reviewer:programador:agent:programador:reviewer" },
    blockers: expect.not.arrayContaining(["check_stale", "nothing_to_integrate"]),
  });
  expect(inspect).toHaveBeenCalledWith(expect.objectContaining({
    worktreePath: worktree,
    expectedSourceBranch: branch,
  }));
});

it("applies reviewed source evidence only to a host-covered publication head", async () => {
  dependencies.reader.configImpl = () => ({
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "pull_request",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "true",
    "custom.delivery.review.reviewer": "agent",
    "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
  });
  const reviewedSha = "a".repeat(40);
  const publishedSha = "b".repeat(40);
  const worktree = "/srv/openclaw/worktrees/example/ob-3i5.191-published";
  const evidence = {
    schemaVersion: 1 as const,
    repository: { id: "github.com/acme/app", root: "/repo" },
    target: { branch: "main", expectedBaseSha: "c".repeat(40) },
    worktree: { path: "/srv/openclaw/worktrees/example/ob-3i5.191", branch: "openclaw/ob-3i5.191", verifiedAt: "2026-11-26T00:00:00Z" },
    publication: {
      publishingSession: { sessionKey: "agent:programador:primary", agentId: "programador" },
      requestId: "request-1",
      pullRequestUrl: "https://github.com/acme/app/pull/7",
      repositoryId: "github.com/acme/app",
      workspace: { path: worktree, branch: "openclaw/ob-3i5.191", verifiedAt: "2026-11-26T00:01:00Z" },
      sourceSha: publishedSha,
      boundAt: "2026-11-26T00:01:00Z",
    },
    primarySession: {
      session: { sessionKey: "agent:programador:primary", agentId: "programador" },
      linkedAt: "2026-11-26T00:00:00Z",
      verifiedWorktree: worktree,
      verifiedWorktreeBranch: "openclaw/ob-3i5.191",
    },
    roleSessions: [],
    implementation: {
      run: { runId: "run-implementation", sessionKey: "agent:programador:primary" },
      headSha: reviewedSha,
      checks: [{ name: "test", status: "passed" as const }],
      limitations: [],
    },
  };
  dependencies.reader.showImpl = () => [{
    ...(DETAIL as Array<Record<string, unknown>>)[0],
    status: "ready_to_integrate",
    metadata: { "factory.repo": "/repo", openclawDelivery: serializeDeliveryEvidence(evidence) },
  }];
  dependencies.reader.commentsImpl = () => [{
    id: "check-1",
    text: `PROGRESS: CHECK: ${reviewedSha.slice(0, 12)}: OK: verified`,
    created_at: "2026-11-26T00:00:00Z",
  }, {
    id: "review-1",
    text: `PROGRESS: REVIEW: ${reviewedSha.slice(0, 12)}: OK: approved`,
    created_at: "2026-11-26T00:01:00Z",
    author: "openclaw-reviewer:programador:agent:programador:reviewer",
  }];
  const publishedHeadCovers = vi.fn(async () => true);
  const { registered } = setup({
    deliveryEvidenceHost: {
      inspect: async () => ({
        repositoryId: "github.com/acme/app",
        repositoryRoot: "/repo",
        sourceSha: publishedSha,
        sourceBranch: "openclaw/ob-3i5.191",
        worktreePath: worktree,
        targetBranch: "main",
        targetSha: "c".repeat(40),
        commitsAhead: 1,
        worktreeClean: true,
      }),
      resolveCommit: async () => reviewedSha,
      publishedHeadCovers,
    },
    deliveryGithubBotAllowlist: [],
    readPullRequestObservation: async () => ({
      pullRequestUrl: "https://github.com/acme/app/pull/7",
      revision: "pr:current",
      observation: {
        url: "https://github.com/acme/app/pull/7",
        number: 7,
        repository: "acme/app",
        base: "main",
        head: "openclaw/ob-3i5.191",
        headSha: publishedSha,
        state: "open",
        isDraft: false,
        mergeable: "MERGEABLE",
        mergeStateStatus: "BLOCKED",
        reviewDecision: "CHANGES_REQUESTED",
        reviews: [{
          id: "review:changes",
          author: "maintainer",
          authorAssociation: "MEMBER",
          state: "CHANGES_REQUESTED",
          commitId: publishedSha,
          submittedAt: "2026-11-26T00:02:00Z",
        }],
        threads: [],
        checks: [{ name: "unit", state: "PENDING", conclusion: null, url: null }],
        mergeCommitSha: null,
        observedAt: "2026-11-26T00:02:00Z",
      },
      handledReviewIds: ["review:handled"],
      handledThreadIds: [],
      lastObservedAt: "2026-11-26T00:02:00Z",
      nextPollAt: "2026-11-26T00:07:00Z",
      failures: 0,
    }),
    resolvePrimarySession: () => ({
      session: { sessionKey: "agent:programador:primary", agentId: "programador" },
      linkedAt: "2026-11-26T00:00:00Z",
      actor: "openclaw-primary:programador:agent:programador:primary",
      runId: "run-implementation",
      verifiedWorktree: worktree,
      verifiedWorktreeBranch: "openclaw/ob-3i5.191",
      reviewer: {
        sessionKey: "agent:programador:reviewer",
        agentId: "programador",
        actor: "openclaw-reviewer:programador:agent:programador:reviewer",
        runId: "run-review",
        hasActiveRun: false,
      },
    }),
  });

  const response = await call(registered, "factory.viewer.delivery.status", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
  }, ["operator.read", "ws:alpha"]);

  expect(response.ok, JSON.stringify(response.error)).toBe(true);
  expect(response.payload).toMatchObject({
    headSha: publishedSha,
    check: { sha: reviewedSha, result: "OK" },
    review: { sha: reviewedSha, result: "OK" },
    publication: { pullRequestUrl: "https://github.com/acme/app/pull/7" },
    pullRequestObservation: {
      ok: true,
      observation: { headSha: publishedSha, reviewDecision: "CHANGES_REQUESTED" },
    },
    pullRequestFindings: { actionableUnhandledCount: 1, handledCount: 1 },
    lastObservedAt: "2026-11-26T00:02:00Z",
    nextPollAt: "2026-11-26T00:07:00Z",
  });
  expect(publishedHeadCovers).toHaveBeenCalledWith({
    repositoryRoot: "/repo",
    reviewedSha,
    publishedSha,
    requestId: "request-1",
  });
});

it.each([
  { name: "agent", reviewer: "agent" as const, agentResult: "OK" as const, human: false, override: false },
  { name: "both", reviewer: "both" as const, agentResult: "OK" as const, human: true, override: false },
  { name: "human override", reviewer: "both" as const, agentResult: "FAILED" as const, human: true, override: true },
])("keeps CHECK and $name review evidence valid after publication workspace adoption", async (scenario) => {
  const root = join(scratch, `publication-e2e-${scenario.name.replaceAll(" ", "-")}`);
  const remote = join(scratch, `publication-e2e-${scenario.name.replaceAll(" ", "-")}.git`);
  const implementation = join(scratch, `implementation-${scenario.name.replaceAll(" ", "-")}`);
  const publication = join(scratch, `publication-${scenario.name.replaceAll(" ", "-")}`);
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "--bare", remote);
  git("init", "-b", "main", root);
  git("-C", root, "config", "user.name", "Factory E2E");
  git("-C", root, "config", "user.email", "factory-e2e@example.invalid");
  git("-C", root, "remote", "add", "origin", remote);
  writeFileSync(join(root, "README.md"), "base\n");
  git("-C", root, "add", "README.md");
  git("-C", root, "commit", "-m", "Base");
  const baseSha = git("-C", root, "rev-parse", "HEAD");
  const implementationBranch = "openclaw/fx-b1.1";
  git("-C", root, "worktree", "add", "-b", implementationBranch, implementation);
  writeFileSync(join(implementation, "feature.txt"), "feature\n");
  git("-C", implementation, "add", "feature.txt");
  git("-C", implementation, "commit", "-m", "Implement feature");
  const reviewedSha = git("-C", implementation, "rev-parse", "HEAD");
  const publicationBranch = "openclaw/fx-b1.1-publication";
  git("-C", root, "worktree", "add", "-b", publicationBranch, publication, reviewedSha);
  git("-C", publication, "commit", "--allow-empty", "-m",
    "Publish approved source\n\nOpenClaw-Publication: publication-request-1");
  const publishedSha = git("-C", publication, "rev-parse", "HEAD");

  const repositoryId = normalizeRepositoryIdentity(remote);
  const initialEvidence: DeliveryEvidence = {
    schemaVersion: 1,
    repository: { id: repositoryId, root },
    target: { branch: "main", expectedBaseSha: baseSha },
    worktree: {
      path: implementation,
      branch: implementationBranch,
      verifiedAt: "2026-12-09T10:00:00Z",
    },
    primarySession: {
      session: { sessionKey: "agent:programador:primary", agentId: "programador" },
      linkedAt: "2026-12-09T10:00:00Z",
      verifiedWorktree: implementation,
      verifiedWorktreeBranch: implementationBranch,
    },
    roleSessions: [],
    implementation: {
      run: { runId: "implementation-run", sessionKey: "agent:programador:primary" },
      headSha: reviewedSha,
      checks: [{ name: "npm test", command: "npm test", status: "passed" }],
      limitations: [],
    },
    integration: {
      mode: "pull_request",
      state: "pending",
      targetBranch: "main",
      sourceSha: publishedSha,
      pullRequest: { url: "https://github.invalid/acme/project/pull/1", state: "open", number: 1 },
    },
    integrationMode: "pull_request",
  };
  const bound = bindPublicationWorkspace(initialEvidence, {
    publishingSession: { sessionKey: "agent:programador:primary", agentId: "programador" },
    requestId: "publication-request-1",
    pullRequestUrl: "https://github.invalid/acme/project/pull/1",
    repositoryId,
    workspace: {
      path: publication,
      branch: publicationBranch,
      verifiedAt: "2026-12-09T10:05:00Z",
    },
    sourceSha: publishedSha,
    boundAt: "2026-12-09T10:05:00Z",
  });
  expect(bound.ok).toBe(true);
  if (!bound.ok) return;
  const evidence = bound.evidence;
  expect(evidence.primarySession).toMatchObject({
    verifiedWorktree: publication,
    verifiedWorktreeBranch: publicationBranch,
  });
  expect(deliverySourceWorktree(evidence)?.path).toBe(publication);
  expect(retainedDeliveryWorktrees(evidence).map((entry) => entry.path)).toEqual([
    implementation,
    publication,
  ]);

  const current: DeliveryPolicy = {
    schemaVersion: 2,
    integrationMode: "pull_request",
    targetBranch: "main",
    review: { required: true, reviewer: scenario.reviewer, independent: true, maxRounds: 5 },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit", handoff: "staged", recovery: "agent" },
    pullRequest: { merge: "manual", method: "merge" },
  };
  const currentRevision = deliveryPolicyRevision(current);
  dependencies.reader.configImpl = () => Object.fromEntries(
    deliveryPolicyConfigEntries(current).map(({ key, value }) => [key, value]),
  );
  const metadata = { "factory.repo": root, openclawDelivery: serializeDeliveryEvidence(evidence) };
  dependencies.reader.showImpl = () => [{
    ...(DETAIL as Array<Record<string, unknown>>)[0],
    status: "ready_to_integrate",
    assignee: "programador",
    metadata,
  }];
  const primaryActor = "openclaw-primary:programador:agent:programador:primary";
  const reviewerActor = "openclaw-reviewer:programador:agent:programador:reviewer";
  const operatorActor = "openclaw-operator:operator-1";
  const comments: Array<{ id: string; text: string; created_at: string; author?: string }> = [
    {
      id: "check-reviewed",
      text: `PROGRESS: CHECK: ${reviewedSha}: OK: npm test passed before publication`,
      created_at: "2026-12-09T10:01:00Z",
      author: primaryActor,
    },
    {
      id: "agent-review",
      text: `PROGRESS: REVIEW: ${reviewedSha}: ${scenario.agentResult}: ${scenario.agentResult === "OK" ? "agent approved" : "agent findings remain"}`,
      created_at: "2026-12-09T10:02:00Z",
      author: reviewerActor,
    },
  ];
  if (scenario.human) {
    comments.push({
      id: "human-review",
      text: `PROGRESS: REVIEW: ${reviewedSha}: OK: ${scenario.override ? "human override after findings" : "human approved"}`,
      created_at: "2026-12-09T10:03:00Z",
      author: operatorActor,
    });
  }
  dependencies.reader.commentsImpl = () => comments;
  const deliveryHost = new GitDeliveryEvidenceHost();
  const { registered } = setup({
    deliveryEvidenceHost: deliveryHost,
    resolvePrimarySession: () => ({
      session: { sessionKey: "agent:programador:primary", agentId: "programador" },
      linkedAt: evidence.primarySession!.linkedAt,
      actor: primaryActor,
      runId: "implementation-run",
      verifiedWorktree: evidence.primarySession!.verifiedWorktree,
      verifiedWorktreeBranch: evidence.primarySession!.verifiedWorktreeBranch,
      reviewer: {
        sessionKey: "agent:programador:reviewer",
        agentId: "programador",
        actor: reviewerActor,
        runId: "review-run",
        hasActiveRun: false,
      },
    }),
    humanReviewRegistry: {
      list: async () => scenario.human ? [{
        commentId: "human-review",
        operatorActor,
        override: scenario.override,
      }] : [],
    } as never,
  });
  const readStatus = () => call(registered, "factory.viewer.delivery.status", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
    refresh: true,
  }, ["operator.read", "ws:alpha"]);

  const published = await readStatus();
  expect(published.ok, JSON.stringify(published.error)).toBe(true);
  expect(published.payload).toMatchObject({
    ready: true,
    headSha: publishedSha,
    check: { sha: reviewedSha, result: "OK", author: primaryActor },
    agentReview: { sha: reviewedSha, result: scenario.agentResult, author: reviewerActor },
    effectiveReview: { sha: reviewedSha, result: "OK" },
    integration: { state: "pending", pullRequest: { state: "open" } },
  });
  if (scenario.human) {
    expect(published.payload).toMatchObject({
      humanReview: {
        sha: reviewedSha,
        result: "OK",
        author: operatorActor,
        ...(scenario.override ? { override: true } : {}),
      },
      effectiveReview: {
        sha: reviewedSha,
        commentId: "human-review",
        result: "OK",
      },
    });
  } else {
    expect(published.payload).toMatchObject({
      effectiveReview: { sha: reviewedSha, commentId: "agent-review", result: "OK" },
    });
  }

  const completion = evaluateDeliveryCompletion({
    policyState: {
      status: "initialized",
      policy: current,
      revision: currentRevision,
      defaultsApplied: [],
      unknownKeys: [],
      migrationAvailable: false,
    },
    kind: "code",
    evidence,
  });
  expect(completion.ready).toBe(false);
  expect(completion.blockers).toContain("integration_not_verified");
  expect(automaticSessionCleanupAllowed(completion)).toBe(false);

  git("-C", publication, "commit", "--allow-empty", "-m", "Unreviewed follow-up");
  const changedSha = git("-C", publication, "rev-parse", "HEAD");
  const stale = await readStatus();
  expect(stale.payload).toMatchObject({
    ready: false,
    headSha: changedSha,
    blockers: expect.arrayContaining([
      "check_stale",
      "check_source_stale",
      "agent_review_source_stale",
    ]),
  });
  comments.push({
    id: "check-changed",
    text: `PROGRESS: CHECK: ${changedSha}: OK: follow-up tests passed`,
    created_at: "2026-12-09T10:06:00Z",
    author: primaryActor,
  });
  const checkOnly = await readStatus();
  expect(checkOnly.payload).toMatchObject({
    ready: false,
    headSha: changedSha,
    check: { sha: changedSha, result: "OK" },
    blockers: expect.arrayContaining(["check_source_stale", "agent_review_source_stale"]),
    staleReview: { sha: reviewedSha },
  });
  expect((checkOnly.payload as { effectiveReview?: unknown }).effectiveReview).toBeUndefined();
  expect((checkOnly.payload as { review?: unknown }).review).toBeUndefined();
  expect((checkOnly.payload as { blockers: string[] }).blockers).toEqual(expect.arrayContaining(
    scenario.reviewer === "both"
      ? ["review_agent_missing", "review_human_missing"]
      : ["review_missing"],
  ));
  if (scenario.human) {
    expect((checkOnly.payload as { blockers: string[] }).blockers).toContain("human_review_source_stale");
  }

  // The published binding and both checkout records remain recoverable while
  // the PR is open, even after the extra commit invalidates readiness.
  expect(readDeliveryEvidenceMetadata(metadata).status).toBe("valid");
  expect(retainedDeliveryWorktrees(evidence)).toHaveLength(2);
});

it("reads each ticket's delivery state once until store or Git refresh", async () => {
  vi.useFakeTimers();
  try {
    let clock = 1_000;
    dependencies.reader.configImpl = () => ({
      "custom.delivery.schema_version": "1",
      "custom.delivery.integration_mode": "direct_merge",
      "custom.delivery.target_branch": "main",
      "custom.delivery.review.required": "false",
      "custom.delivery.review.reviewer": "either",
      "custom.delivery.review.independent": "false",
      "custom.delivery.cleanup.after_integration": "manual",
    });
    dependencies.reader.showImpl = () => [{
      ...(DETAIL as Array<Record<string, unknown>>)[0],
      status: "ready_to_integrate",
      metadata: { "factory.repo": "/repo" },
    }];
    let sourceSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    dependencies.reader.commentsImpl = () => [{
      id: "check-1",
      text: `PROGRESS: CHECK: ${sourceSha.slice(0, 12)}: OK: verified`,
      created_at: "2026-11-25T00:00:00Z",
    }];
    const inspect = vi.fn(async () => ({
      repositoryId: "github.com/acme/app",
      repositoryRoot: "/repo",
      sourceSha,
      sourceBranch: "feature",
      worktreePath: "/repo-work",
      targetBranch: "main",
      targetSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      worktreeClean: true,
    }));
    const previewInspect = vi.fn(async () => ({
      repositoryId: "github.com/acme/app",
      sourceSha,
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      worktreePath: "/repo-work",
      worktreeClean: true,
      implementationAlreadyPresent: false,
    }));
    const coordinator = new DeliveryIntegrationCoordinator({
      inspect: previewInspect,
      reconcile: async () => ({ state: "failed", failure: "not_integrated:none" }),
      directMerge: async () => ({ state: "integrated", resultingSha: "ccccccc" }),
      publishPullRequest: async () => ({ state: "failed", failure: "unused" }),
    });
    const repository = createCachedFactoryRepository(repositoryFor(dependencies.reader), {
      now: () => clock,
      deliveryTtlMs: 60_000,
    });
    const baseRead = dependencies.reader.read.bind(dependencies.reader);
    const readSpawns = vi.fn(baseRead);
    dependencies.reader.read = readSpawns;
    await repository.body("alpha", "fx-b1.1");
    await repository.comments("alpha", "fx-b1.1");
    readSpawns.mockClear();
    const { registered } = setup({
      repository,
      integrationCoordinator: coordinator,
      deliveryEvidenceHost: {
        inspect,
        resolveCommit: async () => sourceSha,
      },
      resolvePrimarySession: () => ({
        session: { sessionKey: "agent:programador:primary" },
        linkedAt: "2026-11-25T00:00:00Z",
        verifiedWorktree: "/repo-work",
      }),
    });
    const params = { workspaceId: "alpha", issueId: "fx-b1.1" };
    const scopes = ["operator.read", "ws:alpha"];

    await Promise.all([
      ...Array.from({ length: 500 }, () => call(registered, "factory.viewer.delivery.status", params, scopes)),
      ...Array.from({ length: 500 }, () =>
        call(registered, "factory.viewer.delivery.integration.preview", params, scopes)),
    ]);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(previewInspect).toHaveBeenCalledTimes(1);
    expect(dependencies.reader.configCalls).toBe(1);
    expect(readSpawns.mock.calls.length).toBeLessThanOrEqual(2);

    sourceSha = "cccccccccccccccccccccccccccccccccccccccc";
    clock += 59_999;
    await call(registered, "factory.viewer.delivery.status", params, scopes);
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(previewInspect).toHaveBeenCalledTimes(1);
    clock += 2;
    const refreshed = await call(registered, "factory.viewer.delivery.status", params, scopes);
    expect(refreshed.ok, JSON.stringify(refreshed.error)).toBe(true);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(previewInspect).toHaveBeenCalledTimes(1);
    expect(refreshed.payload).toMatchObject({ headSha: sourceSha });
    await call(registered, "factory.viewer.delivery.integration.preview", params, scopes);
    expect(previewInspect).toHaveBeenCalledTimes(2);

    await call(registered, "factory.viewer.snapshot.refresh", { workspaceId: "alpha" }, scopes);
    repository.observeSnapshot({
      workspaceId: "alpha",
      versions: new Map([["fx-b1.1", "2026-11-26T00:00:00Z"]]),
    });
    await call(registered, "factory.viewer.delivery.status", params, scopes);
    await call(registered, "factory.viewer.delivery.integration.preview", params, scopes);
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(previewInspect).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});

it.each(["queue_full", "queue_timeout"])(
  "maps %s delivery-policy saturation to retryable BUSY",
  async (code) => {
    dependencies.reader.configError = { code, message: "read queue refused" };
    const { registered } = setup();
    const response = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);

    expect(response).toMatchObject({
      ok: false,
      error: { code: "BUSY", message: "The board is busy; retrying" },
    });
  },
);

it("keeps genuine delivery-policy failures UNAVAILABLE", async () => {
  dependencies.reader.configError = { code: "command_failed", message: "bd exited" };
  const { registered } = setup();
  const response = await call(registered, "factory.viewer.delivery.status", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
  }, ["operator.read", "ws:alpha"]);

  expect(response).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
});

it("aggregates busy delivery failures into one burst diagnostic", async () => {
  vi.useFakeTimers();
  try {
    dependencies.reader.configError = { code: "queue_full", message: "read queue refused" };
    const warn = vi.fn();
    const { registered } = setup({
      log: { warn },
      readQueueDepth: () => ({ active: 2, queued: 8 }),
    });
    await Promise.all(Array.from({ length: 6 }, () =>
      call(registered, "factory.viewer.delivery.status", {
        workspaceId: "alpha",
        issueId: "fx-b1.1",
      }, ["operator.read", "ws:alpha"]),
    ));
    expect(warn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "factory: delivery read burst busy workspace=alpha rejected=6 queue_depth=8 active=2",
    );
  } finally {
    vi.useRealTimers();
  }
});

describe("delivery requirement settings", () => {
  /**
   * The editor needs the ticket override, the board default and the resolved
   * requirements in one read: a card cannot carry the board default because a
   * board epic is a container, not a card.
   */
  const store: Record<string, unknown> = {
    "fx-board": {
      id: "fx-board",
      status: "open",
      issue_type: "epic",
      metadata: {
        openclawFactory: { kind: "board", schemaVersion: 1, board: { key: "ops" } },
        "factory.requireIntegration": false,
      },
    },
    "fx-child": {
      id: "fx-child",
      status: "open",
      issue_type: "task",
      title: "Child",
      priority: 2,
      parent: "fx-board",
      labels: [],
      metadata: { "factory.requireVerification": false },
    },
    "fx-invalid": {
      id: "fx-invalid",
      status: "open",
      issue_type: "task",
      title: "Invalid",
      priority: 2,
      parent: "fx-board",
      labels: [],
      metadata: { "factory.requireIntegration": "yes" },
    },
  };

  function requirementSetup(configured = true) {
    dependencies.reader.showFor = (id) => (store[id] ? [store[id]] : []);
    dependencies.reader.configImpl = () => (configured
      ? {
          "custom.delivery.schema_version": "1",
          "custom.delivery.integration_mode": "direct_merge",
          "custom.delivery.target_branch": "main",
          "custom.delivery.review.required": "false",
          "custom.delivery.review.reviewer": "either",
          "custom.delivery.review.independent": "false",
          "custom.delivery.cleanup.after_integration": "manual",
        }
      : {});
    return setup();
  }

  const read = (registered: ReturnType<typeof setup>["registered"], issueId: string) =>
    call(registered, "factory.viewer.delivery.requirements", {
      workspaceId: "alpha",
      issueId,
    }, ["operator.read", "ws:alpha"]);

  it("resolves ticket overrides over board defaults", async () => {
    const { registered } = requirementSetup();
    const response = await read(registered, "fx-child");
    expect(response.ok).toBe(true);
    expect(response.payload).toMatchObject({
      issueId: "fx-child",
      policy: "initialized",
      overrides: { requireVerification: false },
      board: { id: "fx-board", requireIntegration: false },
      requirements: { verification: false, integration: false, review: false, mode: "none" },
    });
  });

  it("reports a board-only default as inherited", async () => {
    const { registered } = requirementSetup();
    store["fx-plain"] = {
      id: "fx-plain",
      status: "open",
      issue_type: "task",
      title: "Plain",
      priority: 2,
      parent: "fx-board",
      labels: [],
      metadata: {},
    };
    const response = await read(registered, "fx-plain");
    expect(response.payload).toMatchObject({
      overrides: {},
      board: { id: "fx-board", requireIntegration: false },
      requirements: { verification: true, integration: false, mode: "none" },
    });
  });

  it("diagnoses an invalid override instead of interpreting it", async () => {
    const { registered } = requirementSetup();
    const response = await read(registered, "fx-invalid");
    expect(response.payload).toMatchObject({
      overrides: {},
      requirements: {
        integration: false,
        diagnostic: "factory.requireIntegration must be a boolean",
      },
    });
  });

  it("answers without resolved requirements when no policy is configured", async () => {
    const { registered } = requirementSetup(false);
    const response = await read(registered, "fx-child");
    expect(response.ok).toBe(true);
    const payload = response.payload as Record<string, unknown>;
    expect(payload.policy).toBe("uninitialized");
    expect(payload.requirements).toBeUndefined();
    expect(payload.overrides).toEqual({ requireVerification: false });
  });

  it("rejects unknown parameters", async () => {
    const { registered } = requirementSetup();
    const response = await call(registered, "factory.viewer.delivery.requirements", {
      workspaceId: "alpha",
      issueId: "fx-child",
      sourceOverride: {},
    }, ["operator.read", "ws:alpha"]);
    expect(response.error?.code).toBe("INVALID_REQUEST");
  });
});

describe("bulk delivery requirements", () => {
  /**
   * ticket: A board with N open cards must resolve requirements with one policy
   * read and one snapshot read, not one store read per card.
   */
  const BOARD = "fx-bulk-board";
  const policyConfig = {
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "false",
    "custom.delivery.review.reviewer": "either",
    "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
  };
  const scopes = ["operator.read", "ws:alpha"];
  let rows: Record<string, unknown>[];

  const boardRow = (overrides: Record<string, unknown> = {}) => ({
    id: BOARD,
    title: "Bulk board",
    issue_type: "epic",
    status: "open",
    priority: 0,
    labels: [],
    metadata: {
      openclawFactory: {
        kind: "board",
        schemaVersion: 1,
        board: { key: "bulk" },
      },
      "factory.requireIntegration": false,
    },
    dependency_count: 0,
    dependent_count: 0,
    comment_count: 0,
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
    ...overrides,
  });

  const cardRow = (index: number, overrides: Record<string, unknown> = {}) => ({
    id: `fx-bulk-${index}`,
    title: `Card ${index}`,
    issue_type: "task",
    status: "open",
    priority: 2,
    labels: [],
    parent: BOARD,
    dependency_count: 0,
    dependent_count: 0,
    comment_count: 0,
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
    metadata: {},
    ...overrides,
  });

  const issueIds = () => Array.from({ length: 20 }, (_, index) => `fx-bulk-${index + 1}`);

  const bulk = (
    registered: ReturnType<typeof setup>["registered"],
    ids: string[],
    extra: Record<string, unknown> = {},
  ) => call(registered, "factory.viewer.delivery.requirements.bulk", {
    workspaceId: "alpha",
    issueIds: ids,
    ...extra,
  }, scopes);

  const entriesOf = (response: { payload?: unknown }) =>
    (response.payload as {
      byIssueId: Record<string, {
        overrides: Record<string, unknown>;
        board: Record<string, unknown>;
        requirements?: Record<string, unknown>;
      }>;
    }).byIssueId;

  beforeEach(() => {
    rows = [boardRow(), ...issueIds().map((_, index) => cardRow(index + 1, index === 0
      ? { metadata: { "factory.requireVerification": false } }
      : {}))];
    dependencies.reader.listImpl = () => rows;
    dependencies.reader.configImpl = () => policyConfig;
    dependencies.reader.showFor = (id) => rows.filter((row) => row.id === id);
  });

  it("answers 20 tickets with one policy read, one list read and no show", async () => {
    const { registered } = setup();
    const listCalls = dependencies.reader.listCalls.length;
    const response = await bulk(registered, issueIds());

    expect(response.ok).toBe(true);
    expect(dependencies.reader.configCalls).toBe(1);
    expect(dependencies.reader.listCalls.length - listCalls).toBe(1);
    expect(dependencies.reader.showCalls).toBe(0);
    expect((response.payload as { policy: string }).policy).toBe("initialized");
    const entries = entriesOf(response);
    expect(Object.keys(entries).sort()).toEqual(issueIds().sort());
    for (const id of issueIds()) {
      expect(entries[id]?.requirements).toMatchObject({
        verification: id !== "fx-bulk-1",
        integration: false,
        review: false,
        mode: "none",
      });
      expect(entries[id]?.board).toEqual({ id: BOARD, requireIntegration: false });
    }
    expect(entries["fx-bulk-1"]?.overrides).toEqual({ requireVerification: false });
    expect(entries["fx-bulk-2"]?.overrides).toEqual({});
  });

  it("serves a cached resolution as the same payload", async () => {
    const { registered } = setup({
      repository: createCachedFactoryRepository(repositoryFor(dependencies.reader)),
    });
    const first = await bulk(registered, issueIds());
    const second = await bulk(registered, issueIds());

    expect(first.ok).toBe(true);
    expect(second.payload).toEqual(first.payload);
    // The policy is cached by revision and the requirements entry is reused, so
    // neither the config read nor the list read runs again.
    expect(dependencies.reader.configCalls).toBe(1);
    expect(dependencies.reader.listCalls.length).toBe(1);
    expect(entriesOf(second)["fx-bulk-2"]).toBe(entriesOf(first)["fx-bulk-2"]);
  });

  it("invalidates a cached ticket when its store version changes", async () => {
    const { registered } = setup();
    await bulk(registered, ["fx-bulk-2"]);
    rows = rows.map((row) => row.id === "fx-bulk-2"
      ? { ...row, updated_at: "2026-11-21T08:00:00Z", metadata: { "factory.requireVerification": false } }
      : row);
    await call(registered, "factory.viewer.snapshot.refresh", { workspaceId: "alpha" }, scopes);

    const response = await bulk(registered, ["fx-bulk-2"]);
    expect(entriesOf(response)["fx-bulk-2"]?.overrides).toEqual({ requireVerification: false });
    expect(entriesOf(response)["fx-bulk-2"]?.requirements).toMatchObject({ verification: false });
  });

  it("invalidates cached requirements on a successful write", async () => {
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
    });
    const first = await bulk(registered, ["fx-bulk-2"]);
    expect(entriesOf(first)["fx-bulk-2"]?.requirements).toMatchObject({ integration: false });

    // A board default changes out of band and the snapshot republishes it
    // without a new board version: only the write invalidation can drop the
    // card's cached resolution.
    rows = rows.map((row) => row.id === BOARD
      ? { ...row, metadata: { ...(row.metadata as Record<string, unknown>), "factory.requireIntegration": true } }
      : row);
    await call(registered, "factory.viewer.snapshot.refresh", { workspaceId: "alpha" }, scopes);
    const write = await call(registered, "factory.write.issue.comment", {
      workspaceId: "alpha",
      issueId: "fx-bulk-2",
      text: "note",
    }, ["operator.write", "ws:alpha"]);
    expect(write.ok, JSON.stringify(write.error)).toBe(true);

    const second = await bulk(registered, ["fx-bulk-2"]);
    expect(entriesOf(second)["fx-bulk-2"]?.board).toEqual({ id: BOARD, requireIntegration: true });
    expect(entriesOf(second)["fx-bulk-2"]?.requirements).toMatchObject({ integration: true });
  });

  it("reports ids the snapshot does not carry instead of reading them", async () => {
    const { registered } = setup();
    const response = await bulk(registered, ["fx-bulk-1", "fx-absent"]);
    const payload = response.payload as { byIssueId: Record<string, unknown>; missing?: string[] };

    expect(response.ok).toBe(true);
    expect(payload.byIssueId["fx-bulk-1"]).toBeDefined();
    expect(payload.missing).toEqual(["fx-absent"]);
    expect(dependencies.reader.showCalls).toBe(0);
  });

  it("matches the single-ticket payload it replaces", async () => {
    const { registered } = setup();
    const response = await bulk(registered, ["fx-bulk-1"]);
    const single = await call(registered, "factory.viewer.delivery.requirements", {
      workspaceId: "alpha",
      issueId: "fx-bulk-1",
    }, scopes);
    const entry = entriesOf(response)["fx-bulk-1"];

    expect(single.payload).toEqual({
      schemaVersion: 1,
      workspaceId: "alpha",
      issueId: "fx-bulk-1",
      ...entry,
    });
  });

  it("rejects malformed requests", async () => {
    const { registered } = setup();
    for (const params of [
      { workspaceId: "alpha" },
      { workspaceId: "alpha", issueIds: [] },
      { workspaceId: "alpha", issueIds: [7] },
      { workspaceId: "alpha", issueIds: ["fx-bulk-1"], refresh: "yes" },
      { workspaceId: "alpha", issueIds: ["fx-bulk-1"], unexpected: true },
    ]) {
      const response = await call(registered, "factory.viewer.delivery.requirements.bulk", params, scopes);
      expect(response.error?.code, JSON.stringify(params)).toBe("INVALID_REQUEST");
    }
  });
});

describe("delivery transition guard on factory.write.issue.status", () => {
  const POLICY = {
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "false",
    "custom.delivery.review.reviewer": "either",
    "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
  };

  function guarded() {
    const writes: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => {
          writes.push(request);
          return { ok: true, value: null, durationMs: 1 };
        },
      },
    });
    const close = (extra: Record<string, unknown> = {}) =>
      call(
        registered,
        "factory.write.issue.status",
        {
          workspaceId: "alpha",
          issueId: "fx-b1.1",
          status: "closed",
          expectedStatus: "in_progress",
          ...extra,
        },
        ["operator.write", "ws:alpha"],
      );
    return { writes, close, registered };
  }

  it("allows explicit closure while the store has no delivery policy", async () => {
    const { writes, close } = guarded();
    const response = await close();
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(writes).toMatchObject([{ kind: "status", status: "closed", expectedStatus: "in_progress" }]);
  });

  it("allows explicit closure of in-review code work without integration evidence", async () => {
    dependencies.reader.configImpl = () => POLICY;
    dependencies.reader.showImpl = () => [{
      ...(DETAIL as Array<Record<string, unknown>>)[0],
      status: "in_review",
      metadata: { "factory.repo": "/repo" },
    }];
    const { writes, close } = guarded();
    const response = await close({ expectedStatus: "in_review" });
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(writes).toMatchObject([{ kind: "status", status: "closed", expectedStatus: "in_review" }]);
  });

  it("refuses a stale close guard before the dedicated close command", async () => {
    dependencies.reader.showImpl = () => [{
      ...(DETAIL as Array<Record<string, unknown>>)[0],
      status: "blocked",
      metadata: { "factory.repo": "/repo" },
    }];
    const { writes, close } = guarded();
    const response = await close({ expectedStatus: "open" });
    expect(response).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", message: expect.stringContaining("status is now blocked") },
    });
    expect(writes).toEqual([]);
  });

  it("guards no-checkout closure on task CHECK or completion evidence", async () => {
    dependencies.reader.configImpl = () => POLICY;
    dependencies.reader.showImpl = () => [{
      ...(DETAIL as Array<Record<string, unknown>>)[0],
      status: "in_progress",
      metadata: { "factory.integration": "none" },
    }];
    const { writes, close } = guarded();
    expect((await close()).error?.code).toBe("DELIVERY_BLOCKED");
    dependencies.reader.commentsImpl = () => [{
      id: "comment-1",
      text: "PROGRESS: CHECK: task: OK: verified cluster state; limitations: none",
      created_at: "2026-12-17T18:00:00Z",
    }];
    expect((await close()).error?.code).toBe("DELIVERY_BLOCKED");
    dependencies.reader.commentsImpl = () => [{
      id: "comment-1",
      text: "PROGRESS: CHECK: task: OK: verified cluster state; limitations: none",
      created_at: "2026-12-17T18:00:00Z",
    }, {
      id: "comment-2",
      text: "PROGRESS: DELIVERY: VERIFIED: result=cluster state verified: limitations=none",
      created_at: "2026-12-17T18:01:00Z",
    }];
    expect((await close()).ok).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("surfaces genuine store refusal from an explicit closure", async () => {
    dependencies.reader.showImpl = () => [{
      ...(DETAIL as Array<Record<string, unknown>>)[0],
      status: "in_review",
      metadata: { "factory.repo": "/repo" },
    }];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => ({
          ok: false as const,
          error: { code: "conflict", message: "open child refused" },
          durationMs: 1,
          request,
        }),
      },
    });
    const response = await call(registered, "factory.write.issue.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      status: "closed",
      expectedStatus: "in_review",
    }, ["operator.write", "ws:alpha"]);
    expect(response).toMatchObject({
      ok: false,
      error: { code: "CONFLICT", message: "open child refused" },
    });
  });

  it("refuses a handoff without evidence but leaves ungoverned statuses alone", async () => {
    dependencies.reader.configImpl = () => POLICY;
    const { writes, close } = guarded();
    expect((await close({ status: "ready_to_integrate" })).error?.code).toBe("DELIVERY_BLOCKED");
    expect(writes).toEqual([]);
    expect((await close({ status: "blocked" })).ok).toBe(true);
    expect(writes).toHaveLength(1);
  });

  it("reports a stale evidence revision as a conflict", async () => {
    dependencies.reader.configImpl = () => POLICY;
    const { writes, close } = guarded();
    const response = await close({ status: "ready_to_integrate", expectedEvidenceRevision: "stale" });
    expect(response.error?.code).toBe("CONFLICT");
    expect(writes).toEqual([]);
  });
});

describe("broker publication binding", () => {
  it("records the broker workspace without replacing the implementation checkout", async () => {
    const evidence = {
      schemaVersion: 1,
      repository: { id: "github.com/acme/app", root: "/repo" },
      target: { branch: "main" },
      worktree: { path: "/repo-work", branch: "feature" },
      primarySession: {
        session: { sessionKey: "agent:programador:primary" },
        linkedAt: "2026-11-23T00:00:00Z",
      },
      roleSessions: [],
      implementation: {
        run: { runId: "run-1" },
        headSha: "bbbbbbb",
        checks: [{ name: "test", status: "passed" }],
        limitations: [],
      },
    };
    dependencies.reader.showImpl = () => [{
      id: "fx-b1.1", status: "ready_to_integrate", assignee: "programador", issue_type: "task",
      metadata: { openclawDelivery: evidence },
    }];
    const writes: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => ({ ok: true, value: writes.push(request), durationMs: 1 }),
      },
      inspectWorktree: async () => ({ ok: true, dirty: false, branch: "openclaw/published", currentBranch: "openclaw/published" }),
    });
    const state = readDeliveryEvidenceMetadata({ openclawDelivery: evidence });
    const response = await call(registered, "factory.write.delivery.publication", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      expectedEvidenceRevision: deliveryEvidenceRevision(state),
      publishingSession: { sessionKey: "agent:programador:primary" },
      requestId: "request-1",
      pullRequestUrl: "https://github.com/acme/app/pull/7",
      repositoryId: "github.com/acme/app",
      workspacePath: "/repo-published",
      branch: "openclaw/published",
      sourceSha: "ccccccc",
      boundAt: "2026-11-23T00:10:00Z",
    }, ["operator.write", "ws:alpha"]);
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(writes).toHaveLength(1);
    const request = writes[0] as { evidence: string };
    const persisted = parseDeliveryEvidence(request.evidence);
    expect(persisted.status).toBe("valid");
    if (persisted.status !== "valid") return;
    expect(persisted.evidence.worktree?.path).toBe("/repo-work");
    expect(persisted.evidence.publication).toMatchObject({
      requestId: "request-1",
      workspace: { path: "/repo-published", branch: "openclaw/published" },
      sourceSha: "ccccccc",
    });
  });
});

describe("verified integration", () => {
  const policy: DeliveryPolicy = {
    schemaVersion: 1,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
  };

  it("closes only after a host-confirmed target commit and persisted evidence", async () => {
    const evidence = {
      schemaVersion: 1,
      repository: { id: "github.com/acme/app", root: "/repo" },
      target: { branch: "main", expectedBaseSha: "aaaaaaa" },
      worktree: { path: "/repo-work", branch: "feature" },
      primarySession: {
        session: { sessionKey: "agent:programador:primary" },
        linkedAt: "2026-11-23T00:00:00Z",
      },
      roleSessions: [],
      implementation: {
        run: { runId: "run-1" },
        headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        checks: [{ name: "test", status: "passed" }],
        limitations: [],
      },
    };
    dependencies.reader.configImpl = () => ({
      "custom.delivery.schema_version": "1",
      "custom.delivery.integration_mode": "direct_merge",
      "custom.delivery.target_branch": "main",
      "custom.delivery.review.required": "false",
      "custom.delivery.review.reviewer": "either",
      "custom.delivery.review.independent": "false",
      "custom.delivery.cleanup.after_integration": "manual",
      "custom.delivery.integration.execution": "manual",
      "custom.delivery.integration.trigger": "explicit",
      "custom.delivery.revision": deliveryPolicyRevision(policy),
    });
    dependencies.reader.showImpl = () => [{
      id: "fx-b1.1", status: "ready_to_integrate", assignee: "programador", issue_type: "task",
      metadata: { "factory.repo": "/repo", openclawDelivery: evidence },
    }];
    dependencies.reader.commentsImpl = () => [{
      id: "comment-1",
      text: "PROGRESS: CHECK: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: OK: tests passed",
      created_at: "2026-11-24T00:00:00Z",
    }];
    const writes: unknown[] = [];
    const coordinator = new DeliveryIntegrationCoordinator({
      inspect: async () => ({
        repositoryId: "github.com/acme/app",
        sourceSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        sourceBranch: "feature",
        targetBranch: "main",
        targetSha: "aaaaaaa",
        worktreePath: "/repo-work",
        worktreeClean: true,
        implementationAlreadyPresent: false,
      }),
      reconcile: async () => ({ state: "failed", failure: "not_integrated:none" }),
      directMerge: async () => ({ state: "integrated", resultingSha: "ccccccc" }),
      publishPullRequest: async () => ({ state: "failed", failure: "unused" }),
    });
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => ({ ok: true, value: writes.push(request), durationMs: 1 }),
      },
      integrationCoordinator: coordinator,
      deliveryEvidenceHost: {
        inspect: async () => ({
          repositoryId: "github.com/acme/app",
          repositoryRoot: "/repo",
          sourceSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          sourceBranch: "feature",
          worktreePath: "/repo-work",
          targetBranch: "main",
          targetSha: "aaaaaaa",
          worktreeClean: true,
        }),
        resolveCommit: async () => "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      },
      resolvePrimarySession: () => undefined,
      reconcileCustody: async () => ({
        state: "verified",
        primary: {
          session: { sessionKey: "agent:programador:primary" },
          linkedAt: "2026-11-23T00:00:00Z",
          verifiedWorktree: "/repo-work",
        },
      }),
    });
    const state = readDeliveryEvidenceMetadata({ openclawDelivery: evidence });

    const response = await call(registered, "factory.write.delivery.integration", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      expectedEvidenceRevision: deliveryEvidenceRevision(state),
      expectedPolicyRevision: deliveryPolicyRevision(policy),
      title: "Deliver feature",
      body: "Verified feature",
    }, ["operator.write", "ws:alpha"]);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({ state: "integrated" });
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ kind: "comment", text: expect.stringContaining("PROGRESS: DELIVERY: INTEGRATED:") });
    expect(writes[1]).toMatchObject({
      kind: "delivery",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      status: "closed",
    });
  });
});

describe("operator source override", () => {
  const overrideBranch = "openclaw/fx-b1.1";
  const overrideWorktree = "/worktrees/fx-b1.1";
  const sourceSha = "d".repeat(40);
  const targetSha = "a".repeat(40);
  const scopes = ["operator.read", "ws:alpha"];

  const configurePolicy = (): DeliveryPolicy => {
    const policy: DeliveryPolicy = {
      schemaVersion: 1,
      integrationMode: "direct_merge",
      targetBranch: "main",
      review: { required: false, reviewer: "either", independent: false },
      cleanup: { afterIntegration: "manual" },
      integration: { execution: "manual", trigger: "explicit" },
    };
    dependencies.reader.configImpl = () => ({
      "custom.delivery.schema_version": "1",
      "custom.delivery.integration_mode": "direct_merge",
      "custom.delivery.target_branch": "main",
      "custom.delivery.review.required": "false",
      "custom.delivery.review.reviewer": "either",
      "custom.delivery.review.independent": "false",
      "custom.delivery.cleanup.after_integration": "manual",
      "custom.delivery.integration.execution": "manual",
      "custom.delivery.integration.trigger": "explicit",
      "custom.delivery.revision": deliveryPolicyRevision(policy),
    });
    return policy;
  };

  const readyTicket = (metadata: Record<string, unknown> = { "factory.repo": "/repo" }) => {
    dependencies.reader.showImpl = () => [{
      ...(DETAIL as Array<Record<string, unknown>>)[0],
      status: "ready_to_integrate",
      assignee: "programador",
      metadata,
    }];
    dependencies.reader.commentsImpl = () => [{
      id: "check-1",
      text: `PROGRESS: CHECK: ${sourceSha.slice(0, 12)}: OK: verified`,
      created_at: "2026-11-26T00:00:00Z",
    }];
  };

  const inspection = (overrides: Record<string, unknown> = {}) => ({
    repositoryId: "github.com/acme/app",
    repositoryRoot: "/repo",
    sourceSha,
    sourceBranch: overrideBranch,
    worktreePath: overrideWorktree,
    targetBranch: "main",
    targetSha,
    commitsAhead: 1,
    worktreeClean: true,
    ...overrides,
  });

  const override = {
    worktreePath: overrideWorktree,
    branch: overrideBranch,
    expectedSha: sourceSha,
    reason: "The retained primary session link was lost",
  };

  const statusParams = { workspaceId: "alpha", issueId: "fx-b1.1", sourceOverride: override };

  it("reads readiness from an explicit source when the primary session has none", async () => {
    configurePolicy();
    readyTicket();
    const inspect = vi.fn(async () => inspection());
    const { registered } = setup({
      deliveryEvidenceHost: { inspect, resolveCommit: async () => sourceSha },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.status", statusParams, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      headSha: sourceSha,
      check: { sha: sourceSha, result: "OK" },
      blockers: expect.not.arrayContaining(["check_missing", "nothing_to_integrate"]),
    });
    expect(inspect).toHaveBeenCalledWith(expect.objectContaining({
      worktreePath: overrideWorktree,
      expectedSourceBranch: overrideBranch,
    }));
  });

  it("reports a blocked read without a primary worktree and without an override", async () => {
    configurePolicy();
    readyTicket();
    const inspect = vi.fn(async () => inspection());
    const { registered } = setup({
      deliveryEvidenceHost: { inspect, resolveCommit: async () => sourceSha },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      blocked: true,
      blockers: ["source_unverified"],
      readError: { code: "DELIVERY_BLOCKED", message: expect.stringContaining("no verified worktree") },
    });
    // Still never invents a source to read.
    expect(inspect).not.toHaveBeenCalled();
  });

  it("refuses an override branch that is not the ticket branch", async () => {
    configurePolicy();
    readyTicket();
    const inspect = vi.fn(async () => inspection());
    const { registered } = setup({
      deliveryEvidenceHost: { inspect, resolveCommit: async () => sourceSha },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      sourceOverride: { ...override, branch: "openclaw/something-else" },
    }, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      blocked: true,
      blockers: ["source_override_mismatch"],
      readError: { message: expect.stringContaining("openclaw/fx-b1.1") },
    });
    expect(inspect).not.toHaveBeenCalled();
  });

  it("refuses an override whose HEAD moved past the requested commit", async () => {
    configurePolicy();
    readyTicket();
    const inspect = vi.fn(async () => inspection({ sourceSha: "e".repeat(40) }));
    const { registered } = setup({
      deliveryEvidenceHost: { inspect, resolveCommit: async () => sourceSha },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.status", statusParams, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      blocked: true,
      blockers: ["source_override_mismatch"],
      readError: { message: expect.stringContaining("does not match the requested commit") },
    });
  });

  it("refuses an override that belongs to another repository", async () => {
    configurePolicy();
    readyTicket();
    const inspect = vi.fn(async () => {
      throw new Error("The source worktree belongs to another repository");
    });
    const { registered } = setup({
      deliveryEvidenceHost: { inspect, resolveCommit: async () => sourceSha },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.status", statusParams, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      blocked: true,
      blockers: ["source_unverified"],
      readError: { message: expect.stringContaining("The source worktree belongs to another repository") },
    });
  });

  it("reports a dirty override worktree as a readiness blocker", async () => {
    configurePolicy();
    readyTicket();
    const inspect = vi.fn(async () => inspection({ worktreeClean: false }));
    const { registered } = setup({
      deliveryEvidenceHost: { inspect, resolveCommit: async () => sourceSha },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.status", statusParams, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({ blockers: expect.arrayContaining(["worktree_dirty"]) });
  });

  it("lists only matching recovery candidates and never selects one", async () => {
    readyTicket();
    const listWorktrees = vi.fn(async () => [
      { path: overrideWorktree, branch: overrideBranch, headSha: sourceSha, dirty: false },
      { path: "/worktrees/other", branch: "openclaw/fx-b1.2", headSha: "f".repeat(40), dirty: true },
    ]);
    const { registered } = setup({
      deliveryEvidenceHost: { inspect: async () => inspection(), listWorktrees },
      resolvePrimarySession: () => undefined,
    });

    const response = await call(registered, "factory.viewer.delivery.sourceCandidates", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, scopes);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      branch: overrideBranch,
      candidates: [{ worktreePath: overrideWorktree, branch: overrideBranch, headSha: sourceSha, dirty: false }],
    });
    expect(listWorktrees).toHaveBeenCalledWith({ repositoryRoot: "/repo" });
  });

  it("integrates through the override, records provenance and keeps the original worktree", async () => {
    const policy = configurePolicy();
    const evidence = {
      schemaVersion: 1,
      repository: { id: "github.com/acme/app", root: "/repo" },
      target: { branch: "main", expectedBaseSha: targetSha },
      worktree: { path: "/repo-work", branch: "feature" },
      roleSessions: [],
      implementation: {
        run: { runId: "run-1" },
        headSha: sourceSha,
        checks: [{ name: "test", status: "passed" }],
        limitations: [],
      },
    };
    readyTicket({ "factory.repo": "/repo", openclawDelivery: evidence });
    const writes: unknown[] = [];
    const coordinator = new DeliveryIntegrationCoordinator({
      inspect: async () => ({
        repositoryId: "github.com/acme/app",
        sourceSha,
        sourceBranch: overrideBranch,
        targetBranch: "main",
        targetSha,
        worktreePath: overrideWorktree,
        worktreeClean: true,
        implementationAlreadyPresent: false,
      }),
      reconcile: async () => ({ state: "failed", failure: "not_integrated:none" }),
      directMerge: async () => ({ state: "integrated", resultingSha: "c".repeat(40) }),
      publishPullRequest: async () => ({ state: "failed", failure: "unused" }),
    });
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => ({ ok: true, value: writes.push(request), durationMs: 1 }),
      },
      integrationCoordinator: coordinator,
      deliveryEvidenceHost: {
        inspect: async () => inspection(),
        resolveCommit: async () => sourceSha,
      },
      resolvePrimarySession: () => undefined,
    });
    const state = readDeliveryEvidenceMetadata({ openclawDelivery: evidence });

    const response = await call(registered, "factory.write.delivery.integration", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      expectedEvidenceRevision: deliveryEvidenceRevision(state),
      expectedPolicyRevision: deliveryPolicyRevision(policy),
      title: "Deliver feature",
      body: "Verified feature",
      sourceOverride: override,
    }, ["operator.write", "ws:alpha"]);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({ state: "integrated" });
    expect(writes).toHaveLength(2);
    expect(writes[0]).toMatchObject({ kind: "comment", text: expect.stringContaining("PROGRESS: DELIVERY: INTEGRATED:") });
    const request = writes[1] as { evidence: string };
    const persisted = parseDeliveryEvidence(request.evidence);
    expect(persisted.status).toBe("valid");
    if (persisted.status !== "valid") return;
    expect(persisted.evidence.worktree?.path).toBe("/repo-work");
    expect(persisted.evidence.integration?.provenance).toMatchObject({
      kind: "operator_override",
      reason: override.reason,
      worktreePath: overrideWorktree,
      branch: overrideBranch,
      expectedSha: sourceSha,
    });
  });
});

it("persists one recovery attempt, rejects a concurrent request, and resets on status change", async () => {
  const root = join(scratch, "recovery-repo");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8" }).trim();
  git("init", "-b", "main", root);
  git("-C", root, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "base");
  const sha = git("-C", root, "rev-parse", "HEAD");
  const policy = {
    schemaVersion: 1, integrationMode: "direct_merge", targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
  } satisfies DeliveryPolicy;
  const expectedPolicyRevision = deliveryPolicyRevision(policy);
  dependencies.reader.configImpl = () => ({
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "false",
    "custom.delivery.review.reviewer": "either",
    "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
    "custom.delivery.integration.execution": "manual",
    "custom.delivery.integration.trigger": "explicit",
    "custom.delivery.revision": expectedPolicyRevision,
  });
  let status = "ready_to_integrate";
  let metadata = { openclawDelivery: JSON.stringify({
    schemaVersion: 1, repository: { id: "local:test", root },
    target: { branch: "main", expectedBaseSha: sha }, roleSessions: [],
    integration: { mode: "direct_merge", state: "failed", failureCode: "conflict", targetBranch: "main", sourceSha: sha },
  }) };
  dependencies.reader.showImpl = () => [{ id: "fx-b1.1", status, assignee: "programador", metadata }];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    recoveryWorktreesRoot: join(scratch, "recoveries"),
    repository: {
      ...repositoryFor(dependencies.reader),
      resolveDeliveryCommit: async ({ revision }) => git("-C", root, "rev-parse", "--verify", `${revision}^{commit}`),
    },
    writer: { write: async (_workspace, request) => {
      if (request.kind === "delivery") metadata = { openclawDelivery: request.evidence };
      if (request.kind === "status") status = request.status;
      return { ok: true, value: null, durationMs: 0 };
    } },
  });
  const expectedEvidenceRevision = deliveryEvidenceRevision(readDeliveryEvidenceMetadata(metadata));
  const params = {
    workspaceId: "alpha", issueId: "fx-b1.1", expectedStatus: status,
    expectedAssignee: "programador", expectedEvidenceRevision, expectedPolicyRevision,
  };
  const scopes = ["operator.write", "ws:alpha"];
  const recover = (attemptId: string, overrides = {}) => call(
    registered, "factory.write.delivery.recovery", { ...params, attemptId, ...overrides }, scopes,
  );
  expect((await recover("../bad")).error?.code).toBe("INVALID_REQUEST");
  expect((await recover("stale", { expectedPolicyRevision: "old" })).error?.code).toBe("CONFLICT");
  const [first, second] = await Promise.all([recover("first"), recover("second")]);
  expect(first.ok, JSON.stringify(first.error)).toBe(true);
  expect(second.error?.code).toBe("CONFLICT");
  expect((await recover("first")).payload).toMatchObject({ duplicate: true });
  const recovery = (first.payload as { recovery: { integrationBranch: string } }).recovery;
  expect(git("-C", root, "branch", "--list", recovery.integrationBranch)).toContain(recovery.integrationBranch);

  const reservation = { dispatchToken: "token", sessionKey: "agent:programador:recovery" };
  const revision = () => deliveryEvidenceRevision(readDeliveryEvidenceMetadata(metadata));
  const reserveParams = { ...reservation, expectedEvidenceRevision: revision() };
  const [reserved, duplicate] = await Promise.all([
    recover("first", reserveParams),
    recover("first", { ...reserveParams, dispatchToken: "other-token" }),
  ]);
  expect(reserved.payload).toMatchObject({
    revision: revision(), recovery: { state: "requested", dispatch: { token: "token" } },
  });
  expect(duplicate.error?.code).toBe("CONFLICT");
  expect(JSON.parse(metadata.openclawDelivery).integration.recovery.sessionKey).toBeUndefined();
  const receipt = { ...reservation, promptId: "token", expectedEvidenceRevision: revision() };
  expect((await recover("first", { ...receipt, sessionKey: "wrong-session" })).error?.code).toBe("CONFLICT");
  expect((await recover("first", receipt)).payload).toMatchObject({
    recovery: { state: "running", sessionKey: reservation.sessionKey, promptId: "token" },
  });
  expect((await recover("first", receipt)).payload).toMatchObject({ duplicate: true });
  const missingReport = await recover("first", { complete: true, expectedEvidenceRevision: revision() });
  expect(missingReport.payload).toMatchObject({ blocked: "report_missing" });
  dependencies.reader.commentsImpl = () => [{
    id: "report", created_at: "9999-01-01T00:00:00Z",
    text: `PROGRESS: RECOVERY: ${sha}: OK: tested`,
  }];
  const nonMerge = await recover("first", { complete: true, expectedEvidenceRevision: revision() });
  expect(nonMerge.payload).toMatchObject({ recovery: { state: "failed", error: expect.stringContaining("non_merge:") } });
  expect(git("-C", root, "rev-parse", "main")).toBe(sha);

  const changed = await call(registered, "factory.write.issue.status", {
    workspaceId: "alpha", issueId: "fx-b1.1", expectedStatus: status, status: "in_progress",
  }, scopes);
  expect(changed.ok, JSON.stringify(changed.error)).toBe(true);
  expect(JSON.parse(metadata.openclawDelivery).integration.recovery).toBeUndefined();
  expect(git("-C", root, "branch", "--list", recovery.integrationBranch)).toBe("");
  expect(git("-C", root, "rev-parse", "main")).toBe(sha);
});

it.each(["success", "background", "restart", "lost-receipt", "moved", "missing-check", "forged", "single-record", "plan-only", "worktree-only"] as const)("verifies a real recovery merge and handles target %s", async (scenario) => {
  const root = join(scratch, "recovery-e2e");
  const git = (...args: string[]) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  git("init", "-b", "main", root);
  git("-C", root, "config", "user.name", "Test");
  git("-C", root, "config", "user.email", "test@example.invalid");
  writeFileSync(join(root, "file"), "base\n");
  git("-C", root, "add", "file");
  git("-C", root, "commit", "-m", "base");
  git("-C", root, "checkout", "-b", "source");
  writeFileSync(join(root, "file"), "source\n");
  git("-C", root, "commit", "-am", "source");
  const source = git("-C", root, "rev-parse", "HEAD");
  git("-C", root, "checkout", "main");
  writeFileSync(join(root, "file"), "target\n");
  git("-C", root, "commit", "-am", "target");
  const target = git("-C", root, "rev-parse", "HEAD");
  const policy = {
    schemaVersion: 1, integrationMode: "direct_merge", targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: "manual" }, integration: { execution: "manual", trigger: "explicit" },
  } satisfies DeliveryPolicy;
  const policyRevision = deliveryPolicyRevision(policy);
  dependencies.reader.configImpl = () => ({
    "custom.delivery.schema_version": "1", "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main", "custom.delivery.review.required": "false",
    "custom.delivery.review.reviewer": "either", "custom.delivery.review.independent": "false",
    "custom.delivery.cleanup.after_integration": "manual",
    "custom.delivery.integration.execution": "manual", "custom.delivery.integration.trigger": "explicit",
    "custom.delivery.revision": policyRevision,
  });
  let status = "ready_to_integrate";
  let metadata = { "factory.repo": root, openclawDelivery: JSON.stringify({
    schemaVersion: 1, repository: { id: "local:e2e", root },
    target: { branch: "main", expectedBaseSha: target }, roleSessions: [],
    integration: { mode: "direct_merge", state: "failed", failureCode: "conflict", targetBranch: "main", sourceSha: source, conflictPaths: ["file"] },
  }) };
  dependencies.reader.showImpl = () => [{ id: "fx-b1.1", issue_type: "task", status, assignee: "programador", metadata }];
  dependencies.reader.childrenImpl = () => [];
  let comments: Array<{ id: string; created_at: string; text: string }> = [];
  dependencies.reader.commentsImpl = () => comments;
  const resolveCommit = async ({ revision }: { revision: string }) => git("-C", root, "rev-parse", "--verify", `${revision}^{commit}`);
  const repo = { ...repositoryFor(dependencies.reader), resolveDeliveryCommit: resolveCommit };
  const coordinator = new DeliveryIntegrationCoordinator({
    inspect: async () => { throw new Error("unused"); },
    reconcile: async () => { throw new Error("unused"); },
    directMerge: async () => { throw new Error("unused"); },
    publishPullRequest: async () => { throw new Error("unused"); },
  });
  const retained = new Map<string, unknown>();
  let startCompletion!: () => Promise<void>;
  let rejectConfirmation = scenario === "restart";
  let runObserved = false;
  const observeRecoveryRun = vi.fn(async (runId: string) => runObserved && runId === "token");
  const options: Partial<Parameters<typeof registerFactoryViewerGateway>[0]> = {
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    recoveryWorktreesRoot: join(scratch, "e2e-recoveries"), repository: repo,
    ...(scenario === "background" ? { recoveryCompletionIntervalMs: 10 } : {}),
    ...(scenario === "lost-receipt" ? { observeRecoveryRun } : {}),
    ...(scenario === "restart" || scenario === "lost-receipt" ? {
      recoveryCompletionStore: {
        register: async (key, value) => { retained.set(key, value); },
        delete: async (key) => { retained.delete(key); },
        entries: async () => [...retained].map(([key, value]) => ({ key, value })),
      },
      registerRecoveryCompletion: (start) => { startCompletion = start; },
    } : {}),
    integrationCoordinator: coordinator,
    deliveryEvidenceHost: {
      resolveCommit,
      inspect: async () => ({ repositoryId: "local:e2e", repositoryRoot: root, sourceSha: source,
        sourceBranch: "source", worktreePath: root, targetBranch: "main",
        targetSha: git("-C", root, "rev-parse", "main"), worktreeClean: true }),
    },
    resolvePrimarySession: () => ({ session: { sessionKey: "agent:programador:primary" }, linkedAt: "2026-01-01", verifiedWorktree: root }),
    writer: { write: async (_workspace, request) => {
      if (request.kind === "delivery") {
        const update = JSON.parse(request.evidence);
        if (rejectConfirmation && update.integration.recovery?.state === "running") {
          return { ok: false, error: { code: "queue_timeout", message: "interrupted" }, durationMs: 0 };
        }
        metadata = { ...metadata, openclawDelivery: request.evidence };
        status = request.status ?? status;
      }
      if (request.kind === "status") status = request.status;
      return { ok: true, value: null, durationMs: 0 };
    } },
  };
  const { registered } = setup(options);
  const revision = () => deliveryEvidenceRevision(readDeliveryEvidenceMetadata(metadata));
  const scopes = ["operator.write", "ws:alpha"];
  const recover = (extra: Record<string, unknown> = {}) => call(registered, "factory.write.delivery.recovery", {
    workspaceId: "alpha", issueId: "fx-b1.1", attemptId: "e2e", expectedStatus: "ready_to_integrate",
    expectedAssignee: "programador", expectedEvidenceRevision: revision(), expectedPolicyRevision: policyRevision, ...extra,
  }, scopes);
  const started = await recover();
  expect(started.ok, JSON.stringify(started.error)).toBe(true);
  const worktree = (started.payload as { recovery: { integrationWorktree: string } }).recovery.integrationWorktree;
  const dispatch = { dispatchToken: "token", sessionKey: "agent:programador:primary" };
  expect((await recover(dispatch)).ok).toBe(true);
  if (scenario !== "lost-receipt") {
    const confirmation = await recover({ ...dispatch, promptId: "token" });
    expect(confirmation.ok).toBe(scenario !== "restart");
  }
  expect(() => git("-C", worktree, "merge", "--no-ff", source)).toThrow();
  writeFileSync(join(worktree, "file"), "resolved\n");
  git("-C", worktree, "add", "file");
  git("-C", worktree, "commit", "-m", "Resolve");
  let merged = git("-C", worktree, "rev-parse", "HEAD");
  if (scenario === "worktree-only") {
    // A resolution committed in the recovery worktree is not a merge of the
    // source and must never be treated as completed integration.
    git("-C", worktree, "reset", "--hard", target);
    writeFileSync(join(worktree, "file"), "worktree only\n");
    git("-C", worktree, "commit", "-am", "Worktree resolution only");
    merged = git("-C", worktree, "rev-parse", "HEAD");
  }
  comments = scenario === "single-record" || scenario === "worktree-only"
    ? [
        // The source CHECK predates the attempt: exactly one new record
        // (for the merge commit) is the whole completion report.
        { id: "source", created_at: "2025-01-01T00:00:00Z", text: `PROGRESS: CHECK: ${source}: OK: source tests` },
        { id: "check", created_at: "9999-01-01T00:00:02Z", text: `PROGRESS: CHECK: ${merged}: OK: source ${source} is an ancestor of main; checks: tests` },
      ]
    : scenario === "plan-only"
      ? [{ id: "plan", created_at: "9999-01-01T00:00:02Z", text: "PROGRESS: TEXT: I investigated and reported a plan" }]
      : [
          { id: "source", created_at: "9999-01-01T00:00:00Z", text: `PROGRESS: CHECK: ${source}: OK: source tests` },
          { id: "report", created_at: "9999-01-01T00:00:01Z", text: `PROGRESS: RECOVERY: ${merged}: OK: resolved` },
          { id: "check", created_at: "9999-01-01T00:00:02Z", text: `PROGRESS: CHECK: ${merged}: OK: merge tests` },
        ];
  if (scenario === "plan-only") {
    const blocked = await recover({ complete: true });
    expect(blocked.payload).toMatchObject({ blocked: "report_missing" });
    expect(git("-C", root, "rev-parse", "main")).toBe(target);
    expect(status).toBe("ready_to_integrate");
    return;
  }
  if (scenario === "worktree-only") {
    const rejected = await recover({ complete: true });
    expect(rejected.payload).toMatchObject({
      recovery: { state: "failed", error: expect.stringContaining("non_merge:") },
    });
    expect(git("-C", root, "rev-parse", "main")).toBe(target);
    expect(status).toBe("ready_to_integrate");
    return;
  }
  if (scenario === "missing-check") {
    comments = comments.filter((comment) => comment.id !== "check");
    const blocked = await recover({ complete: true });
    expect(blocked.payload).toMatchObject({ recovery: { state: "resolved", error: expect.stringContaining("check_missing:") } });
    expect(git("-C", root, "rev-parse", "main")).toBe(target);
    return;
  }
  if (scenario === "forged") {
    comments = comments.map((comment) => comment.id === "report" ? { ...comment, text: `PROGRESS: RECOVERY: ${"0".repeat(40)}: OK: forged` } : comment);
    const rejected = await recover({ complete: true });
    expect(rejected.payload).toMatchObject({ recovery: { state: "failed", error: expect.stringContaining("invalid_result:") } });
    expect(git("-C", root, "rev-parse", "main")).toBe(target);
    return;
  }
  if (scenario === "moved") {
    git("-C", root, "commit", "--allow-empty", "-m", "external change");
    const moved = git("-C", root, "rev-parse", "main");
    const rejected = await recover({ complete: true });
    expect(rejected.payload).toMatchObject({ recovery: { state: "failed", error: expect.stringContaining("target_moved:") } });
    expect(git("-C", root, "rev-parse", "main")).toBe(moved);
    return;
  }
  if (scenario === "restart" || scenario === "lost-receipt") {
    expect(retained.size).toBe(1);
    expect(JSON.parse(metadata.openclawDelivery).integration.recovery.state).toBe("requested");
    rejectConfirmation = false;
    setup({ ...options, recoveryCompletionIntervalMs: 10 });
    await startCompletion();
    if (scenario === "lost-receipt") {
      await vi.waitFor(() => expect(observeRecoveryRun).toHaveBeenCalledWith("token"));
      expect(status).toBe("ready_to_integrate");
      expect(git("-C", root, "rev-parse", "main")).toBe(target);
      runObserved = true;
    }
    await vi.waitFor(() => {
      expect(status).toBe("closed");
      expect(retained.size).toBe(0);
    });
    expect(git("-C", root, "rev-parse", "main")).toBe(merged);
    return;
  }
  if (scenario === "background") {
    dependencies.reader.nextCommentsError = "queue_timeout";
    await vi.waitFor(() => expect(status).toBe("closed"));
    expect(dependencies.reader.nextCommentsError).toBeUndefined();
    expect(git("-C", root, "rev-parse", "main")).toBe(merged);
    return;
  }
  const integrated = await recover({ complete: true });
  expect(integrated.ok, JSON.stringify(integrated.error)).toBe(true);
  expect(integrated.payload).toMatchObject({ state: "integrated" });
  expect(git("-C", root, "rev-parse", "main")).toBe(merged);
  expect((await recover({ complete: true })).payload).toMatchObject({ state: "integrated", duplicate: true });
  expect(status).toBe("closed");
  expect(parseDeliveryEvidence(metadata.openclawDelivery).status).toBe("valid");
});

describe("delivery blocker recovery contract", () => {
  const sourceSha = "d".repeat(40);
  const targetSha = "a".repeat(40);
  const baseTicket = (DETAIL as Array<Record<string, unknown>>)[0]!;

  const policyOf = (reviewRequired = false): DeliveryPolicy => ({
    schemaVersion: 1,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: reviewRequired, reviewer: "agent", independent: false },
    cleanup: { afterIntegration: "manual" },
    integration: { execution: "manual", trigger: "explicit" },
  });

  const configurePolicy = (reviewRequired = false): DeliveryPolicy => {
    const policy = policyOf(reviewRequired);
    dependencies.reader.configImpl = () => ({
      "custom.delivery.schema_version": "1",
      "custom.delivery.integration_mode": "direct_merge",
      "custom.delivery.target_branch": "main",
      "custom.delivery.review.required": reviewRequired ? "true" : "false",
      "custom.delivery.review.reviewer": "agent",
      "custom.delivery.review.independent": "false",
      "custom.delivery.cleanup.after_integration": "manual",
      "custom.delivery.integration.execution": "manual",
      "custom.delivery.integration.trigger": "explicit",
      "custom.delivery.revision": deliveryPolicyRevision(policy),
    });
    return policy;
  };

  const setTicket = (status: string, metadata: Record<string, unknown> = { "factory.repo": "/repo" }) => {
    dependencies.reader.showImpl = () => [{
      ...baseTicket,
      id: "fx-b1.1",
      status,
      assignee: "programador",
      metadata,
    }];
  };

  const setComments = (text: string) => {
    dependencies.reader.commentsImpl = () => [{
      id: "check-1",
      text,
      created_at: "2026-11-26T00:00:00Z",
    }];
  };

  const inspection = (overrides: Record<string, unknown> = {}) => ({
    repositoryId: "github.com/acme/app",
    repositoryRoot: "/repo",
    sourceSha,
    sourceBranch: "openclaw/fx-b1.1",
    worktreePath: "/repo-work",
    targetBranch: "main",
    targetSha,
    commitsAhead: 1,
    worktreeClean: true,
    ...overrides,
  });

  const host = (overrides: Record<string, unknown> = {}) => ({
    inspect: async () => inspection(),
    resolveCommit: async ({ revision }: { revision: string }) =>
      revision.startsWith("eeee") ? "e".repeat(40) : revision.length === 40 ? revision : sourceSha,
    listWorktrees: async () => [],
    ...overrides,
  });

  const primary = () => ({
    session: { sessionKey: "agent:programador:primary" },
    linkedAt: "2026-11-23T00:00:00Z",
    verifiedWorktree: "/repo-work",
  });

  const recoverySetup = (overrides: Record<string, unknown> = {}, reviewRequired = false) => {
    configurePolicy(reviewRequired);
    const writes: unknown[] = [];
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: {
        write: async (_workspaceId, request) => ({ ok: true, value: writes.push(request), durationMs: 1 }),
      },
      deliveryEvidenceHost: host(),
      resolvePrimarySession: primary,
      ...(reviewRequired ? { reviewAgentCapability: () => true } : {}),
      ...overrides,
    });
    return { registered, writes };
  };

  const recover = (
    registered: Registered[],
    revision: string,
    extra: Record<string, unknown> = {},
  ) => call(registered, "factory.write.delivery.recover", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
    action: "request_verification",
    blockerCode: "check_missing",
    expectedStatus: "in_progress",
    expectedAssignee: "programador",
    expectedReadinessRevision: revision,
    expectedPolicyRevision: deliveryPolicyRevision(policyOf()),
    ...extra,
  }, ["operator.write", "ws:alpha"]);

  it("projects a missing CHECK with a verification action and a stable revision", async () => {
    configurePolicy();
    setTicket("in_progress");
    setComments("PROGRESS: TEXT: nothing verified yet");
    const { registered } = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      deliveryEvidenceHost: host(),
      resolvePrimarySession: primary,
    });

    const response = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      ready: false,
      ticketStatus: "in_progress",
      assignee: "programador",
      blockers: expect.arrayContaining(["check_missing"]),
    });
    const payload = response.payload as {
      readinessRevision: string;
      blockerDetails: { code: string; actions: { id: string; enabled: boolean }[] }[];
    };
    expect(typeof payload.readinessRevision).toBe("string");
    const detail = payload.blockerDetails.find((entry) => entry.code === "check_missing");
    expect(detail?.actions.find((action) => action.id === "request_verification")).toMatchObject({
      enabled: true,
    });
  });

  it("reports a stale or failed CHECK rather than claiming readiness", async () => {
    const { registered } = recoverySetup();
    setTicket("in_progress");
    setComments("PROGRESS: CHECK: eeeeeeeeeeee: OK: old commit");

    const stale = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    expect(stale.payload).toMatchObject({ blockers: expect.arrayContaining(["check_stale"]) });

    setComments(`PROGRESS: CHECK: ${sourceSha.slice(0, 12)}: FAILED: tests failed`);
    const failed = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      refresh: true,
    }, ["operator.read", "ws:alpha"]);
    expect(failed.payload).toMatchObject({ blockers: expect.arrayContaining(["check_failed"]) });
  });

  it("returns an actionable blocked projection when readiness is unreadable or the source is missing", async () => {
    configurePolicy();
    setTicket("ready_to_integrate");
    const unreadable = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      deliveryEvidenceHost: host(),
    });
    const noReadiness = await call(unreadable.registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    expect(noReadiness.ok, JSON.stringify(noReadiness.error)).toBe(true);
    expect(noReadiness.payload).toMatchObject({
      blocked: true,
      blockers: ["delivery_unreadable"],
      blockerDetails: [{ code: "delivery_unreadable", actions: [{ id: "retry_readiness", enabled: true }] }],
    });

    const missingSource = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      deliveryEvidenceHost: host(),
      resolvePrimarySession: () => undefined,
    });
    const noSource = await call(missingSource.registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    expect(noSource.payload).toMatchObject({
      blocked: true,
      blockers: ["source_unverified"],
      ticketStatus: "ready_to_integrate",
    });
    const detail = (noSource.payload as {
      blockerDetails: { code: string; actions: { id: string; enabled: boolean; effect: string }[] }[];
    }).blockerDetails[0]!;
    expect(detail.actions.find((action) => action.id === "recover_source")).toMatchObject({
      enabled: true,
      effect: "navigate",
    });

    // A blocked read is still recoverable: a safe readiness retry and a
    // session continuation use the same blocked revision it advertised.
    const blockedRevision = (noSource.payload as { readinessRevision: string }).readinessRevision;
    const retried = await call(missingSource.registered, "factory.write.delivery.recover", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      action: "retry_readiness",
      blockerCode: "source_unverified",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      expectedReadinessRevision: blockedRevision,
      expectedPolicyRevision: deliveryPolicyRevision(policyOf()),
    }, ["operator.write", "ws:alpha"]);
    expect(retried.ok, JSON.stringify(retried.error)).toBe(true);
    expect(retried.payload).toMatchObject({ outcome: "accepted", action: "retry_readiness" });

    const continued = await call(missingSource.registered, "factory.write.delivery.recover", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
      action: "open_session",
      blockerCode: "source_unverified",
      expectedStatus: "ready_to_integrate",
      expectedAssignee: "programador",
      expectedReadinessRevision: blockedRevision,
      expectedPolicyRevision: deliveryPolicyRevision(policyOf()),
    }, ["operator.write", "ws:alpha"]);
    expect(continued.ok, JSON.stringify(continued.error)).toBe(true);
    expect(continued.payload).toMatchObject({
      outcome: "accepted",
      action: "open_session",
      blockerCodes: ["source_unverified"],
    });
    expect((continued.payload as { prompt: string }).prompt).toContain("source_unverified");
  });

  it("sends nothing and changes no evidence when a verification request is accepted", async () => {
    const { registered, writes } = recoverySetup();
    setTicket("in_progress");
    setComments("PROGRESS: TEXT: no check yet");
    const status = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const revision = (status.payload as { readinessRevision: string }).readinessRevision;

    const response = await recover(registered, revision);

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      outcome: "accepted",
      action: "request_verification",
      readinessRevision: revision,
      headSha: sourceSha,
      blockerCodes: expect.arrayContaining(["check_missing"]),
      feedback: { tone: "info" },
    });
    const prompt = (response.payload as { prompt: string }).prompt;
    expect(prompt).toContain("check_missing");
    expect(prompt).toContain(sourceSha);
    expect(prompt).toContain("PROGRESS: CHECK:");
    expect(prompt).toMatch(/does not change the ticket status/i);
    // A request is not a write: no comment, status, metadata or evidence.
    expect(writes).toHaveLength(0);
  });

  it("refuses a stale readiness revision, a changed status and a changed policy", async () => {
    const { registered } = recoverySetup();
    setTicket("in_progress");
    setComments("PROGRESS: TEXT: no check yet");
    const status = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const revision = (status.payload as { readinessRevision: string }).readinessRevision;

    const stale = await recover(registered, `${revision}-stale`);
    expect(stale).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(stale.error?.message).toContain("readiness changed");

    setTicket("ready_to_integrate");
    const changed = await recover(registered, revision);
    expect(changed).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(changed.error?.message).toContain("The ticket is now");

    setTicket("in_progress");
    const policyChanged = await recover(registered, revision, {
      expectedPolicyRevision: "v1:stale-revision",
    });
    expect(policyChanged).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect(policyChanged.error?.message).toContain("policy changed");
  });

  it("rejects an action the live blocker does not support", async () => {
    const { registered } = recoverySetup();
    setTicket("in_progress");
    setComments("PROGRESS: TEXT: no check yet");
    const status = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const revision = (status.payload as { readinessRevision: string }).readinessRevision;

    const response = await recover(registered, revision, {
      action: "request_integration",
      blockerCode: "integration_missing",
    });
    expect(response).toMatchObject({ ok: false, error: { code: "ACTION_NOT_APPLICABLE" } });
  });

  it("accepts a safe readiness retry without writing to the store", async () => {
    const { registered, writes } = recoverySetup();
    setTicket("in_progress");
    setComments("PROGRESS: TEXT: no check yet");
    const status = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const revision = (status.payload as { readinessRevision: string }).readinessRevision;

    const response = await recover(registered, revision, {
      action: "retry_readiness",
      blockerCode: "check_missing",
    });
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      outcome: "accepted",
      action: "retry_readiness",
      feedback: { title: "Readiness re-read" },
    });
    expect(response.payload).not.toHaveProperty("prompt");
    expect(writes).toHaveLength(0);
  });

  it.each([
    [{ reviewerAmbiguous: true }, "reviewer_session_ambiguous"],
    [{ hasActiveRun: true }, "reviewer_session_active"],
    [{ hasActiveRun: undefined }, "reviewer_run_unverifiable"],
    [{ hasActiveRun: false }, undefined],
  ] as const)("preserves reviewer run state through production custody reconciliation: %j", async (runState, blocker) => {
    const policy = policyOf(true);
    policy.review = { ...policy.review, independent: true };
    dependencies.reader.configImpl = () => ({
      "custom.delivery.schema_version": "1",
      "custom.delivery.integration_mode": "direct_merge",
      "custom.delivery.target_branch": "main",
      "custom.delivery.review.required": "true",
      "custom.delivery.review.reviewer": "agent",
      "custom.delivery.review.independent": "true",
      "custom.delivery.cleanup.after_integration": "manual",
      "custom.delivery.integration.execution": "manual",
      "custom.delivery.integration.trigger": "explicit",
      "custom.delivery.revision": deliveryPolicyRevision(policy),
    });
    setTicket("in_review");
    dependencies.reader.commentsImpl = () => [
      { id: "check", author: "openclaw-primary:programador:agent:programador:primary", text: `PROGRESS: CHECK: ${sourceSha}: OK: verified`, created_at: "2026-11-26T00:00:00Z" },
      { id: "review", author: "openclaw-reviewer:programador:agent:programador:reviewer", text: `PROGRESS: REVIEW: ${sourceSha}: OK: approved`, created_at: "2026-11-26T00:01:00Z" },
    ];
    const { registered } = setup({
      deliveryEvidenceHost: host(),
      resolvePrimarySession: () => ({
        session: { sessionKey: "agent:programador:primary", agentId: "programador" },
        linkedAt: "2026-11-23T00:00:00Z",
        actor: "openclaw-primary:programador:agent:programador:primary",
        runId: "run-implementation",
        verifiedWorktree: "/repo-work",
        ...(runState.reviewerAmbiguous ? { reviewerAmbiguous: true } : { reviewer: {
          sessionKey: "agent:programador:reviewer",
          agentId: "programador",
          actor: "openclaw-reviewer:programador:agent:programador:reviewer",
          runId: "run-review",
          ...runState,
        } }),
      }),
      reconcileCustody: async () => ({
        state: "verified",
        primary: primary(),
      }),
      reviewAgentCapability: () => true,
    });
    const response = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const blockers = (response.payload as { blockers: string[] }).blockers;
    if (blocker) expect(blockers).toContain(blocker);
    else expect(blockers).not.toEqual(expect.arrayContaining([
      "reviewer_session_ambiguous", "reviewer_session_active", "reviewer_run_unverifiable",
    ]));
  });

  it("asks for a review only when the policy and the host authorize an agent reviewer", async () => {
    const { registered } = recoverySetup({}, true);
    setTicket("in_review");
    setComments(`PROGRESS: CHECK: ${sourceSha.slice(0, 12)}: OK: verified`);
    const status = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    expect(status.payload).toMatchObject({ blockers: expect.arrayContaining(["review_missing"]) });

    const withoutCapability = setup({
      writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
      writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
      deliveryEvidenceHost: host(),
      resolvePrimarySession: primary,
    });
    const denied = await call(withoutCapability.registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const detail = (denied.payload as {
      blockerDetails: { code: string; actions: { id: string; enabled: boolean; disabledReason?: string }[] }[];
    }).blockerDetails.find((entry) => entry.code === "review_missing");
    expect(detail?.actions.find((action) => action.id === "request_review")).toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("No authorized agent reviewer"),
    });
  });

  it("keeps every action disabled with a reason when writes are off", async () => {
    configurePolicy();
    setTicket("in_progress");
    setComments("PROGRESS: TEXT: no check yet");
    const { registered } = setup({
      deliveryEvidenceHost: host(),
      resolvePrimarySession: primary,
    });
    const status = await call(registered, "factory.viewer.delivery.status", {
      workspaceId: "alpha",
      issueId: "fx-b1.1",
    }, ["operator.read", "ws:alpha"]);
    const detail = (status.payload as {
      blockerDetails: { code: string; actions: { id: string; enabled: boolean; disabledReason?: string }[] }[];
    }).blockerDetails.find((entry) => entry.code === "check_missing");
    expect(detail?.actions.find((action) => action.id === "request_verification")).toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("Writes are disabled"),
    });
    expect(detail?.actions.find((action) => action.id === "open_session")).toMatchObject({
      enabled: false,
      disabledReason: expect.stringContaining("cannot message ticket sessions"),
    });
  });
});
