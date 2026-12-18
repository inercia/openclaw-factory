import { describe, expect, it, vi } from "vitest";
import {
  guardFactoryNativePullRequestMerge,
  registerFactoryNativePullRequestMergeGuard,
  type FactoryMergeFacts,
} from "./native-pull-request-merge-guard.ts";
import type { DeliveryPolicy } from "./delivery-policy.ts";

const head = "a".repeat(40);
const pullRequestUrl = "https://github.com/inercia/openclaw-factory/pull/42";

function policy(input: Partial<DeliveryPolicy> = {}): DeliveryPolicy {
  return {
    schemaVersion: 2,
    integrationMode: "pull_request",
    targetBranch: "main",
    review: { required: true, reviewer: "agent", independent: true, maxRounds: 5 },
    cleanup: { afterIntegration: "manual" },
    integration: {
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: "staged",
      recovery: "agent",
    },
    pullRequest: { merge: "automatic", method: "squash" },
    ...input,
  } as DeliveryPolicy;
}

function facts(input: Partial<FactoryMergeFacts> = {}): FactoryMergeFacts {
  return {
    workspaceId: "main",
    ticketId: "ob-1",
    ticketStatus: "ready_to_integrate",
    policy: { status: "initialized", revision: "policy-1", policy: policy(), defaultsApplied: [] },
    integrationMode: "pull_request",
    publication: { pullRequestUrl, sourceSha: head },
    readiness: {
      headSha: head,
      worktreeClean: true,
      repositoryId: "github.com/inercia/openclaw-factory",
      repositoryRoot: "/repo",
      worktreePath: "/repo/.worktree",
      sourceBranch: "openclaw/ob-1",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      check: { sha: head, result: "OK", text: "checks passed", commentId: "c-1", createdAt: "" },
      effectiveReview: { sha: head, result: "OK", text: "approved", commentId: "c-2", createdAt: "" },
      reviewRound: 1,
      rejectedReviews: [],
      diagnostics: [],
      blockers: [],
      legacy: false,
      requirements: {
        mode: "pull_request",
        verification: true,
        integration: true,
        review: true,
      },
    },
    ...input,
  };
}

function dependencies(current = facts()) {
  return {
    readBindings: vi.fn(async () => [{
      workspaceId: current.workspaceId,
      ticketId: current.ticketId,
      pullRequestUrl: current.publication.pullRequestUrl,
    }]),
    readFacts: vi.fn(async () => current),
  };
}

const mergeEvent = {
  toolName: "github_publish",
  params: { action: "merge", pullRequestUrl, expectedHeadCommit: head },
};

describe("Factory native pull-request merge guard", () => {
  it("passes non-merge actions without reading Factory state", async () => {
    const deps = dependencies();
    await expect(guardFactoryNativePullRequestMerge(
      { toolName: "github_publish", params: { action: "inspect_pr", pullRequestUrl } },
      {}, deps,
    )).resolves.toBeUndefined();
    expect(deps.readBindings).not.toHaveBeenCalled();
  });

  it("passes an unrelated pull request", async () => {
    const deps = { readBindings: vi.fn(async () => []), readFacts: vi.fn() };
    await expect(guardFactoryNativePullRequestMerge(mergeEvent, {}, deps)).resolves.toBeUndefined();
    expect(deps.readFacts).not.toHaveBeenCalled();
  });

  it("allows a bound merge when every fresh gate is satisfied", async () => {
    await expect(guardFactoryNativePullRequestMerge(mergeEvent, {}, dependencies())).resolves.toBeUndefined();
  });

  it("matches explicit GitHub coordinates case-insensitively", async () => {
    const deps = dependencies(facts({ publication: {
      pullRequestUrl: "https://github.com/Inercia/OpenClaw-Factory/pull/42",
      sourceSha: head,
    } }));
    await expect(guardFactoryNativePullRequestMerge(mergeEvent, {}, deps)).resolves.toBeUndefined();
  });

  it.each([
    ["closed", facts({ ticketStatus: "closed" }), "closed"],
    ["blocked", facts({ ticketStatus: "blocked" }), "blocked"],
    ["manual merge policy", facts({ policy: {
      status: "initialized", revision: "p-2", defaultsApplied: [],
      policy: policy({ pullRequest: { merge: "manual", method: "squash" } }),
    } }), "pull_request.merge is manual"],
    ["explicit trigger", facts({ policy: {
      status: "initialized", revision: "p-3", defaultsApplied: [],
      policy: policy({ integration: {
        execution: "linked_session_prompt", trigger: "explicit", handoff: "staged", recovery: "agent",
      } }),
    } }), "integration.trigger is explicit"],
  ])("blocks %s", async (_label, current, reason) => {
    const result = await guardFactoryNativePullRequestMerge(mergeEvent, {}, dependencies(current));
    expect(result?.block).toBe(true);
    expect(result?.blockReason).toContain(reason);
    expect(result?.blockReason).toContain("Do not retry in a tight loop");
  });

  it("blocks a stale expected head", async () => {
    const result = await guardFactoryNativePullRequestMerge({
      ...mergeEvent,
      params: { ...mergeEvent.params, expectedHeadCommit: "d".repeat(40) },
    }, {}, dependencies());
    expect(result?.blockReason).toContain("expectedHeadCommit does not match");
  });

  it.each([
    ["missing CHECK", facts({ readiness: {
      ...facts().readiness, check: undefined, blockers: ["check_missing"],
    } }), "successful current-head CHECK"],
    ["failed CHECK", facts({ readiness: {
      ...facts().readiness,
      check: { sha: head, result: "FAILED", text: "failed", commentId: "c", createdAt: "" },
      blockers: ["check_failed"],
    } }), "CHECK failed"],
    ["missing REVIEW", facts({ readiness: {
      ...facts().readiness, effectiveReview: undefined, blockers: ["review_missing"],
    } }), "Factory review is missing"],
    ["failed REVIEW", facts({ readiness: {
      ...facts().readiness,
      effectiveReview: { sha: head, result: "FAILED", text: "changes requested", commentId: "r", createdAt: "" },
      blockers: ["review_failed"],
    } }), "Factory review rejected"],
    ["readiness blocker", facts({ readiness: {
      ...facts().readiness, blockers: ["target_advanced"],
    } }), "target_advanced"],
  ])("blocks %s", async (_label, current, reason) => {
    const result = await guardFactoryNativePullRequestMerge(mergeEvent, {}, dependencies(current));
    expect(result?.blockReason).toContain(reason);
  });

  it("fails safe when the explicit binding inventory cannot be read", async () => {
    const result = await guardFactoryNativePullRequestMerge(mergeEvent, {}, {
      readBindings: async () => { throw new Error("store unavailable"); },
      readFacts: vi.fn(),
    });
    expect(result?.blockReason).toContain("Factory could not verify merge gates");
  });

  it("fails safe when fresh target facts cannot be read", async () => {
    const recordBlockReason = vi.fn();
    const result = await guardFactoryNativePullRequestMerge(mergeEvent, {}, {
      readBindings: async () => [{ workspaceId: "main", ticketId: "ob-1", pullRequestUrl }],
      readFacts: async () => { throw new Error("git unavailable"); },
      recordBlockReason,
    });
    expect(result?.blockReason).toContain("Factory could not verify merge gates");
    expect(recordBlockReason).toHaveBeenCalledWith(expect.objectContaining({
      workspaceId: "main",
      ticketId: "ob-1",
      concern: "autoMerge",
    }));
  });

  it("fails safe when a fresh binding disappears after inventory matched", async () => {
    const result = await guardFactoryNativePullRequestMerge(mergeEvent, {}, {
      readBindings: async () => [{ workspaceId: "main", ticketId: "ob-1", pullRequestUrl }],
      readFacts: async () => undefined,
    });
    expect(result?.blockReason).toContain("Factory could not verify merge gates");
  });

  it("resolves an omitted PR URL from the primary session link", async () => {
    const deps = dependencies();
    const result = await guardFactoryNativePullRequestMerge({
      toolName: "github_publish",
      params: { action: "merge", expectedHeadCommit: head },
    }, {
      getSessionExtension: () => ({
        schemaVersion: 1,
        workspaceId: "main",
        ticketId: "ob-1",
        role: "primary",
        startedAt: "2026-12-18T00:00:00Z",
      }),
    }, deps);
    expect(result).toBeUndefined();
    expect(deps.readBindings).not.toHaveBeenCalled();
    expect(deps.readFacts).toHaveBeenCalledWith("main", "ob-1");
  });

  it("registers only a github_publish matcher", () => {
    const on = vi.fn();
    expect(registerFactoryNativePullRequestMergeGuard({
      api: { on },
      dependencies: dependencies(),
    })).toBe(true);
    expect(on).toHaveBeenCalledWith("before_tool_call", expect.any(Function), {
      matcher: ["github_publish"],
    });
  });
});
