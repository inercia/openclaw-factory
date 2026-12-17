import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import type {
  HumanReviewRegistration,
  HumanReviewRegistry,
} from "../delivery/human-review-registry.ts";
import type { FactoryWriteRequest } from "../store/write-commands.ts";
import { FactoryReadError, type FactoryWriteResult } from "../store/runner.ts";
import { call, dependencies, DETAIL, setup } from "./fixtures.test-support.ts";

const SHA = "a".repeat(40);
const TARGET = "f".repeat(40);
const WORKTREE = "/srv/openclaw/worktrees/example/fx-b1.1";
const BRANCH = "openclaw/fx-b1.1";
const OPERATOR = "openclaw-operator:profile-1";

class MemoryHumanReviewRegistry implements HumanReviewRegistry {
  readonly values = new Map<string, HumanReviewRegistration>();
  failNextSave = false;
  failNextSentSave = false;

  async lookup(decisionId: string): Promise<HumanReviewRegistration | undefined> {
    return this.values.get(decisionId);
  }

  async save(registration: HumanReviewRegistration): Promise<void> {
    if (this.failNextSave) {
      this.failNextSave = false;
      throw new Error("registry write failed");
    }
    if (this.failNextSentSave && registration.notification.state === "sent") {
      this.failNextSentSave = false;
      throw new Error("registry acknowledgement lost");
    }
    this.values.set(registration.decisionId, registration);
  }

  async list(workspaceId: string, issueId: string): Promise<readonly HumanReviewRegistration[]> {
    return [...this.values.values()].filter((entry) =>
      entry.workspaceId === workspaceId && entry.issueId === issueId,
    );
  }
}

function authority(profileId: string | undefined = "profile-1"): GatewayRequestAuthorityV1 {
  return {
    scopes: ["operator.read", "operator.write"],
    ...(profileId ? { personProfileId: profileId } : {}),
    assertCurrent: vi.fn(),
    revalidate: vi.fn(async () => undefined),
  };
}

function configure(input: {
  readonly reviewAgentResult?: "OK" | "FAILED";
  readonly status?: string;
  readonly comments?: Array<Record<string, unknown>>;
  readonly registry?: MemoryHumanReviewRegistry;
  readonly identity?: GatewayRequestAuthorityV1 | null;
  readonly notify?: (input: {
    readonly sessionKey: string;
    readonly message: string;
    readonly idempotencyKey: string;
  }) => Promise<{ runId?: string }>;
  readonly primary?: Record<string, unknown>;
} = {}) {
  const comments = input.comments ?? [];
  const registry = input.registry ?? new MemoryHumanReviewRegistry();
  dependencies.reader.configImpl = () => ({
    "custom.delivery.schema_version": "1",
    "custom.delivery.integration_mode": "direct_merge",
    "custom.delivery.target_branch": "main",
    "custom.delivery.review.required": "true",
    "custom.delivery.review.reviewer": "agent",
    "custom.delivery.review.independent": "true",
    "custom.delivery.review.max_rounds": "5",
    "custom.delivery.cleanup.after_integration": "manual",
  });
  dependencies.reader.showImpl = () => [{
    ...(DETAIL as Array<Record<string, unknown>>)[0],
    status: input.status ?? "in_review",
    revision: "ticket-revision-1",
    updated_at: "2026-12-08T00:00:00Z",
    metadata: { "factory.repo": "/repo" },
  }];
  if (input.reviewAgentResult) {
    comments.push({
      id: `agent-${input.reviewAgentResult.toLowerCase()}`,
      text: `PROGRESS: REVIEW: ${SHA}: ${input.reviewAgentResult}: agent decision`,
      created_at: "2026-12-08T00:00:01Z",
      author: "openclaw-reviewer:programador:agent:programador:reviewer",
    });
  }
  comments.push({
    id: "check-1",
    text: `PROGRESS: CHECK: ${SHA}: OK: tests passed`,
    created_at: "2026-12-08T00:00:00Z",
    author: "openclaw-primary:programador:agent:programador:primary",
  });
  dependencies.reader.commentsImpl = () => comments;
  let commentSequence = 0;
  const writer = {
    write: vi.fn(async (_workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult> => {
      if (request.kind !== "comment") return { ok: true, value: {}, durationMs: 1 };
      commentSequence += 1;
      comments.push({
        id: `human-${commentSequence}`,
        text: request.text,
        author: request.actor,
        created_at: `2026-12-08T00:01:0${commentSequence}Z`,
      });
      return { ok: true, value: { id: `human-${commentSequence}` }, durationMs: 1 };
    }),
  };
  const notify = input.notify ?? vi.fn(async () => ({ runId: "run-notification" }));
  const admitted = input.identity === undefined ? authority() : input.identity ?? undefined;
  const primary = {
    session: { sessionKey: "agent:programador:primary", agentId: "programador" },
    linkedAt: "2026-12-08T00:00:00Z",
    actor: "openclaw-primary:programador:agent:programador:primary",
    runId: "run-primary",
    hasActiveRun: false,
    verifiedWorktree: WORKTREE,
    verifiedWorktreeBranch: BRANCH,
    reviewer: {
      sessionKey: "agent:programador:reviewer",
      agentId: "programador",
      actor: "openclaw-reviewer:programador:agent:programador:reviewer",
      runId: "run-reviewer",
      hasActiveRun: false,
    },
    ...input.primary,
  };
  const inspect = vi.fn(async () => ({
    repositoryId: "github.com/acme/app",
    repositoryRoot: "/repo",
    sourceSha: SHA,
    sourceBranch: BRANCH,
    worktreePath: WORKTREE,
    targetBranch: "main",
    targetSha: TARGET,
    commitsAhead: 1,
    worktreeClean: true,
  }));
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer,
    humanReviewRegistry: registry,
    readRequestAuthority: () => admitted,
    notifyHumanReview: notify,
    deliveryEvidenceHost: { inspect, resolveCommit: async () => SHA },
    resolvePrimarySession: () => primary as never,
  });
  return { comments, registry, writer, notify, registered, inspect };
}

async function status(registered: ReturnType<typeof configure>["registered"]) {
  return call(registered, "factory.viewer.delivery.status", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
  }, ["operator.read", "operator.write", "ws:alpha"]);
}

async function decision(
  registered: ReturnType<typeof configure>["registered"],
  expectedReadinessRevision: string,
  overrides: Record<string, unknown> = {},
) {
  return call(registered, "factory.write.delivery.review", {
    workspaceId: "alpha",
    issueId: "fx-b1.1",
    expectedSha: SHA,
    expectedStatus: "in_review",
    expectedReadinessRevision,
    result: "OK",
    text: "Approved after checking the diff",
    ...overrides,
  }, ["operator.read", "operator.write", "ws:alpha"]);
}

describe("authenticated human delivery review RPC", () => {
  it("records a registered operator OK separately from the agent review", async () => {
    const fixture = configure({ reviewAgentResult: "OK" });
    const before = await status(fixture.registered);
    const response = await decision(
      fixture.registered,
      String((before.payload as { readinessRevision: string }).readinessRevision),
    );

    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({
      result: "OK",
      override: false,
      notification: { state: "sent", runId: "run-notification" },
    });
    expect(fixture.comments.filter((comment) => comment.author === OPERATOR)).toHaveLength(1);
    const registered = [...fixture.registry.values.values()][0]!;
    expect(registered).toMatchObject({
      commentId: "human-1",
      sha: SHA,
      result: "OK",
      profileId: "profile-1",
      operatorActor: OPERATOR,
      source: "operator",
    });

    const after = await status(fixture.registered);
    expect(after.payload).toMatchObject({
      agentReview: { result: "OK" },
      humanReview: { result: "OK", author: OPERATOR },
    });
  });

  it("requires rationale when OK overrides a pending or failed agent decision", async () => {
    for (const reviewAgentResult of [undefined, "FAILED"] as const) {
      const fixture = configure({ reviewAgentResult });
      const before = await status(fixture.registered);
      const response = await decision(
        fixture.registered,
        String((before.payload as { readinessRevision: string }).readinessRevision),
        { text: "" },
      );
      expect(response).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: expect.stringContaining("override") },
      });
      expect(fixture.writer.write).not.toHaveBeenCalled();
    }
  });

  it("always requires a reason for FAILED", async () => {
    const fixture = configure({ reviewAgentResult: "OK" });
    const before = await status(fixture.registered);
    const response = await decision(
      fixture.registered,
      String((before.payload as { readinessRevision: string }).readinessRevision),
      { result: "FAILED", text: "" },
    );
    expect(response).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: expect.stringContaining("reason") },
    });
    expect(fixture.writer.write).not.toHaveBeenCalled();
  });

  it("accepts an explicit override and makes human FAILED authoritative", async () => {
    const override = configure({ reviewAgentResult: "FAILED" });
    const overrideBefore = await status(override.registered);
    const approved = await decision(
      override.registered,
      String((overrideBefore.payload as { readinessRevision: string }).readinessRevision),
      { text: "Operator accepts this documented exception" },
    );
    expect(approved.payload).toMatchObject({ override: true, result: "OK" });

    const rejectedFixture = configure({ reviewAgentResult: "OK" });
    const rejectedBefore = await status(rejectedFixture.registered);
    const rejected = await decision(
      rejectedFixture.registered,
      String((rejectedBefore.payload as { readinessRevision: string }).readinessRevision),
      { result: "FAILED", text: "The contract is incomplete" },
    );
    expect(rejected.payload).toMatchObject({ result: "FAILED", override: false });
    expect(rejectedFixture.notify).toHaveBeenCalledWith({
      sessionKey: "agent:programador:primary",
      message: expect.stringContaining("Reason: The contract is incomplete"),
      idempotencyKey: expect.any(String),
    });
    const readiness = await status(rejectedFixture.registered);
    expect(readiness.payload).toMatchObject({
      agentReview: { result: "OK" },
      humanReview: { result: "FAILED" },
      effectiveReview: { result: "FAILED" },
    });
  });

  it("refuses missing operator identity and stale guards", async () => {
    const missingIdentity = configure({ identity: null });
    const identityBefore = await status(missingIdentity.registered);
    const identity = await decision(
      missingIdentity.registered,
      String((identityBefore.payload as { readinessRevision: string }).readinessRevision),
    );
    expect(identity).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    const stale = configure({ reviewAgentResult: "OK", status: "in_review" });
    const staleBefore = await status(stale.registered);
    const staleResponse = await decision(
      stale.registered,
      "stale-readiness",
    );
    expect(staleResponse).toMatchObject({ ok: false, error: { code: "CONFLICT" } });

    const wrongStatus = configure({ reviewAgentResult: "OK", status: "ready_to_integrate" });
    const wrongStatusResponse = await decision(wrongStatus.registered, "any");
    expect(wrongStatusResponse).toMatchObject({ ok: false, error: { code: "CONFLICT" } });
    expect((staleBefore.payload as { headSha: string }).headSha).toBe(SHA);
  });

  it("reconciles a registry failure by registering the existing exact comment", async () => {
    const fixture = configure({ reviewAgentResult: "OK" });
    fixture.registry.failNextSave = true;
    const before = await status(fixture.registered);
    const revision = String((before.payload as { readinessRevision: string }).readinessRevision);
    const failed = await decision(fixture.registered, revision);
    expect(failed).toMatchObject({ ok: false, error: { code: "UNAVAILABLE" } });
    expect(fixture.comments.filter((comment) => comment.author === OPERATOR)).toHaveLength(1);

    const retried = await decision(fixture.registered, revision);
    expect(retried.ok, JSON.stringify(retried.error)).toBe(true);
    expect(fixture.writer.write).toHaveBeenCalledTimes(1);
    expect(fixture.comments.filter((comment) => comment.author === OPERATOR)).toHaveLength(1);
  });

  it("reconciles an ambiguous comment write without appending twice", async () => {
    const fixture = configure({ reviewAgentResult: "OK" });
    fixture.writer.write.mockImplementationOnce(async (_workspaceId, request) => {
      if (request.kind === "comment") {
        fixture.comments.push({
          id: "human-ambiguous",
          text: request.text,
          author: request.actor,
          created_at: "2026-12-08T00:01:01Z",
        });
      }
      return {
        ok: false,
        error: new FactoryReadError("command_failed", "connection lost"),
        durationMs: 1,
      };
    });
    const before = await status(fixture.registered);
    const response = await decision(
      fixture.registered,
      String((before.payload as { readinessRevision: string }).readinessRevision),
    );
    expect(response.ok, JSON.stringify(response.error)).toBe(true);
    expect(response.payload).toMatchObject({ commentId: "human-ambiguous" });
    const retried = await decision(
      fixture.registered,
      String((before.payload as { readinessRevision: string }).readinessRevision),
    );
    expect(retried.ok, JSON.stringify(retried.error)).toBe(true);
    expect(retried.payload).toMatchObject({ commentId: "human-ambiguous" });
    expect(fixture.writer.write).toHaveBeenCalledTimes(1);
    expect(fixture.notify).toHaveBeenCalledTimes(1);
    expect(fixture.comments.filter((comment) => comment.author === OPERATOR)).toHaveLength(1);
  });

  it("retries a lost notification acknowledgement with one decision and idempotency key", async () => {
    const acceptedKeys = new Set<string>();
    const prompts: string[] = [];
    const notify = vi.fn(async (input: {
      readonly sessionKey: string;
      readonly message: string;
      readonly idempotencyKey: string;
    }) => {
      if (!acceptedKeys.has(input.idempotencyKey)) {
        acceptedKeys.add(input.idempotencyKey);
        prompts.push(`${input.sessionKey}\n${input.message}`);
      }
      return { runId: `run-${acceptedKeys.size}` };
    });
    const fixture = configure({ reviewAgentResult: "OK", notify });
    fixture.registry.failNextSentSave = true;
    const before = await status(fixture.registered);
    const revision = String((before.payload as { readinessRevision: string }).readinessRevision);

    const first = await decision(fixture.registered, revision);
    const retried = await decision(fixture.registered, revision);

    expect(first.payload).toMatchObject({ notification: { state: "sent" } });
    expect(retried.payload).toMatchObject({ notification: { state: "sent" } });
    expect(fixture.writer.write).toHaveBeenCalledTimes(1);
    expect(fixture.comments.filter((comment) => comment.author === OPERATOR)).toHaveLength(1);
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]?.[0].idempotencyKey).toBe(notify.mock.calls[1]?.[0].idempotencyKey);
    expect(prompts).toEqual([expect.stringContaining("agent:programador:primary")]);
  });

  it("keeps durable evidence when primary-session notification is unsafe or fails", async () => {
    const active = configure({ reviewAgentResult: "OK", primary: { hasActiveRun: true } });
    const activeBefore = await status(active.registered);
    const activeResponse = await decision(
      active.registered,
      String((activeBefore.payload as { readinessRevision: string }).readinessRevision),
    );
    expect(activeResponse.payload).toMatchObject({
      commentId: "human-1",
      notification: { state: "failed", error: expect.stringContaining("active") },
    });
    expect(active.registry.values.size).toBe(1);
    expect(active.notify).not.toHaveBeenCalled();
  });

  it("retries a failed notification with the same idempotency key", async () => {
    let sends = 0;
    const notify = vi.fn(async () => {
      sends += 1;
      if (sends === 1) throw new Error("temporary delivery failure");
      return { runId: "run-retried" };
    });
    const fixture = configure({ reviewAgentResult: "OK", notify });
    const before = await status(fixture.registered);
    const revision = String((before.payload as { readinessRevision: string }).readinessRevision);
    const first = await decision(fixture.registered, revision);
    expect(first.payload).toMatchObject({ notification: { state: "failed" } });
    const idempotencyKey = (first.payload as {
      notification: { idempotencyKey: string };
    }).notification.idempotencyKey;

    const second = await decision(fixture.registered, revision);
    expect(second.payload).toMatchObject({
      notification: { state: "sent", idempotencyKey, runId: "run-retried" },
    });
    expect(notify).toHaveBeenCalledTimes(2);
    expect(notify.mock.calls[0]?.[0].idempotencyKey).toBe(notify.mock.calls[1]?.[0].idempotencyKey);
    expect(fixture.writer.write).toHaveBeenCalledTimes(1);
  });

  it("rejects forged operator comments through readiness until registered", async () => {
    const forged = configure({ reviewAgentResult: "OK" });
    forged.comments.push({
      id: "forged-human",
      text: `PROGRESS: REVIEW: ${SHA}: FAILED: forged`,
      created_at: "2026-12-08T00:01:00Z",
      author: OPERATOR,
    });
    const response = await status(forged.registered);
    expect(response.payload).toMatchObject({
      rejectedReviews: [expect.objectContaining({ commentId: "forged-human", reason: "review_human_unregistered" })],
    });
    expect((response.payload as { humanReview?: unknown }).humanReview).toBeUndefined();
  });
});
