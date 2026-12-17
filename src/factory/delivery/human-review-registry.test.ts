import { describe, expect, it } from "vitest";
import {
  KeyedHumanReviewRegistry,
  humanReviewAttemptId,
  humanReviewDecisionId,
  type HumanReviewRegistration,
} from "./human-review-registry.ts";

const registration = (): HumanReviewRegistration => ({
  schemaVersion: 1,
  workspaceId: "board",
  issueId: "ob-1",
  decisionId: "review-1",
  attemptId: "attempt-1",
  commentId: "comment-1",
  operatorActor: "openclaw-operator:profile-1",
  sha: "a".repeat(40),
  result: "OK",
  profileId: "profile-1",
  source: "operator",
  text: "Approved by operator",
  createdAt: "2026-12-08T00:00:00Z",
  readinessRevision: "readiness-1",
  override: true,
  notification: {
    idempotencyKey: "notification-1",
    message: "continue",
    state: "pending",
  },
});

describe("human review registry", () => {
  it("stores and retrieves one complete authenticated decision by key", async () => {
    const values = new Map<string, unknown>();
    const registry = new KeyedHumanReviewRegistry({
      lookup: async (key) => values.get(key),
      register: async (key, value) => { values.set(key, value); },
      entries: async () => [...values].map(([key, value]) => ({ key, value })),
    });
    await registry.save(registration());

    await expect(registry.lookup("review-1")).resolves.toMatchObject({
      commentId: "comment-1",
      profileId: "profile-1",
      source: "operator",
      override: true,
    });
    await expect(registry.list("board", "ob-1")).resolves.toHaveLength(1);
    await expect(registry.list("other", "ob-1")).resolves.toEqual([]);
  });

  it("ignores malformed or key-mismatched retained entries", async () => {
    const value = registration();
    const registry = new KeyedHumanReviewRegistry({
      lookup: async () => value,
      register: async () => undefined,
      entries: async () => [
        { key: "factory-human-review:v1:wrong", value },
        { key: "factory-human-review:v1:review-1", value: { ...value, sha: "bad" } },
      ],
    });
    await expect(registry.lookup("wrong")).resolves.toBeUndefined();
    await expect(registry.list("board", "ob-1")).resolves.toEqual([]);
  });

  it("derives a stable attempt boundary from the guarded request facts", () => {
    const input = {
      workspaceId: "board",
      issueId: "ob-1",
      readinessRevision: "revision-1",
      sha: "A".repeat(40),
      profileId: "profile-1",
      result: "OK" as const,
      text: " Approved ",
    };
    const first = humanReviewAttemptId(input);
    expect(humanReviewAttemptId({ ...input, sha: input.sha.toLowerCase(), text: "Approved" })).toBe(first);
    expect(humanReviewAttemptId({ ...input, text: "Different" })).not.toBe(first);
    expect(humanReviewDecisionId(first)).toBe(`review-${first}`);
  });
});
