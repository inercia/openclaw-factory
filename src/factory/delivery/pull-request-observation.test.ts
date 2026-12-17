import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  observePullRequest,
  pullRequestObservationRevision,
  PULL_REQUEST_OBSERVATION_QUERY,
  type PullRequestObservation,
} from "./pull-request-observation.ts";

interface Fixture {
  readonly pullRequestUrl: string;
  readonly responses: Record<string, unknown>;
  readonly rateLimited: unknown;
  readonly notFound: unknown;
}

const fixture = JSON.parse(readFileSync(
  new URL("../fixtures/github/pull-request-observation.json", import.meta.url),
  "utf8",
)) as Fixture;
const repositoryRoot = "/tmp/factory-repository";

function runnerFor(response: unknown) {
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const run = async (command: string, args: readonly string[], cwd: string) => {
    calls.push({ command, args, cwd });
    return JSON.stringify(response);
  };
  return { run, calls };
}

async function observe(response: unknown): Promise<{
  readonly result: Awaited<ReturnType<typeof observePullRequest>>;
  readonly calls: ReturnType<typeof runnerFor>["calls"];
}> {
  const { run, calls } = runnerFor(response);
  return {
    result: await observePullRequest({ run, repositoryRoot, pullRequestUrl: fixture.pullRequestUrl }),
    calls,
  };
}

describe("observePullRequest", () => {
  it.each([
    ["open", "open", false],
    ["draft", "open", true],
    ["merged", "merged", false],
    ["closed", "closed", false],
  ] as const)("normalizes a recorded %s pull request", async (fixtureName, state, isDraft) => {
    const { result, calls } = await observe(fixture.responses[fixtureName]);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.observation).toMatchObject({
      url: fixture.pullRequestUrl,
      number: 42,
      repository: "inercia/openclaw-factory",
      base: "main",
      head: "feature/graphql-observation",
      headSha: "a".repeat(40),
      state,
      isDraft,
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      reviewDecision: "APPROVED",
      observedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    });
    if (fixtureName === "merged") expect(result.observation.mergeCommitSha).toBe("b".repeat(40));
    else expect(result.observation.mergeCommitSha).toBeNull();
    if (fixtureName === "draft") {
      expect(result.observation.autoMerge).toEqual({
        enabledAt: "2026-12-08T10:00:00Z",
        mergeMethod: "SQUASH",
      });
    }
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ command: "gh", cwd: repositoryRoot });
    expect(calls[0]?.args).toEqual([
      "api", "graphql",
      "-f", `query=${PULL_REQUEST_OBSERVATION_QUERY}`,
      "-F", "owner=inercia",
      "-F", "name=openclaw-factory",
      "-F", "number=42",
    ]);
    expect(result.revision).toBe(pullRequestObservationRevision(result.observation));
  });

  it("bounds reviews, threads, checks and truncates the first comment", async () => {
    const { result } = await observe(fixture.responses.open);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(PULL_REQUEST_OBSERVATION_QUERY).toContain("reviews(last: 50)");
    expect(PULL_REQUEST_OBSERVATION_QUERY).toContain("reviewThreads(first: 100)");
    expect(PULL_REQUEST_OBSERVATION_QUERY).toContain("contexts(first: 100)");
    expect(PULL_REQUEST_OBSERVATION_QUERY).toContain("comments(first: 1)");
    expect(result.observation.reviews).toEqual([{
      id: "PRR_1",
      author: "reviewer",
      authorAssociation: "MEMBER",
      state: "CHANGES_REQUESTED",
      commitId: "a".repeat(40),
      submittedAt: "2026-12-08T11:00:00Z",
    }]);
    expect(result.observation.threads[0]).toMatchObject({
      id: "PRRT_1",
      path: "src/example.ts",
      author: "reviewer",
      firstComment: {
        author: "reviewer",
        authorAssociation: "MEMBER",
        createdAt: "2026-12-08T11:01:00Z",
      },
    });
    expect(result.observation.threads[0]?.firstComment?.body).toHaveLength(4_000);
    expect(result.observation.checks).toEqual([
      { name: "test", state: "COMPLETED", conclusion: "SUCCESS", url: "https://github.test/check/1" },
      { name: "lint", state: "PENDING", conclusion: "PENDING", url: "https://github.test/check/2" },
    ]);
  });

  it("revisions canonical content independently of observation time and key insertion order", async () => {
    const { result } = await observe(fixture.responses.open);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const later = { ...result.observation, observedAt: "2030-01-01T00:00:00.000Z" } satisfies PullRequestObservation;
    const reordered = Object.fromEntries(
      Object.entries(result.observation).reverse(),
    ) as unknown as PullRequestObservation;

    expect(pullRequestObservationRevision(later)).toBe(result.revision);
    expect(pullRequestObservationRevision(reordered)).toBe(result.revision);
  });

  it("classifies GraphQL rate-limit and not-found results", async () => {
    expect(await observe(fixture.rateLimited)).toMatchObject({
      result: { ok: false, kind: "rate_limited" },
    });
    expect(await observe(fixture.notFound)).toMatchObject({
      result: { ok: false, kind: "not_found" },
    });
  });

  it("preserves Retry-After from command failures", async () => {
    const error = Object.assign(new Error("HTTP 403: API rate limit exceeded"), {
      stderr: "Retry-After: 17",
      headers: { "retry-after": "17" },
    });
    const result = await observePullRequest({
      run: async () => { throw error; },
      repositoryRoot,
      pullRequestUrl: fixture.pullRequestUrl,
    });

    expect(result).toEqual({ ok: false, kind: "rate_limited", retryAfterSeconds: 17 });
  });

  it("returns unavailable for an unreadable provider response", async () => {
    const result = await observePullRequest({
      run: async () => "not-json",
      repositoryRoot,
      pullRequestUrl: fixture.pullRequestUrl,
    });

    expect(result).toEqual({ ok: false, kind: "unavailable" });
  });

  it("does not invoke GitHub for a malformed pull-request URL", async () => {
    let called = false;
    const result = await observePullRequest({
      run: async () => { called = true; return ""; },
      repositoryRoot,
      pullRequestUrl: "https://github.com/inercia/openclaw-factory/issues/42",
    });

    expect(result).toEqual({ ok: false, kind: "not_found" });
    expect(called).toBe(false);
  });
});
