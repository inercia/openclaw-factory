import { describe, expect, it } from "vitest";

import type { PullRequestObservation } from "../delivery/pull-request-observation.ts";
import { repositoryAutoMergeBlockers } from "../delivery/repository-auto-merge.ts";
import type { DeliveryPolicy } from "../delivery/delivery-policy.ts";
import {
  createPrObservationStore,
  PR_OBSERVATION_STORE_NAMESPACE,
  type PrObservationKeyedStore,
} from "./pr-observation-store.ts";

function memoryStore(): PrObservationKeyedStore & { readonly values: Map<string, unknown> } {
  const values = new Map<string, unknown>();
  return {
    values,
    async lookup(key) { return values.get(key); },
    async register(key, value) { values.set(key, structuredClone(value)); },
  };
}

function observation(url = "https://github.com/inercia/openclaw-factory/pull/42"): PullRequestObservation {
  return {
    url,
    number: 42,
    repository: "inercia/openclaw-factory",
    base: "main",
    head: "feature/test",
    headSha: "a".repeat(40),
    state: "open",
    isDraft: false,
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    reviewDecision: "APPROVED",
    reviews: [],
    threads: [],
    checks: [],
    mergeCommitSha: null,
    observedAt: "2026-12-09T12:00:00.000Z",
  };
}

const identity = { workspaceId: "workspace", ticketId: "ticket" };
const now = "2026-12-09T12:00:00.000Z";

it("uses the retained PR-observation namespace", () => {
  expect(PR_OBSERVATION_STORE_NAMESPACE).toBe("factory-pr-observations");
});

describe("PrObservationStore", () => {
  it("marks retained observations due without discarding their provider state", async () => {
    const keyed = memoryStore();
    const store = createPrObservationStore(keyed);
    await store.recordSuccess({
      ...identity,
      pullRequestUrl: observation().url,
      observation: observation(),
      revision: "pr-1",
      now,
    });

    const due = await store.markDue({
      ...identity,
      pullRequestUrl: observation().url,
      now: "2026-12-09T12:01:00.000Z",
    });

    expect(due.nextPollAt).toBe("2026-12-09T12:01:00.000Z");
    expect(due.observation?.headSha).toBe("a".repeat(40));
    expect(due.revision).toBe("pr-1");
  });

  it("maps retained automatic-merge prerequisites to both stable blockers", () => {
    const policy: DeliveryPolicy = {
      schemaVersion: 2,
      integrationMode: "pull_request",
      targetBranch: "main",
      review: { required: false, reviewer: "agent", independent: true, maxRounds: 5 },
      cleanup: { afterIntegration: "manual" },
      pullRequest: { merge: "automatic", method: "merge" },
      integration: { execution: "linked_session_prompt", trigger: "automatic" },
    };
    expect(repositoryAutoMergeBlockers({
      policy,
      integrationMode: "pull_request",
      prerequisites: {
        repository: "inercia/openclaw-factory",
        targetBranch: "main",
        allowAutoMerge: false,
        targetBranchProtected: false,
        checkedAt: now,
      },
      now,
    })).toEqual(["auto_merge_disallowed", "target_branch_unprotected"]);
  });

  it("caches allowed and protected GitHub auto-merge prerequisites for one hour", async () => {
    const keyed = memoryStore();
    const store = createPrObservationStore(keyed);
    const calls: string[][] = [];
    const run = async (command: string, args: readonly string[], cwd: string) => {
      calls.push([command, ...args, cwd]);
      return args.at(-1)?.includes("/protection")
        ? JSON.stringify({ required_pull_request_reviews: { required_approving_review_count: 1 } })
        : JSON.stringify({ allow_auto_merge: true });
    };
    const input = {
      ...identity,
      pullRequestUrl: observation().url,
      repositoryRoot: "/repo",
      targetBranch: "main",
      run,
      now,
    };

    await store.readRepositoryAutoMerge(input);
    const cached = await store.readRepositoryAutoMerge({ ...input, now: "2026-12-09T12:59:59.000Z" });

    expect(cached).toMatchObject({
      repository: "inercia/openclaw-factory",
      allowAutoMerge: true,
      targetBranchProtected: true,
      checkedAt: now,
    });
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call[1])).toEqual([
      "api",
      "api",
    ]);
  });

  it("reports disabled auto-merge and refreshes the one-hour cache", async () => {
    const keyed = memoryStore();
    const store = createPrObservationStore(keyed);
    let calls = 0;
    const run = async (_command: string, args: readonly string[]) => {
      calls += 1;
      return args.at(-1)?.includes("/protection")
        ? JSON.stringify({ required_status_checks: { strict: true } })
        : JSON.stringify({ allow_auto_merge: false });
    };
    const input = {
      ...identity,
      pullRequestUrl: observation().url,
      repositoryRoot: "/repo",
      targetBranch: "main",
      run,
      now,
    };

    expect((await store.readRepositoryAutoMerge(input)).allowAutoMerge).toBe(false);
    await store.readRepositoryAutoMerge({ ...input, now: "2026-12-09T13:00:00.000Z" });
    expect(calls).toBe(4);
  });

  it("treats an unprotected branch and protection 404 as unprotected", async () => {
    for (const protection of [
      JSON.stringify({ required_pull_request_reviews: null, required_status_checks: null }),
      new Error("HTTP 404 Not Found"),
    ]) {
      const store = createPrObservationStore(memoryStore());
      const result = await store.readRepositoryAutoMerge({
        ...identity,
        pullRequestUrl: observation().url,
        repositoryRoot: "/repo",
        targetBranch: "main",
        now,
        run: async (_command, args) => {
          if (!args.at(-1)?.includes("/protection")) return JSON.stringify({ allow_auto_merge: true });
          if (protection instanceof Error) throw protection;
          return protection;
        },
      });
      expect(result.targetBranchProtected).toBe(false);
    }
  });

  it("persists successful observations and resets all ticket state when the PR URL changes", async () => {
    const keyed = memoryStore();
    const store = createPrObservationStore(keyed);
    const original = observation();
    await store.recordSuccess({ ...identity, pullRequestUrl: original.url, observation: original, revision: "revision-1", now });
    await store.markHandled({ ...identity, reviewIds: ["review-1"], threadIds: ["thread-1"] });
    expect((await store.read(identity))?.lastObservedAt).toBe(now);

    const replacement = observation("https://github.com/inercia/openclaw-factory/pull/43");
    const reset = await store.read({ ...identity, pullRequestUrl: replacement.url, now: "2026-12-09T12:01:00.000Z" });

    expect(reset).toEqual({
      pullRequestUrl: replacement.url,
      observation: null,
      revision: null,
      handledReviewIds: [],
      handledThreadIds: [],
      nextPollAt: "2026-12-09T12:01:00.000Z",
      failures: 0,
    });
    expect(keyed.values.get("workspace:ticket")).toEqual(reset);
    const reloaded = createPrObservationStore(keyed);
    expect(await reloaded.read(identity)).toEqual(reset);
  });

  it("backs failures off through 1, 2, 4, 8, 16, 32 and 60 minutes", async () => {
    const store = createPrObservationStore(memoryStore());
    const expectedMinutes = [1, 2, 4, 8, 16, 32, 60, 60];

    for (const [index, minutes] of expectedMinutes.entries()) {
      const entry = await store.recordFailure({
        ...identity,
        pullRequestUrl: observation().url,
        now: "2026-12-09T12:00:00.000Z",
      });
      expect(entry.failures).toBe(index + 1);
      expect(entry.lastObservedAt).toBe(now);
      expect(entry.lastFailureKind).toBe("unavailable");
      expect(Date.parse(entry.nextPollAt) - Date.parse(now)).toBe(minutes * 60_000);
    }
  });

  it("lets a larger Retry-After override exponential backoff but not a shorter one", async () => {
    const store = createPrObservationStore(memoryStore());
    await store.recordFailure({ ...identity, pullRequestUrl: observation().url, now });
    const first = await store.recordFailure({
      ...identity,
      pullRequestUrl: observation().url,
      retryAfterSeconds: 301,
      now,
    });
    expect(Date.parse(first.nextPollAt) - Date.parse(now)).toBe(301_000);

    const second = await store.recordFailure({
      ...identity,
      pullRequestUrl: observation().url,
      retryAfterSeconds: 1,
      now,
    });
    expect(Date.parse(second.nextPollAt) - Date.parse(now)).toBe(4 * 60_000);
  });

  it("resets failures and schedules a successful observation five minutes later", async () => {
    const store = createPrObservationStore(memoryStore());
    const pullRequestUrl = observation().url;
    await store.recordFailure({ ...identity, pullRequestUrl, now });
    const entry = await store.recordSuccess({
      ...identity,
      pullRequestUrl,
      observation: observation(),
      revision: "revision-2",
      now,
    });

    expect(entry.failures).toBe(0);
    expect(entry.revision).toBe("revision-2");
    expect(entry.lastFailureKind).toBeUndefined();
    expect(Object.hasOwn(entry, "lastFailureKind")).toBe(false);
    expect(entry.lastObservedAt).toBe(now);
    expect(entry.nextPollAt).toBe("2026-12-09T12:05:00.000Z");
  });

  it("uses a longer configurable success interval for delegated pull requests", async () => {
    const store = createPrObservationStore(memoryStore());
    const entry = await store.recordSuccess({
      ...identity,
      pullRequestUrl: observation().url,
      observation: observation(),
      revision: "revision-delegated",
      now,
      pollIntervalMinutes: 15,
    });
    expect(entry.nextPollAt).toBe("2026-12-09T12:15:00.000Z");
  });

  it("baselines all currently observed review and thread ids on native Auto-fix handover", async () => {
    const store = createPrObservationStore(memoryStore());
    const pullRequest = observation();
    pullRequest.reviews.push({
      id: "review-old", author: "maintainer", authorAssociation: "MEMBER",
      state: "CHANGES_REQUESTED", commitId: pullRequest.headSha,
      submittedAt: "2026-12-09T11:00:00.000Z",
    });
    pullRequest.threads.push({
      id: "thread-old", isResolved: false, isOutdated: false, path: "src/example.ts",
      author: "maintainer", firstComment: null,
    });
    await store.recordSuccess({
      ...identity, pullRequestUrl: pullRequest.url,
      observation: pullRequest, revision: "revision-1", now,
    });
    await store.recordNativeAutoFix({
      ...identity, pullRequestUrl: pullRequest.url, nativeAutoFix: "enabled", now,
    });

    const handedBack = await store.recordNativeAutoFix({
      ...identity,
      pullRequestUrl: pullRequest.url,
      nativeAutoFix: "disabled",
      baselineCurrentFeedback: true,
      now,
    });

    expect(handedBack.nativeAutoFix).toBe("disabled");
    expect(handedBack.handledReviewIds).toEqual(["review-old"]);
    expect(handedBack.handledThreadIds).toEqual(["thread-old"]);
  });

  it("records native Auto-merge and Auto-archive ownership independently", async () => {
    const store = createPrObservationStore(memoryStore());
    await store.recordNativeAutoFix({
      ...identity, pullRequestUrl: observation().url, nativeAutoFix: "enabled", now,
    });
    await store.recordNativeAutoMerge({
      ...identity, pullRequestUrl: observation().url, nativeAutoMerge: "enabled", now,
    });
    const entry = await store.recordNativeAutoArchive({
      ...identity, pullRequestUrl: observation().url, nativeAutoArchive: "disabled", now,
    });
    expect(entry.nativeAutoFix).toBe("enabled");
    expect(entry.nativeAutoMerge).toBe("enabled");
    expect(entry.nativeAutoArchive).toBe("disabled");
    await expect(store.read(identity)).resolves.toMatchObject({
      nativeAutoFix: "enabled",
      nativeAutoMerge: "enabled",
      nativeAutoArchive: "disabled",
    });
  });

  it("records handled review and thread ids append-only and idempotently", async () => {
    const store = createPrObservationStore(memoryStore());
    const pullRequest = observation();
    await store.recordSuccess({
      ...identity,
      pullRequestUrl: pullRequest.url,
      observation: pullRequest,
      revision: "revision-1",
      now,
    });
    await store.markHandled({
      ...identity,
      reviewIds: ["review-2", "review-1", "review-2"],
      threadIds: ["thread-1"],
    });
    const entry = await store.markHandled({
      ...identity,
      reviewIds: ["review-1", "review-3"],
      threadIds: ["thread-1", "thread-2"],
    });

    expect(entry?.handledReviewIds).toEqual(["review-2", "review-1", "review-3"]);
    expect(entry?.handledThreadIds).toEqual(["thread-1", "thread-2"]);
  });

  it("serializes concurrent handled-id updates without losing additions", async () => {
    const store = createPrObservationStore(memoryStore());
    const pullRequest = observation();
    await store.recordSuccess({
      ...identity,
      pullRequestUrl: pullRequest.url,
      observation: pullRequest,
      revision: "revision-1",
      now,
    });

    await Promise.all([
      store.markHandled({ ...identity, reviewIds: ["review-1"] }),
      store.markHandled({ ...identity, reviewIds: ["review-2"] }),
      store.markHandled({ ...identity, threadIds: ["thread-1"] }),
    ]);

    expect(await store.read(identity)).toMatchObject({
      handledReviewIds: ["review-1", "review-2"],
      handledThreadIds: ["thread-1"],
    });
  });
});
