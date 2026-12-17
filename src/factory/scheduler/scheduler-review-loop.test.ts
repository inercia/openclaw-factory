import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { DeliveryEvidence } from "../delivery/delivery-evidence.ts";
import { evaluateDeliveryCompletion } from "../delivery/delivery-evidence.ts";
import { GitDeliveryIntegrationHost, normalizeRepositoryIdentity } from "../delivery/delivery-integration-host.ts";
import type { DeliveryPolicy, DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import type { TicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import {
  createFactorySchedulerService,
  type FactorySchedulerDeps,
  type PersistedSchedulerState,
  type SchedulerStateStore,
} from "./scheduler-service.ts";

const WORKSPACE = "fixture";
const TICKET = "ob-fixture";
const FIRST_SHA = "a".repeat(40);
const FIXED_SHA = "c".repeat(40);
const TARGET_SHA = "f".repeat(40);

interface ReviewDecision {
  readonly sha: string;
  readonly result: "OK" | "FAILED";
  readonly text: string;
  readonly commentId: string;
  readonly createdAt: string;
  readonly override?: boolean;
}

function review(
  commentId: string,
  result: "OK" | "FAILED" = "OK",
  overrides: Partial<ReviewDecision> = {},
): ReviewDecision {
  return {
    sha: FIRST_SHA,
    result,
    text: result === "OK" ? "approved" : "fix the reported issue",
    commentId,
    createdAt: "2026-12-09T12:00:00.000Z",
    ...overrides,
  };
}

function policy(overrides: {
  readonly reviewer?: "agent" | "human" | "both";
  readonly handoff?: "staged" | "inline";
  readonly required?: boolean;
  readonly maxRounds?: number;
} = {}): DeliveryPolicy {
  return {
    schemaVersion: 2,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: {
      required: overrides.required ?? true,
      reviewer: overrides.reviewer ?? "agent",
      independent: true,
      maxRounds: overrides.maxRounds ?? 5,
      agent: "main",
    },
    cleanup: { afterIntegration: "manual" },
    integration: {
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: overrides.handoff ?? "staged",
      recovery: "agent",
      agent: "main",
    },
    pullRequest: { merge: "manual", method: "merge" },
  };
}

function policyState(value: DeliveryPolicy): DeliveryPolicyState {
  return {
    status: "initialized",
    policy: value,
    revision: `policy:${value.review.reviewer}:${value.integration.handoff ?? "staged"}`,
    defaultsApplied: [],
    unknownKeys: [],
    migrationAvailable: false,
  };
}

function linked(role: "primary" | "reviewer" | "integrator"): [string, LinkedSession] {
  return [linkKey(WORKSPACE, TICKET, role), {
    key: role === "primary" ? "agent:main:factory:primary" : `agent:main:factory:${role}`,
    ...(role !== "primary" ? { parentSessionKey: "agent:main:factory:primary" } : {}),
    link: {
      schemaVersion: 1,
      workspaceId: WORKSPACE,
      ticketId: TICKET,
      launchSource: "scheduler",
      role,
      startedAt: "2026-12-09T12:00:00.000Z",
    },
    hasActiveRun: false,
  }];
}

class MemoryStore implements SchedulerStateStore {
  value: PersistedSchedulerState | undefined;
  writes = 0;

  async read(): Promise<PersistedSchedulerState | undefined> {
    return this.value;
  }

  async write(value: PersistedSchedulerState): Promise<void> {
    this.value = structuredClone(value);
    this.writes += 1;
  }
}

class ReviewLoopFixture {
  status = "in_review";
  headSha = FIRST_SHA;
  targetSha = TARGET_SHA;
  agentReview?: ReviewDecision;
  humanReview?: ReviewDecision;
  effectiveReview?: ReviewDecision;
  blockers: string[] = [];
  reviewRound = 1;
  currentPolicy: DeliveryPolicy;
  readonly transitions: Array<{ status: string; source?: string; sha: string }> = [];
  readonly dispatches: Array<{ phase: string; role: string; sessionKey: string }> = [];
  readonly store = new MemoryStore();
  readonly links: SessionLinkIndex = new Map([linked("primary")]);
  readonly apply = vi.fn(async (input: Parameters<NonNullable<FactorySchedulerDeps["applyDeliveryReconciliation"]>>[0]) => {
    expect(input.expectedStatus).toBe("in_review");
    expect(input.expectedHeadSha).toBe(this.headSha);
    this.transitions.push({ status: input.status, sha: input.expectedHeadSha });
    this.status = input.status;
  });

  readonly service: ReturnType<typeof createFactorySchedulerService>;

  constructor(
    policyValue = policy(),
    mode: "off" | "observe" | "apply" = "apply",
  ) {
    this.currentPolicy = policyValue;
    const phaseDispatcher = {
      dispatch: vi.fn(async (input: { phase: string; ticketId: string }) => {
        const role = input.phase === "review" ? "reviewer" : input.phase === "integration" ? "integrator" : "primary";
        const sessionKey = `agent:main:factory:${role}`;
        const [key, value] = linked(role);
        this.links.set(key, value);
        this.dispatches.push({ phase: input.phase, role, sessionKey });
        return {
          state: "accepted" as const,
          workspaceId: WORKSPACE,
          ticketId: input.ticketId,
          phase: input.phase as "review" | "integration",
          episode: `${this.status}@${this.headSha}`,
          role,
          sessionKey,
        };
      }),
    } as unknown as TicketPhaseDispatcher;

    this.service = createFactorySchedulerService({
      config: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      deliveryReconciler: { mode, maxTransitionsPerPass: 3 },
      reconcilerConfirmations: {
        readActivation: async () => ({ activatedAt: "2026-12-09T11:00:00.000Z" }),
        ensureActivation: async () => ({ activatedAt: "2026-12-09T11:00:00.000Z" }),
        isConfirmed: async () => false,
        confirm: async () => 0,
      },
      workspaceIds: [WORKSPACE],
      agentIds: ["main"],
      store: this.store,
      now: () => 1_900_000,
      randomSeed: () => "review-loop",
      readCards: async () => [this.card()],
      readLinks: async () => new Map(this.links),
      readDeliveryPolicy: async () => policyState(this.currentPolicy),
      readAutoIntegrate: async () => true,
      readDeliveryStatus: async () => this.readStatus(),
      workspaceRoot: () => process.cwd(),
      repository: {
        body: async () => ({ show: { ok: true, value: [this.card()], durationMs: 1 } }),
        write: async () => ({ ok: true, value: {}, durationMs: 1 }),
      },
      reviewCapability: async () => true,
      applyDeliveryReconciliation: this.apply,
      phaseDispatcher,
      runtime: {
        gateway: { isAvailable: async () => true, request: async () => ({ ok: true }) },
        agent: { session: {
          listSessionEntries: () => [],
          getSessionEntryAsync: async () => undefined,
          prepareSessionEntryPatch: async () => ({}),
        } },
        subagent: {
          run: async () => ({ runId: "unexpected-direct-run" }),
          waitForRun: async () => ({ status: "completed" }),
        },
        worktrees: {
          resolveCheckoutRoot: async () => process.cwd(),
          create: async () => ({ id: TICKET, path: process.cwd(), branch: "fixture" }),
        },
      } as any,
    });
  }

  async start(): Promise<void> {
    await this.service.startService({
      scheduler: {
        signal: new AbortController().signal,
        schedule: () => ({ cancel: () => undefined, stop: async () => undefined }),
      },
    });
    await this.service.start({ workspaceId: WORKSPACE, boardFilter: "" });
  }

  async stop(): Promise<void> {
    await this.service.stopService();
  }

  async tick() {
    return this.service.tick();
  }

  private card(): PassCard {
    return {
      id: TICKET,
      title: "Automatic local review loop",
      status: this.status,
      agentId: "main",
      repository: process.cwd(),
      worktreeMode: "managed",
      createdAt: 1,
      delivery: {
        status: "valid",
        revision: "evidence:fixture",
        repositoryId: "repo:fixture",
        targetBranch: "main",
        targetSha: this.targetSha,
        implementationSha: this.headSha,
        worktreePath: "/tmp/review-loop-worktree",
        checks: [{ name: "fixture", status: "passed" }],
        primarySession: { sessionKey: "agent:main:factory:primary", agentId: "main" },
        roleSessions: [],
      },
    };
  }

  private readStatus() {
    const effective = this.effectiveReview ??
      (this.humanReview?.result === "FAILED" ? this.humanReview : undefined) ??
      (this.humanReview?.override === true && this.humanReview.result === "OK" ? this.humanReview : undefined) ??
      (this.currentPolicy.review.reviewer === "agent" ? this.agentReview : undefined);
    const readinessRevision = [
      this.status,
      this.headSha,
      this.targetSha,
      this.agentReview?.commentId ?? "agent-pending",
      this.humanReview?.commentId ?? "human-pending",
      this.blockers.join(",") || "ready",
    ].join("@");
    return {
      headSha: this.headSha,
      targetSha: this.targetSha,
      check: { sha: this.headSha, result: "OK" as const, text: "fixture checks passed" },
      ...(effective ? { review: effective } : {}),
      ...(this.agentReview ? { agentReview: this.agentReview } : {}),
      ...(this.humanReview ? { humanReview: this.humanReview } : {}),
      ...(effective ? { effectiveReview: effective } : {}),
      reviewRound: this.reviewRound,
      reviewMaxRounds: this.currentPolicy.review.maxRounds,
      blockers: this.blockers,
      readinessRevision,
    };
  }
}

const scratchPaths: string[] = [];

afterEach(() => {
  for (const path of scratchPaths.splice(0)) rmSync(path, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function disposableRepository(): { root: string; worktree: string; firstSha: string; baseSha: string } {
  const base = mkdtempSync(join(tmpdir(), "factory-review-loop-"));
  scratchPaths.push(base);
  const root = join(base, "main");
  const remote = join(base, "remote.git");
  const worktree = join(base, "feature");
  execFileSync("git", ["init", "--bare", remote]);
  execFileSync("git", ["init", "-b", "main", root]);
  git(root, "config", "user.name", "Factory Fixture");
  git(root, "config", "user.email", "factory-fixture@example.invalid");
  git(root, "remote", "add", "origin", remote);
  writeFileSync(join(root, "README.md"), "base\n");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "base");
  const baseSha = git(root, "rev-parse", "HEAD");
  git(root, "worktree", "add", "-b", "feature", worktree);
  writeFileSync(join(worktree, "feature.txt"), "first\n");
  git(worktree, "add", "feature.txt");
  git(worktree, "commit", "-m", "first");
  return { root, worktree, firstSha: git(worktree, "rev-parse", "HEAD"), baseSha };
}

describe("automatic local review loop fixture", () => {
  it("drives FAILED to a new SHA, OK, handoff, one integration dispatch and local merge", async () => {
    const repo = disposableRepository();
    const fixture = new ReviewLoopFixture(policy({ reviewer: "agent" }));
    fixture.headSha = repo.firstSha;
    fixture.blockers = ["review_missing"];
    await fixture.start();

    await fixture.tick();
    await fixture.tick();
    expect(fixture.dispatches.filter((entry) => entry.phase === "review")).toHaveLength(1);
    fixture.agentReview = review("agent-failed", "FAILED", { sha: repo.firstSha });
    fixture.effectiveReview = fixture.agentReview;
    fixture.blockers = ["review_failed"];
    await fixture.tick();
    expect(fixture.transitions).toEqual([{ status: "in_progress", sha: repo.firstSha }]);

    writeFileSync(join(repo.worktree, "feature.txt"), "fixed\n");
    git(repo.worktree, "add", "feature.txt");
    git(repo.worktree, "commit", "-m", "fix");
    const fixedSha = git(repo.worktree, "rev-parse", "HEAD");
    fixture.status = "in_review";
    fixture.headSha = fixedSha;
    fixture.reviewRound = 2;
    fixture.agentReview = review("agent-ok", "OK", { sha: fixedSha });
    fixture.effectiveReview = fixture.agentReview;
    fixture.blockers = [];
    await fixture.tick();
    expect(fixture.transitions.at(-1)).toEqual({ status: "ready_to_integrate", sha: fixedSha });

    await fixture.tick();
    await fixture.tick();
    expect(fixture.dispatches.filter((entry) => entry.phase === "integration")).toEqual([
      { phase: "integration", role: "integrator", sessionKey: "agent:main:factory:integrator" },
    ]);

    const evidence: DeliveryEvidence = {
      schemaVersion: 1,
      repository: { id: normalizeRepositoryIdentity(repo.root), root: repo.root },
      target: { branch: "main", expectedBaseSha: repo.baseSha },
      worktree: {
        path: repo.worktree,
        branch: "feature",
        verifiedAt: "2026-12-09T12:02:00.000Z",
      },
      primarySession: {
        session: { sessionKey: "agent:main:factory:primary", agentId: "main" },
        linkedAt: "2026-12-09T12:00:00.000Z",
        verifiedWorktree: repo.worktree,
        verifiedWorktreeBranch: "feature",
      },
      roleSessions: [],
      implementation: {
        run: { runId: "implementation-run", sessionKey: "agent:main:factory:primary" },
        headSha: fixedSha,
        checks: [{ name: "fixture", command: "fixture checks", status: "passed" }],
        limitations: [],
      },
      review: {
        status: "approved",
        reviewerKind: "agent",
        independent: true,
        reviewedSha: fixedSha,
        reviewerSession: { sessionKey: "agent:main:factory:reviewer", agentId: "main" },
        reviewerIdentity: "fixture-reviewer",
        reviewRunId: "review-run",
        reviewedAt: "2026-12-09T12:01:00.000Z",
      },
    };
    const host = new GitDeliveryIntegrationHost();
    const preflight = await host.inspect({ evidence, policy: fixture.currentPolicy });
    const integration = await host.directMerge({ evidence, policy: fixture.currentPolicy, preflight });
    expect(integration).toMatchObject({ state: "integrated", resultingSha: fixedSha });
    if (integration.state !== "integrated") throw new Error(integration.failure);
    expect(git(repo.root, "rev-parse", "HEAD")).toBe(fixedSha);
    expect(git(repo.root, "merge-base", "--is-ancestor", fixedSha, "main")).toBe("");
    expect(git(repo.worktree, "status", "--porcelain")).toBe("");
    expect(evaluateDeliveryCompletion({
      policyState: policyState(fixture.currentPolicy),
      kind: "code",
      evidence: {
        ...evidence,
        integration: {
          mode: "direct_merge",
          state: "integrated",
          targetBranch: "main",
          sourceSha: fixedSha,
          resultingSha: integration.resultingSha,
          integratedAt: "2026-12-09T12:03:00.000Z",
        },
      },
    })).toEqual({ ready: true, blockers: [] });
    fixture.status = "closed";
    await fixture.tick();
    expect(fixture.dispatches.filter((entry) => entry.phase === "integration")).toHaveLength(1);
    await fixture.stop();
  });

  it.each(["human", "both"] as const)(
    "waits for %s review, applies human rejection, and requires a new-SHA human round",
    async (reviewer) => {
      const fixture = new ReviewLoopFixture(policy({ reviewer }));
      if (reviewer === "both") fixture.agentReview = review("agent-ok");
      await fixture.start();

      await fixture.tick();
      expect(fixture.transitions).toEqual([]);
      fixture.humanReview = review("human-failed", "FAILED", { text: "The contract is incomplete" });
      fixture.effectiveReview = fixture.humanReview;
      fixture.blockers = ["review_human_rejected"];
      await fixture.tick();
      expect(fixture.transitions.at(-1)).toMatchObject({ status: "in_progress", sha: FIRST_SHA });

      fixture.status = "in_review";
      fixture.headSha = FIXED_SHA;
      fixture.reviewRound = 2;
      fixture.blockers = ["human_review_source_stale"];
      fixture.effectiveReview = undefined;
      await fixture.tick();
      expect(fixture.transitions).toHaveLength(1);

      if (reviewer === "both") fixture.agentReview = review("agent-new-ok", "OK", { sha: FIXED_SHA });
      fixture.humanReview = review("human-new-ok", "OK", { sha: FIXED_SHA });
      fixture.effectiveReview = fixture.humanReview;
      fixture.blockers = [];
      await fixture.tick();
      expect(fixture.transitions.at(-1)).toEqual({ status: "ready_to_integrate", sha: FIXED_SHA });
      await fixture.stop();
    },
  );

  it.each([undefined, "FAILED"] as const)(
    "lets a human override replace agent %s without duplicate handoff or integration",
    async (agentResult) => {
      const fixture = new ReviewLoopFixture(policy({ reviewer: "both" }));
      if (agentResult) fixture.agentReview = review("agent-failed", agentResult);
      fixture.humanReview = review("human-override", "OK", {
        text: "Operator accepts the documented exception",
        override: true,
      });
      fixture.effectiveReview = fixture.humanReview;
      await fixture.start();

      await fixture.tick();
      await fixture.tick();
      await fixture.tick();
      expect(fixture.store.value?.reconcilerReceipts).toEqual([
        expect.objectContaining({ decisionSource: "human_override", override: true, state: "applied" }),
      ]);
      expect(fixture.transitions).toEqual([{ status: "ready_to_integrate", sha: FIRST_SHA }]);
      expect(fixture.dispatches.filter((entry) => entry.phase === "integration")).toHaveLength(1);
      await fixture.stop();
    },
  );

  it("gives human rejection precedence over agent approval and retains the reason", async () => {
    const fixture = new ReviewLoopFixture(policy({ reviewer: "agent" }));
    fixture.agentReview = review("agent-ok");
    fixture.humanReview = review("human-rejected", "FAILED", { text: "Do not ship this API shape" });
    fixture.effectiveReview = fixture.humanReview;
    fixture.blockers = ["review_human_rejected"];
    await fixture.start();

    await fixture.tick();
    expect(fixture.store.value?.reconcilerReceipts).toEqual([
      expect.objectContaining({
        decisionSource: "human",
        decisionCommentId: "human-rejected",
        reason: expect.stringContaining("requested changes"),
        state: "applied",
      }),
    ]);
    expect(fixture.transitions).toEqual([{ status: "in_progress", sha: FIRST_SHA }]);
    await fixture.tick();
    expect(fixture.dispatches.filter((entry) => entry.phase === "integration")).toHaveLength(0);
    await fixture.stop();
  });

  it.each([
    ["round exhaustion", 5, ["review_failed"], "in_progress"],
    ["target advancement", 1, ["target_advanced"], "in_review"],
    ["stale SHA", 1, ["check_source_stale"], "in_review"],
  ] as const)("keeps %s safe on repeated unchanged ticks", async (_name, round, blockers, expectedStatus) => {
    const fixture = new ReviewLoopFixture(policy({ reviewer: "agent", maxRounds: 5 }));
    fixture.reviewRound = round;
    fixture.agentReview = round === 5 ? review("agent-failed", "FAILED") : review("agent-ok");
    fixture.effectiveReview = fixture.agentReview;
    fixture.blockers = [...blockers];
    await fixture.start();

    await fixture.tick();
    await fixture.tick();
    await fixture.tick();
    expect(fixture.status).toBe(expectedStatus === "in_progress" ? "blocked" : expectedStatus);
    expect(fixture.dispatches.filter((entry) => entry.phase === "integration")).toHaveLength(0);
    expect(fixture.transitions.length).toBeLessThanOrEqual(1);
    await fixture.stop();
  });

  it("uses a dedicated integrator for inline handoff and emits no primary integration prompt", async () => {
    const fixture = new ReviewLoopFixture(policy({ reviewer: "agent", handoff: "inline" }));
    fixture.agentReview = review("agent-inline");
    fixture.effectiveReview = fixture.agentReview;
    await fixture.start();

    await fixture.tick();
    await fixture.tick();
    expect(fixture.transitions).toEqual([]);
    expect(fixture.dispatches).toEqual([
      { phase: "integration", role: "integrator", sessionKey: "agent:main:factory:integrator" },
    ]);
    await fixture.stop();
  });

  it("observes without effects and applies exactly one guarded transition", async () => {
    const observed = new ReviewLoopFixture(policy(), "observe");
    observed.agentReview = review("observe-failed", "FAILED");
    observed.effectiveReview = observed.agentReview;
    observed.blockers = ["review_failed"];
    await observed.start();
    await observed.tick();
    await observed.tick();
    expect(observed.transitions).toEqual([]);
    expect(observed.dispatches.filter((entry) => entry.phase === "integration")).toHaveLength(0);
    expect(observed.store.value?.reconcilerReceipts).toEqual([
      expect.objectContaining({ state: "observed" }),
    ]);
    await observed.stop();

    const applied = new ReviewLoopFixture(policy());
    applied.agentReview = review("apply-failed", "FAILED");
    applied.effectiveReview = applied.agentReview;
    applied.blockers = ["review_failed"];
    await applied.start();
    await applied.tick();
    await applied.tick();
    expect(applied.transitions).toEqual([{ status: "in_progress", sha: FIRST_SHA }]);
    await applied.stop();
  });
});
