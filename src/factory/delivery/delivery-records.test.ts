import { describe, expect, it } from "vitest";

import { buildDeliveryReadiness } from "./delivery-record-state.ts";
import {
  deliveryReviewRound,
  formatIntegratedDeliveryRecord,
  formatVerifiedDeliveryRecord,
  latestDeliveryRecord,
  parseFinalDeliveryRecords,
  parseDeliveryRecords,
  resolveDeliveryReviews,
  resolveDeliveryRecords,
  resolveEffectiveDeliveryReview,
} from "../../shared/delivery-records.ts";
import type { DeliveryEvidenceState } from "./delivery-evidence.ts";
import { deliveryPolicyRevision, type DeliveryPolicy } from "./delivery-policy.ts";
import { decideDeliveryTransition } from "./delivery-transitions.ts";

const comment = (
  id: string,
  text: string,
  created_at = `2026-11-24T00:${id.padStart(2, "0")}:00Z`,
  author?: string,
) => ({ id, text, created_at, ...(author ? { author } : {}) });

describe("delivery records", () => {
  it("validates canonical integrated and non-code delivery records", () => {
    const integrated = formatIntegratedDeliveryRecord({
      source: "A".repeat(40),
      targetBranch: "main",
      resultingSha: "b".repeat(40),
      checks: "npm run check",
      limitations: "none",
    });
    const verified = formatVerifiedDeliveryRecord({
      result: "deployment verified",
      limitations: "no rollback drill",
    });
    const parsed = parseFinalDeliveryRecords([
      comment("1", integrated, "2026-01-01T00:00:00Z"),
      comment("2", verified, "2026-01-01T00:01:00Z"),
    ]);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.records).toMatchObject([
      {
        outcome: "INTEGRATED",
        source: "a".repeat(40),
        targetBranch: "main",
        resultingSha: "b".repeat(40),
        checks: "npm run check",
        limitations: "none",
      },
      { outcome: "VERIFIED", result: "deployment verified", limitations: "no rollback drill" },
    ]);
    expect(() => formatVerifiedDeliveryRecord({ result: "", limitations: "none" })).toThrow();
    expect(parseFinalDeliveryRecords([
      comment("3", "PROGRESS: DELIVERY: INTEGRATED: source=nope: target=main@nope: checks=ok: limitations=none"),
    ]).diagnostics).toHaveLength(1);
  });

  it("parses case-insensitive, whitespace-tolerant and multiline records", () => {
    const parsed = parseDeliveryRecords([
      comment("1", "  progress : CHECK : ABCDEF1 : ok : npm run check\n  passed cleanly"),
      comment("2", "PROGRESS: REVIEW: 1234567890abcdef: FAILED: requested changes\nfix one test"),
    ]);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.records).toMatchObject([
      { kind: "check", sha: "abcdef1", result: "OK", text: "npm run check\n  passed cleanly" },
      { kind: "review", sha: "1234567890abcdef", result: "FAILED", text: "requested changes\nfix one test" },
    ]);
  });

  it("parses delivery records after same-line prefixes", () => {
    const parsed = parseDeliveryRecords([
      comment("1", "$PROGRESS: CHECK: ABCDEF1: OK: npm run check\npassed"),
      comment("2", "> PROGRESS: REVIEW: abcdef2: FAILED: fix tests"),
    ]);
    expect(parsed.diagnostics).toEqual([]);
    expect(parsed.records).toMatchObject([
      { kind: "check", sha: "abcdef1", text: "npm run check\npassed" },
      { kind: "review", sha: "abcdef2", text: "fix tests" },
    ]);
  });

  it("preserves an optional author through parsing, resolution and latest-record state", async () => {
    const parsed = parseDeliveryRecords([
      comment("1", "PROGRESS: CHECK: abcdef1: OK: authored", undefined, "reviewer-a"),
      comment("2", "PROGRESS: REVIEW: abcdef2: OK: legacy"),
    ]);
    expect(parsed.records.map((record) => record.author)).toEqual(["reviewer-a", undefined]);

    const resolved = await resolveDeliveryRecords(parsed.records, async (sha) => sha[0]!.repeat(40));
    expect(latestDeliveryRecord(resolved.records, "check", "a".repeat(40))?.author).toBe("reviewer-a");
    expect(latestDeliveryRecord(resolved.records, "review", "a".repeat(40))?.author).toBeUndefined();
  });

  it("reports malformed CHECK and REVIEW records without counting them", () => {
    const parsed = parseDeliveryRecords([
      comment("1", "PROGRESS: CHECK: nope: OK: text"),
      comment("2", "PROGRESS: REVIEW: abcdef1: MAYBE: text"),
      comment("3", "ordinary progress"),
    ]);
    expect(parsed.records).toEqual([]);
    expect(parsed.diagnostics.map((entry) => entry.code)).toEqual([
      "record_malformed",
      "record_malformed",
    ]);
  });

  it("resolves short revisions and lets the latest same-SHA result win in created/id order", async () => {
    const parsed = parseDeliveryRecords([
      comment("b", "PROGRESS: CHECK: abcdef1: OK: fixed", "2026-11-24T01:00:00Z"),
      comment("a", "PROGRESS: CHECK: abcdef1: FAILED: failed", "2026-11-24T01:00:00Z"),
      comment("c", "PROGRESS: CHECK: abcdef1: FAILED: failed later", "2026-11-24T02:00:00Z"),
      comment("d", "PROGRESS: CHECK: abcdef1: OK: passed last", "2026-11-24T03:00:00Z"),
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => "A".repeat(40));
    expect(latestDeliveryRecord(resolved.records, "check", "a".repeat(40))).toMatchObject({ result: "OK", commentId: "d" });
  });

  it("keeps FAILED sticky for one SHA and accepts only the reviewer role author", async () => {
    const sha = "a".repeat(40);
    const parsed = parseDeliveryRecords([
      { id: "1", author: "openclaw-reviewer:writer:agent:writer:review", text: "PROGRESS: REVIEW: aaaaaaa: FAILED: fix one test", created_at: "2026-11-24T01:00:00Z" },
      { id: "2", author: "openclaw-reviewer:writer:agent:writer:review", text: "PROGRESS: REVIEW: aaaaaaa: OK: later OK cannot clear failure", created_at: "2026-11-24T02:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => sha);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryAgentId: "writer",
        primaryRunId: "run-implement",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: "openclaw-reviewer:writer:agent:writer:review",
        reviewerAgentId: "writer",
        reviewerRunId: "run-review",
      },
    });
    expect(readiness.review).toMatchObject({ result: "FAILED", author: "openclaw-reviewer:writer:agent:writer:review" });
    expect(readiness.blockers).toContain("review_failed");
    expect(readiness.blockers).not.toContain("review_not_independent");
  });

  it("blocks a correctly attributed review when the reviewer role is ambiguous", async () => {
    const sha = "a".repeat(40);
    const parsed = parseDeliveryRecords([{
      id: "1",
      author: "openclaw-reviewer:writer:agent:writer:review",
      text: `PROGRESS: REVIEW: ${sha}: OK: approved`,
      created_at: "2026-11-24T01:00:00Z",
    }]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => sha);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewerSessionAmbiguous: true,
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryAgentId: "writer",
        primaryRunId: "run-implement",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: "openclaw-reviewer:writer:agent:writer:review",
        reviewerAgentId: "writer",
        reviewerRunId: "run-review",
      },
    });
    expect(readiness.blockers).toContain("reviewer_session_ambiguous");
  });

  it("rejects a primary-run review and an unattributed reviewer comment", async () => {
    const sha = "a".repeat(40);
    const parsed = parseDeliveryRecords([{ id: "1", author: "openclaw-primary:writer:agent:writer:primary", text: `PROGRESS: REVIEW: ${sha}: OK: self`, created_at: "2026-11-24T01:00:00Z" }]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => sha);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryAgentId: "writer",
        primaryRunId: "run-same",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: "openclaw-reviewer:writer:agent:writer:review",
        reviewerAgentId: "writer",
        reviewerRunId: "run-same",
      },
    });
    expect(readiness.review).toBeUndefined();
    expect(readiness.blockers).toEqual(expect.arrayContaining(["reviewer_identity_unverified", "review_not_independent"]));
  });

  it("marks unknown and ambiguous revisions as diagnostics", async () => {
    const parsed = parseDeliveryRecords([comment("1", "PROGRESS: CHECK: abcdef1: OK: text")]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => { throw new Error("ambiguous"); });
    expect(resolved.records).toEqual([]);
    expect(resolved.diagnostics[0]?.code).toBe("record_sha_unresolved");
  });

  it("reads all comments rather than applying the UI 100-comment cap", () => {
    const comments = Array.from({ length: 125 }, (_, index) =>
      comment(String(index).padStart(3, "0"), index === 124 ? "PROGRESS: CHECK: abcdef1: OK: final" : `text ${index}`),
    );
    expect(parseDeliveryRecords(comments).records).toHaveLength(1);
  });

  it("distinguishes missing, failed and stale records", async () => {
    const head = "a".repeat(40);
    const other = "b".repeat(40);
    const parsed = parseDeliveryRecords([
      comment("1", "PROGRESS: CHECK: bbbbbbb: OK: old"),
      comment("2", "PROGRESS: REVIEW: aaaaaaa: FAILED: rejected"),
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async (sha) => sha[0] === "b" ? other : head);
    const readiness = buildDeliveryReadiness({
      headSha: head,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "target",
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
    });
    expect(readiness.blockers).toEqual(expect.arrayContaining(["check_stale", "reviewer_identity_unverified"]));
  });

  it("reports a source at the target tip as nothing to integrate", () => {
    const sha = "a".repeat(40);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      commitsAhead: 0,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: [],
      evidenceState: { status: "absent" },
    });
    expect(readiness.blockers).toEqual(expect.arrayContaining(["nothing_to_integrate"]));
  });

  it("reports an equal source and target tip as nothing to integrate", () => {
    const sha = "a".repeat(40);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: sha.toUpperCase(),
      records: [],
      evidenceState: { status: "absent" },
    });
    expect(readiness.blockers).toContain("nothing_to_integrate");
  });

  it("accepts only valid all-passed legacy evidence for the exact HEAD", () => {
    const sha = "a".repeat(40);
    const valid = {
      status: "valid",
      raw: {},
      evidence: {
        implementation: { headSha: sha, checks: [{ name: "check", status: "passed" }] },
      },
    } as unknown as DeliveryEvidenceState;
    const accepted = buildDeliveryReadiness({ headSha: sha, worktreeClean: true, repositoryId: "github.com/acme/project", repositoryRoot: "/repo", worktreePath: "/work", sourceBranch: "feature", targetBranch: "main", targetSha: "target", records: [], evidenceState: valid });
    expect(accepted.legacy).toBe(true);
    expect(accepted.check?.result).toBe("OK");

    const wrong = buildDeliveryReadiness({ headSha: "b".repeat(40), worktreeClean: true, repositoryId: "github.com/acme/project", repositoryRoot: "/repo", worktreePath: "/work", sourceBranch: "feature", targetBranch: "main", targetSha: "target", records: [], evidenceState: valid });
    expect(wrong.legacy).toBe(false);
    expect(wrong.blockers).toContain("check_missing");
  });

  it("allows a current-SHA review from an isolated same-agent reviewer run", async () => {
    const sha = "a".repeat(40);
    const parsed = parseDeliveryRecords([
      { id: "1", author: "openclaw-primary:writer:agent:writer:primary", text: `PROGRESS: CHECK: ${sha}: OK: checks passed`, created_at: "2026-11-24T01:00:00Z" },
      { id: "2", author: "openclaw-reviewer:writer:agent:writer:review", text: `PROGRESS: REVIEW: ${sha}: OK: approved`, created_at: "2026-11-24T02:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => sha);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryAgentId: "writer",
        primaryRunId: "run-implement",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: "openclaw-reviewer:writer:agent:writer:review",
        reviewerAgentId: "writer",
        reviewerRunId: "run-review",
        reviewerHasActiveRun: false,
      },
    });
    expect(readiness.review?.result).toBe("OK");
    expect(readiness.blockers).not.toEqual(expect.arrayContaining([
      "review_missing", "review_failed", "reviewer_identity_unverified", "review_not_independent", "review_run_missing",
    ]));
    const policy: DeliveryPolicy = {
      schemaVersion: 1,
      integrationMode: "direct_merge",
      targetBranch: "main",
      review: { required: true, reviewer: "agent", independent: true },
      cleanup: { afterIntegration: "manual" },
      integration: { execution: "manual", trigger: "explicit" },
    };
    const transition = decideDeliveryTransition({
      policyState: { status: "initialized", policy, revision: deliveryPolicyRevision(policy), defaultsApplied: [], unknownKeys: [] },
      evidenceState: { status: "absent" },
      readiness,
      from: "in_review",
      to: "ready_to_integrate",
      isContainer: false,
      openChildren: 0,
    });
    expect(transition).toMatchObject({ allowed: true, to: "ready_to_integrate" });
  });

  it("applies CHECK, REVIEW and independent-review gates to transition rows", () => {
    const policy: DeliveryPolicy = {
      schemaVersion: 1,
      integrationMode: "direct_merge",
      targetBranch: "main",
      review: { required: true, reviewer: "either", independent: true },
      cleanup: { afterIntegration: "manual" },
      integration: { execution: "manual", trigger: "explicit" },
    };
    const state = {
      status: "initialized" as const,
      policy,
      revision: deliveryPolicyRevision(policy),
      defaultsApplied: [],
      unknownKeys: [],
    };
    const base = buildDeliveryReadiness({
      headSha: "a".repeat(40),
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: [],
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
    });
    const handoff = decideDeliveryTransition({
      policyState: state,
      evidenceState: { status: "absent" },
      readiness: base,
      from: "in_progress",
      to: "in_review",
      isContainer: false,
      openChildren: 0,
    });
    expect(handoff.allowed).toBe(false);
    expect(handoff.blockers).toEqual(expect.arrayContaining(["check_missing"]));

    const checked = {
      ...base,
      check: { sha: base.headSha, result: "OK" as const, text: "passed", commentId: "c1", createdAt: "" },
      blockers: ["review_missing", "reviewer_identity_unverified"],
    };
    const integration = decideDeliveryTransition({
      policyState: state,
      evidenceState: { status: "absent" },
      readiness: checked,
      from: "in_review",
      to: "ready_to_integrate",
      isContainer: false,
      openChildren: 0,
    });
    expect(integration.allowed).toBe(false);
    expect(integration.blockers).toEqual(expect.arrayContaining([
      "review_missing",
      "reviewer_identity_unverified",
    ]));
  });

  it("keeps agent and human v2 review decisions separate and applies human precedence", async () => {
    const sha = "a".repeat(40);
    const records = parseDeliveryRecords([
      { id: "1", author: "openclaw-reviewer:writer:agent:writer:review", text: `PROGRESS: REVIEW: ${sha}: FAILED: agent findings`, created_at: "2026-11-24T01:00:00Z" },
      { id: "2", author: "openclaw-operator:operator-1", text: `PROGRESS: REVIEW: ${sha}: OK: authoritative approval`, created_at: "2026-11-24T01:05:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(records.records, async () => sha);
    const readiness = buildDeliveryReadiness({
      headSha: sha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewSchemaVersion: 2,
      reviewReviewer: "both",
      registeredHumanReviews: [{ commentId: "2", operatorActor: "openclaw-operator:operator-1", override: true }],
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryAgentId: "writer",
        primaryRunId: "run-implement",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: "openclaw-reviewer:writer:agent:writer:review",
        reviewerAgentId: "writer",
        reviewerRunId: "run-review",
        reviewerHasActiveRun: false,
      },
    });
    expect(readiness.agentReview).toMatchObject({ result: "FAILED" });
    expect(readiness.humanReview).toMatchObject({ result: "OK" });
    expect(readiness.effectiveReview).toEqual(readiness.humanReview);
    expect(readiness.blockers).not.toContain("review_failed");
  });

  it("computes precise agent and human blockers for guard decisions", async () => {
    const sha = "a".repeat(40);
    const reviewer = "openclaw-reviewer:writer:agent:writer:review";
    const operator = "openclaw-operator:operator-1";
    const identity = {
      primarySessionKey: "agent:writer:primary",
      primaryActor: "openclaw-primary:writer:agent:writer:primary",
      primaryAgentId: "writer",
      primaryRunId: "run-implement",
      reviewerSessionKey: "agent:writer:review",
      reviewerActor: reviewer,
      reviewerAgentId: "writer",
      reviewerRunId: "run-review",
      reviewerHasActiveRun: false,
    };
    const readinessFor = async (comments: ReturnType<typeof comment>[], overrides: {
      readonly registered?: readonly { commentId: string; operatorActor: string; override?: boolean }[];
      readonly reviewer?: "agent" | "human" | "both";
      readonly identityOverride?: typeof identity;
      readonly worktreeClean?: boolean;
    } = {}) => {
      const parsed = parseDeliveryRecords(comments);
      const resolved = await resolveDeliveryRecords(parsed.records, async () => sha);
      return buildDeliveryReadiness({
        headSha: sha,
        worktreeClean: overrides.worktreeClean ?? true,
        repositoryId: "github.com/acme/project",
        repositoryRoot: "/repo",
        worktreePath: "/work",
        sourceBranch: "feature",
        targetBranch: "main",
        targetSha: "b".repeat(40),
        records: resolved.records,
        diagnostics: [...parsed.diagnostics, ...resolved.diagnostics],
        evidenceState: { status: "absent" },
        requireReview: true,
        reviewIndependent: true,
        reviewSchemaVersion: 2,
        reviewReviewer: overrides.reviewer ?? "both",
        reviewIdentity: overrides.identityOverride ?? identity,
        ...(overrides.registered ? { registeredHumanReviews: overrides.registered } : {}),
      });
    };
    const check = comment("check", `PROGRESS: CHECK: ${sha}: OK: checks passed`, "2026-11-24T00:00:00Z", identity.primaryActor);
    const agentFailed = comment("agent", `PROGRESS: REVIEW: ${sha}: FAILED: agent findings`, "2026-11-24T01:00:00Z", reviewer);
    const agentOk = comment("agent", `PROGRESS: REVIEW: ${sha}: OK: agent approved`, "2026-11-24T01:00:00Z", reviewer);
    const humanOk = comment("human", `PROGRESS: REVIEW: ${sha}: OK: operator approved`, "2026-11-24T02:00:00Z", operator);
    const humanFailed = comment("human", `PROGRESS: REVIEW: ${sha}: FAILED: operator findings`, "2026-11-24T02:00:00Z", operator);

    const agentFailure = await readinessFor([check, agentFailed], { reviewer: "agent" });
    expect(agentFailure.blockers).toContain("review_failed");
    expect(agentFailure.blockers).not.toContain("review_not_independent");

    const override = await readinessFor([check, agentFailed, humanOk], {
      reviewer: "both",
      registered: [{ commentId: "human", operatorActor: operator, override: true }],
      worktreeClean: false,
    });
    expect(override.effectiveReview).toEqual(override.humanReview);
    expect(override.blockers).not.toEqual(expect.arrayContaining([
      "review_failed", "review_agent_missing", "review_human_missing", "reviewer_identity_unverified",
    ]));
    expect(override.blockers).toContain("worktree_dirty");
    const transitionPolicy: DeliveryPolicy = {
      schemaVersion: 2,
      integrationMode: "direct_merge",
      targetBranch: "main",
      review: { required: true, reviewer: "both", independent: true },
      cleanup: { afterIntegration: "manual" },
      integration: { execution: "linked_session_prompt", trigger: "automatic", handoff: "staged" },
      pullRequest: { merge: "manual", method: "merge" },
    };
    const transitionInput = {
      policyState: {
        status: "initialized" as const,
        policy: transitionPolicy,
        revision: deliveryPolicyRevision(transitionPolicy),
        defaultsApplied: [],
        unknownKeys: [],
        migrationAvailable: false,
      },
      evidenceState: { status: "absent" as const },
      from: "in_review",
      to: "ready_to_integrate",
      isContainer: false,
      openChildren: 0,
    };
    expect(decideDeliveryTransition({ ...transitionInput, readiness: override })).toMatchObject({
      allowed: false,
      blockers: ["worktree_dirty"],
    });
    const cleanOverride = { ...override, worktreeClean: true, blockers: override.blockers.filter((code) => code !== "worktree_dirty") };
    expect(decideDeliveryTransition({ ...transitionInput, readiness: cleanOverride })).toMatchObject({
      allowed: true,
      to: "ready_to_integrate",
    });
    const noCheckOverride = await readinessFor([agentFailed, humanOk], {
      registered: [{ commentId: "human", operatorActor: operator, override: true }],
    });
    expect(decideDeliveryTransition({ ...transitionInput, readiness: noCheckOverride })).toMatchObject({
      allowed: false,
      blockers: ["check_missing"],
    });

    const rejected = await readinessFor([check, agentOk, humanFailed], {
      registered: [{ commentId: "human", operatorActor: operator }],
    });
    expect(rejected.effectiveReview).toEqual(rejected.humanReview);
    expect(rejected.blockers).toContain("review_human_rejected");
    expect(rejected.blockers).not.toContain("review_failed");

    const bothWaits = await readinessFor([check, agentOk]);
    expect(bothWaits.blockers).toContain("review_human_missing");

    const forged = await readinessFor([check, agentOk, humanOk]);
    expect(forged.blockers).toEqual(expect.arrayContaining([
      "review_human_missing", "review_human_unregistered",
    ]));

    const malformed = await readinessFor([
      check,
      agentOk,
      comment("human-bad", "PROGRESS: REVIEW: nope: OK: invalid", "2026-11-24T02:00:00Z", operator),
    ]);
    expect(malformed.blockers).toEqual(expect.arrayContaining([
      "review_human_missing", "review_human_record_malformed",
    ]));
  });

  it.each([
    ["missing author", undefined, "review_author_missing"],
    ["primary self-review", "openclaw-primary:writer:agent:writer:primary", "review_agent_primary_session"],
    ["unknown agent", "openclaw-reviewer:outsider:agent:outsider:review", "review_agent_actor_unverified"],
    ["operator-shaped unregistered author", "openclaw-operator:operator-1", "review_human_unregistered"],
  ])("rejects %s without accepting a decision", async (_name, author, reason) => {
    const sha = "a".repeat(40);
    const parsed = parseDeliveryRecords([{
      id: "review-1",
      ...(author ? { author } : {}),
      text: `PROGRESS: REVIEW: ${sha}: OK: not trusted`,
      created_at: "2026-11-24T01:00:00Z",
    }]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => sha);
    const result = resolveDeliveryReviews({
      records: resolved.records,
      headSha: sha,
      attribution: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryRunId: "implementation-run",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: "openclaw-reviewer:writer:agent:writer:review",
        reviewerAgentId: "writer",
        reviewerRunId: "review-run",
      },
    });
    expect(result.agentReview).toBeUndefined();
    expect(result.humanReview).toBeUndefined();
    expect(result.rejectedReviews).toMatchObject([{ commentId: "review-1", reason }]);
  });

  it("accepts registered human revisions latest-wins and keeps agent FAILED sticky", async () => {
    const sha = "a".repeat(40);
    const staleSha = "b".repeat(40);
    const agent = "openclaw-reviewer:writer:agent:writer:review";
    const operator = "openclaw-operator:operator-1";
    const parsed = parseDeliveryRecords([
      { id: "agent-failed", author: agent, text: `PROGRESS: REVIEW: ${sha}: FAILED: findings`, created_at: "2026-11-24T01:00:00Z" },
      { id: "agent-ok", author: agent, text: `PROGRESS: REVIEW: ${sha}: OK: too late`, created_at: "2026-11-24T02:00:00Z" },
      { id: "human-failed", author: operator, text: `PROGRESS: REVIEW: ${sha}: FAILED: first human decision`, created_at: "2026-11-24T03:00:00Z" },
      { id: "human-ok", author: operator, text: `PROGRESS: REVIEW: ${sha}: OK: reconsidered`, created_at: "2026-11-24T04:00:00Z" },
      { id: "stale", author: agent, text: `PROGRESS: REVIEW: ${staleSha}: OK: old round`, created_at: "2026-11-24T05:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async (revision) =>
      revision.startsWith("a") ? sha : staleSha,
    );
    const result = resolveDeliveryReviews({
      records: resolved.records,
      headSha: sha,
      attribution: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryRunId: "implementation-run",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: agent,
        reviewerAgentId: "writer",
        reviewerRunId: "review-run",
      },
      registeredHumanReviews: [
        { commentId: "human-failed", operatorActor: operator },
        { commentId: "human-ok", operatorActor: operator, override: true },
      ],
    });
    expect(result.agentReview).toMatchObject({ result: "FAILED", commentId: "agent-failed" });
    expect(result.humanReview).toMatchObject({ result: "OK", commentId: "human-ok" });
    expect(result.rejectedReviews).toMatchObject([{ commentId: "stale", reason: "review_sha_stale" }]);
    expect(resolveEffectiveDeliveryReview({ reviewer: "both", ...result })).toEqual(result.humanReview);
  });

  it.each([
    ["agent", "FAILED", undefined, "FAILED"],
    ["human", "OK", undefined, undefined],
    ["either", "FAILED", undefined, "FAILED"],
    ["both", "OK", undefined, undefined],
    ["both", "FAILED", undefined, "FAILED"],
  ] as const)("resolves %s policy without a human decision", (reviewer, agentResult, _humanResult, expected) => {
    const agentReview = { sha: "a", result: agentResult, text: "agent", commentId: "a", createdAt: "" };
    expect(resolveEffectiveDeliveryReview({ reviewer, agentReview })?.result).toBe(expected);
  });

  it("does not compose a review source that the reviewer policy disallows", () => {
    const agentReview = { sha: "a", result: "FAILED" as const, text: "agent", commentId: "agent", createdAt: "" };
    const humanReview = { sha: "a", result: "OK" as const, text: "human", commentId: "human", createdAt: "" };
    expect(resolveEffectiveDeliveryReview({ reviewer: "agent", agentReview, humanReview }))
      .toEqual(agentReview);
    expect(resolveEffectiveDeliveryReview({ reviewer: "human", agentReview, humanReview }))
      .toEqual(humanReview);
  });

  it("derives review rounds from distinct older effective failures", async () => {
    const current = "c".repeat(40);
    const first = "a".repeat(40);
    const second = "b".repeat(40);
    const reviewer = "openclaw-reviewer:writer:agent:writer:review";
    const parsed = parseDeliveryRecords([
      { id: "a1", author: reviewer, text: `PROGRESS: REVIEW: ${first}: FAILED: first failure`, created_at: "2026-11-24T01:00:00Z" },
      { id: "a2", author: reviewer, text: `PROGRESS: REVIEW: ${first}: FAILED: duplicate failure`, created_at: "2026-11-24T02:00:00Z" },
      { id: "a3", author: reviewer, text: `PROGRESS: REVIEW: ${first}: OK: too late`, created_at: "2026-11-24T03:00:00Z" },
      { id: "b1", author: reviewer, text: `PROGRESS: REVIEW: ${second}: FAILED: second failure`, created_at: "2026-11-24T04:00:00Z" },
      { id: "c1", author: reviewer, text: `PROGRESS: REVIEW: ${current}: FAILED: current round`, created_at: "2026-11-24T05:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async (sha) => sha);
    expect(deliveryReviewRound(resolved.records, current, {
      reviewer: "both",
      attribution: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryRunId: "implementation-run",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: reviewer,
        reviewerAgentId: "writer",
        reviewerRunId: "review-run",
      },
    })).toBe(3);
  });

  it.each([
    ["human OK overrides an old agent failure", "OK", "FAILED", true, 1],
    ["human failure wins over an old agent OK", "FAILED", "OK", true, 2],
    ["unregistered human comments do not count", "FAILED", "OK", false, 1],
  ])("round counting: %s", async (_name, humanResult, agentResult, registered, expected) => {
    const current = "c".repeat(40);
    const older = "a".repeat(40);
    const reviewer = "openclaw-reviewer:writer:agent:writer:review";
    const operator = "openclaw-operator:operator-1";
    const parsed = parseDeliveryRecords([
      { id: "agent", author: reviewer, text: `PROGRESS: REVIEW: ${older}: ${agentResult}: agent`, created_at: "2026-11-24T01:00:00Z" },
      { id: "human", author: operator, text: `PROGRESS: REVIEW: ${older}: ${humanResult}: operator`, created_at: "2026-11-24T02:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async (sha) => sha);
    expect(deliveryReviewRound(resolved.records, current, {
      reviewer: "both",
      attribution: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryRunId: "implementation-run",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: reviewer,
        reviewerAgentId: "writer",
        reviewerRunId: "review-run",
      },
      ...(registered ? {
        registeredHumanReviews: [{
          commentId: "human",
          operatorActor: operator,
          ...(humanResult === "OK" ? { override: true as const } : {}),
        }],
      } : {}),
    })).toBe(expected);
  });

  it("exposes the derived round and policy maximum in readiness", () => {
    const readiness = buildDeliveryReadiness({
      headSha: "a".repeat(40),
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/work",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "b".repeat(40),
      records: [],
      evidenceState: { status: "absent" },
      reviewMaxRounds: 5,
    });
    expect(readiness).toMatchObject({ reviewRound: 1, reviewMaxRounds: 5 });
  });

  it("requires both decisions unless a registered human approval is an explicit override", () => {
    const agentOk = { sha: "a", result: "OK" as const, text: "agent", commentId: "agent", createdAt: "" };
    const agentFailed = { ...agentOk, result: "FAILED" as const };
    const humanOk = { sha: "a", result: "OK" as const, text: "human", commentId: "human", createdAt: "" };
    const humanOverride = { ...humanOk, override: true };
    const humanFailed = { ...humanOk, result: "FAILED" as const };

    expect(resolveEffectiveDeliveryReview({ reviewer: "both", agentReview: agentOk })).toBeUndefined();
    expect(resolveEffectiveDeliveryReview({ reviewer: "both", humanReview: humanOk })).toBeUndefined();
    expect(resolveEffectiveDeliveryReview({ reviewer: "both", agentReview: agentFailed, humanReview: humanOk }))
      .toEqual(agentFailed);
    expect(resolveEffectiveDeliveryReview({ reviewer: "both", agentReview: agentFailed, humanReview: humanOverride }))
      .toEqual(humanOverride);
    expect(resolveEffectiveDeliveryReview({ reviewer: "both", agentReview: agentOk, humanReview: humanFailed }))
      .toEqual(humanFailed);
    expect(resolveEffectiveDeliveryReview({ reviewer: "agent", agentReview: agentFailed, humanReview: humanOverride }))
      .toEqual(humanOverride);
  });

  it("propagates CHECK and effective human override through a covered publication", async () => {
    const reviewedSha = "a".repeat(40);
    const publishedSha = "b".repeat(40);
    const agent = "openclaw-reviewer:writer:agent:writer:review";
    const operator = "openclaw-operator:operator-1";
    const parsed = parseDeliveryRecords([
      { id: "check", author: "openclaw-primary:writer:agent:writer:primary", text: `PROGRESS: CHECK: ${reviewedSha}: OK: tests passed`, created_at: "2026-11-24T01:00:00Z" },
      { id: "agent-review", author: agent, text: `PROGRESS: REVIEW: ${reviewedSha}: FAILED: findings`, created_at: "2026-11-24T02:00:00Z" },
      { id: "human-review", author: operator, text: `PROGRESS: REVIEW: ${reviewedSha}: OK: accepted override after review`, created_at: "2026-11-24T03:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => reviewedSha);
    const readiness = buildDeliveryReadiness({
      headSha: publishedSha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/published",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "c".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewSchemaVersion: 2,
      reviewReviewer: "both",
      registeredHumanReviews: [{ commentId: "human-review", operatorActor: operator, override: true }],
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryRunId: "implementation-run",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: agent,
        reviewerAgentId: "writer",
        reviewerRunId: "review-run",
        reviewerHasActiveRun: false,
      },
      publicationCoverage: { reviewedSha, covered: true },
    });

    expect(readiness).toMatchObject({
      headSha: publishedSha,
      coveredSourceSha: reviewedSha,
      check: { sha: reviewedSha, result: "OK" },
      agentReview: { sha: reviewedSha, result: "FAILED" },
      humanReview: { sha: reviewedSha, result: "OK", text: "accepted override after review" },
      effectiveReview: { sha: reviewedSha, result: "OK", commentId: "human-review" },
    });
    expect(readiness.blockers).not.toEqual(expect.arrayContaining([
      "check_stale", "review_stale", "review_failed", "check_source_stale",
      "agent_review_source_stale", "human_review_source_stale",
    ]));
  });

  it("keeps CHECK and attributed reviews blocked when publication coverage fails", async () => {
    const reviewedSha = "a".repeat(40);
    const publishedSha = "b".repeat(40);
    const agent = "openclaw-reviewer:writer:agent:writer:review";
    const operator = "openclaw-operator:operator-1";
    const parsed = parseDeliveryRecords([
      { id: "check", text: `PROGRESS: CHECK: ${reviewedSha}: OK: tests passed`, created_at: "2026-11-24T01:00:00Z" },
      { id: "agent-review", author: agent, text: `PROGRESS: REVIEW: ${reviewedSha}: OK: approved`, created_at: "2026-11-24T02:00:00Z" },
      { id: "human-review", author: operator, text: `PROGRESS: REVIEW: ${reviewedSha}: OK: approved`, created_at: "2026-11-24T03:00:00Z" },
    ]);
    const resolved = await resolveDeliveryRecords(parsed.records, async () => reviewedSha);
    const readiness = buildDeliveryReadiness({
      headSha: publishedSha,
      worktreeClean: true,
      repositoryId: "github.com/acme/project",
      repositoryRoot: "/repo",
      worktreePath: "/published",
      sourceBranch: "feature",
      targetBranch: "main",
      targetSha: "c".repeat(40),
      records: resolved.records,
      evidenceState: { status: "absent" },
      requireReview: true,
      reviewIndependent: true,
      reviewReviewer: "both",
      registeredHumanReviews: [{ commentId: "human-review", operatorActor: operator }],
      reviewIdentity: {
        primarySessionKey: "agent:writer:primary",
        primaryActor: "openclaw-primary:writer:agent:writer:primary",
        primaryRunId: "implementation-run",
        reviewerSessionKey: "agent:writer:review",
        reviewerActor: agent,
        reviewerAgentId: "writer",
        reviewerRunId: "review-run",
      },
      publicationCoverage: { reviewedSha, covered: false },
    });

    expect(readiness.check).toBeUndefined();
    expect(readiness.review).toBeUndefined();
    expect(readiness.coveredSourceSha).toBeUndefined();
    expect(readiness.blockers).toEqual(expect.arrayContaining([
      "check_stale", "check_source_stale",
      "review_agent_missing", "review_human_missing",
      "agent_review_source_stale", "human_review_source_stale",
    ]));
  });
});

it("only considers recovery reports from the current attempt and selects the latest", async () => {
  const { latestRecoveryReport } = await import("../../shared/delivery-records.ts");
  const comments = [
    { id: "1", text: "PROGRESS: RECOVERY: abcdef123: OK: old", created_at: "2026-01-01T00:00:00Z" },
    { id: "2", text: "$PROGRESS: RECOVERY: 123456789: OK: tested", created_at: "2026-01-02T00:00:00Z" },
    { id: "3", text: "PROGRESS: RECOVERY: abcdef123: FAILED: failed", created_at: "2026-01-03T00:00:00Z" },
  ];
  expect(latestRecoveryReport(comments, "2026-01-02T00:00:00Z")).toEqual({ sha: "abcdef123", result: "FAILED" });
  expect(latestRecoveryReport(comments, "2026-01-04T00:00:00Z")).toBeUndefined();
});

it("reads the single completion CHECK without accepting the source or base commit", async () => {
  const { latestIntegrationCheck } = await import("../../shared/delivery-records.ts");
  const source = "a".repeat(40);
  const base = "b".repeat(40);
  const merge = "c".repeat(40);
  const comments = [
    { id: "1", text: `PROGRESS: CHECK: ${source}: OK: source tests`, created_at: "2026-01-01T00:00:00Z" },
    { id: "2", text: `PROGRESS: CHECK: ${base}: OK: base tests`, created_at: "2026-01-01T00:00:01Z" },
    { id: "3", text: `$PROGRESS: CHECK: ${merge}: OK: source ${source} is an ancestor of main; checks: tests`, created_at: "2026-01-01T00:00:02Z" },
  ];
  expect(latestIntegrationCheck(comments, "2026-01-01T00:00:00Z", [source, base]))
    .toEqual({ sha: merge, result: "OK" });
  // An attempt that only reports a plan has no completion record.
  expect(latestIntegrationCheck([
    { id: "4", text: "PROGRESS: TEXT: I investigated and reported a plan", created_at: "2026-01-02T00:00:00Z" },
  ], "2026-01-02T00:00:00Z", [source, base])).toBeUndefined();
  // A worktree commit still needs to be the verified merge; here it is a
  // distinct SHA and the resolver/ancestry checks decide, not this parser.
  expect(latestIntegrationCheck([
    { id: "5", text: `PROGRESS: CHECK: ${"d".repeat(40)}: FAILED: conflict`, created_at: "2026-01-02T00:00:00Z" },
  ], "2026-01-02T00:00:00Z", [source, base])).toEqual({ sha: "d".repeat(40), result: "FAILED" });
});
