import { describe, expect, it } from "vitest";

import { deliveryPolicyRevision, type DeliveryPolicy, type DeliveryPolicyState } from "./delivery-policy.ts";
import type { DeliveryEvidence } from "./delivery-evidence.ts";
import type { DeliveryReadiness } from "./delivery-record-state.ts";
import {
  runPostIntegrationCleanup,
  type PostIntegrationCleanupInput,
} from "./post-integration-cleanup.ts";

const WORKSPACE = "alpha";
const TICKET = "ob-1";
const SESSION_KEY = "agent:programador:dashboard:k1";
const EVIDENCE_REVISION = "evidence-1";

function policy(cleanup: "manual" | "automatic"): DeliveryPolicy {
  return {
    schemaVersion: 1,
    integrationMode: "direct_merge",
    targetBranch: "main",
    review: { required: false, reviewer: "either", independent: false },
    cleanup: { afterIntegration: cleanup },
    integration: {
      execution: "linked_session_prompt",
      trigger: "automatic",
      handoff: "staged",
      recovery: "agent",
    },
  };
}

function policyState(value: DeliveryPolicy): DeliveryPolicyState {
  const revision = deliveryPolicyRevision(value);
  return {
    status: "initialized",
    policy: value,
    revision,
    storedRevision: revision,
    defaultsApplied: [],
    unknownKeys: [],
  };
}

function evidence(integrationState: "integrated" | "failed" = "integrated"): DeliveryEvidence {
  return {
    schemaVersion: 1,
    repository: { id: "github.com/acme/repo", root: "/repo" },
    target: { branch: "main" },
    worktree: { path: "/worktrees/ob-1", branch: "openclaw/ob-1" },
    primarySession: {
      session: { sessionKey: SESSION_KEY, agentId: "programador" },
      linkedAt: "2026-11-30T10:00:00.000Z",
      verifiedWorktree: "/worktrees/ob-1",
      verifiedWorktreeBranch: "openclaw/ob-1",
    },
    roleSessions: [],
    integration: {
      mode: "direct_merge",
      state: integrationState,
      targetBranch: "main",
      sourceSha: "a".repeat(40),
      ...(integrationState === "integrated" ? { resultingSha: "b".repeat(40) } : {}),
    },
  };
}

function readiness(worktreeClean = true): DeliveryReadiness {
  return {
    headSha: "a".repeat(40),
    worktreeClean,
    repositoryId: "github.com/acme/repo",
    repositoryRoot: "/repo",
    worktreePath: "/worktrees/ob-1",
    sourceBranch: "openclaw/ob-1",
    targetBranch: "main",
    targetSha: "a".repeat(40),
    diagnostics: [],
    blockers: [],
    legacy: false,
  };
}

function sessionRow(overrides: Record<string, unknown> = {}) {
  return {
    key: SESSION_KEY,
    sessionId: "session-1",
    lifecycleRevision: "rev-1",
    updatedAt: 10,
    hasActiveRun: false,
    status: "idle",
    pluginExtensions: [{
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 1,
        workspaceId: WORKSPACE,
        ticketId: TICKET,
        role: "primary",
        startedAt: "2026-11-30T10:00:00.000Z",
      },
    }],
    ...overrides,
  };
}

interface GatewayFixture {
  readonly calls: { method: string; params: Record<string, unknown> }[];
  readonly request: NonNullable<PostIntegrationCleanupInput["request"]>;
}

function gatewayFixture(options: {
  rows?: readonly unknown[];
  deleteResponse?: unknown;
  inventory?: readonly unknown[];
  inspection?: Record<string, unknown>;
  removeResponse?: unknown;
} = {}): GatewayFixture {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const rows = options.rows ?? [sessionRow()];
  const inventory = options.inventory ?? [{
    id: "wt-1",
    name: "ob-1",
    path: "/worktrees/ob-1",
    branch: "openclaw/ob-1",
    baseRef: "main",
    ownerKind: "session",
    ownerId: SESSION_KEY,
  }];
  const request: NonNullable<PostIntegrationCleanupInput["request"]> = async (method, params) => {
    const value = (params ?? {}) as Record<string, unknown>;
    calls.push({ method, params: value });
    if (method === "sessions.delete") {
      if (value.key === " ") throw new Error("key required");
      return options.deleteResponse ?? { deleted: true };
    }
    if (method === "sessions.list") return { sessions: rows };
    if (method === "worktrees.list") return { worktrees: inventory };
    if (method === "factory.viewer.worktrees.inspect") {
      return options.inspection ?? {
        ok: true,
        currentBranch: "openclaw/ob-1",
        dirty: false,
        ahead: 0,
      };
    }
    if (method === "worktrees.remove") return options.removeResponse ?? { removed: true };
    throw new Error(`unexpected request ${method}`);
  };
  return { calls, request };
}

function input(overrides: Partial<PostIntegrationCleanupInput> = {}): PostIntegrationCleanupInput {
  const state = policyState(policy("automatic"));
  return {
    workspaceId: WORKSPACE,
    issueId: TICKET,
    expected: {
      assignee: "programador",
      evidenceRevision: EVIDENCE_REVISION,
      policyRevision: state.status === "initialized" ? state.revision : "",
      targetBranch: "main",
    },
    evidence: evidence(),
    readiness: readiness(),
    readPolicy: async () => ({ ok: true, state }),
    readTicket: async () => ({ status: "closed", assignee: "programador", metadata: {} }),
    readEvidenceRevision: () => EVIDENCE_REVISION,
    ...overrides,
  };
}

describe("runPostIntegrationCleanup", () => {
  it("keeps the session and worktree under the manual policy", async () => {
    const manual = policyState(policy("manual"));
    const fixture = gatewayFixture();
    const result = await runPostIntegrationCleanup(input({
      readPolicy: async () => ({ ok: true, state: manual }),
      request: fixture.request,
    }));

    expect(result.state).toBe("skipped");
    expect(result.reason).toContain("manual");
    expect(fixture.calls).toEqual([]);
  });

  it("releases an eligible ticket after verified completion", async () => {
    const fixture = gatewayFixture();
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));

    expect(result.state).toBe("cleaned");
    expect(result.counts).toEqual({ deleted: 1, removed: 1, skipped: 0, failed: 0, conflicts: 0 });
    expect(fixture.calls.filter((call) => call.method === "sessions.delete").at(-1)?.params).toMatchObject({
      key: SESSION_KEY,
      expectedSessionId: "session-1",
      expectedLifecycleRevision: "rev-1",
      expectedSessionUpdatedAt: 10,
    });
    expect(fixture.calls.some((call) => call.method === "worktrees.remove")).toBe(true);
  });

  it("skips an integration that is not verified", async () => {
    const fixture = gatewayFixture();
    const result = await runPostIntegrationCleanup(input({
      evidence: evidence("failed"),
      request: fixture.request,
    }));

    expect(result.state).toBe("skipped");
    expect(result.reason).toContain("not ready");
    expect(fixture.calls).toEqual([]);
  });

  it("retains both worktrees while the bound pull request is OPEN", async () => {
    const fixture = gatewayFixture();
    const published: DeliveryEvidence = {
      ...evidence(),
      publication: {
        publishingSession: { sessionKey: SESSION_KEY, agentId: "programador" },
        requestId: "publication:1",
        pullRequestUrl: "https://github.example/acme/repo/pull/7",
        repositoryId: "github.com/acme/repo",
        workspace: { path: "/worktrees/publication-ob-1", branch: "openclaw/publication-ob-1" },
        sourceSha: "a".repeat(40),
        boundAt: "2026-12-01T00:00:00.000Z",
      },
      integration: {
        mode: "pull_request",
        state: "pending",
        targetBranch: "main",
        sourceSha: "a".repeat(40),
        pullRequest: {
          url: "https://github.example/acme/repo/pull/7",
          state: "open",
        },
      },
    };
    const result = await runPostIntegrationCleanup(input({ evidence: published, request: fixture.request }));

    expect(result.state).toBe("skipped");
    expect(result.reason).toContain("OPEN");
    expect(result.actions.filter((action) => action.target === "worktree").map((action) => action.path))
      .toEqual(["/worktrees/ob-1", "/worktrees/publication-ob-1"]);
    expect(fixture.calls).toEqual([]);
  });

  it("keeps a dirty worktree after the session is released", async () => {
    const fixture = gatewayFixture({ inspection: { ok: true, currentBranch: "openclaw/ob-1", dirty: true, ahead: 0 } });
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));

    expect(result.state).toBe("cleaned");
    expect(result.counts).toEqual({ deleted: 1, removed: 0, skipped: 1, failed: 0, conflicts: 0 });
    expect(result.actions.find((action) => action.target === "worktree")?.reason).toContain("uncommitted");
    expect(fixture.calls.some((call) => call.method === "worktrees.remove")).toBe(false);
  });

  it("keeps a worktree whose registry owner differs from the retained primary", async () => {
    const fixture = gatewayFixture({ inventory: [{
      id: "wt-foreign",
      name: "ob-1",
      path: "/worktrees/ob-1",
      branch: "openclaw/ob-1",
      ownerKind: "session",
      ownerId: "agent:programador:dashboard:other-ticket",
    }] });
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));
    expect(result.state).toBe("conflict");
    expect(result.counts).toMatchObject({ removed: 0, conflicts: 1 });
    expect(result.actions.find((action) => action.target === "worktree")?.reason).toContain("differs");
    expect(fixture.calls.some((call) => call.method === "worktrees.remove")).toBe(false);
  });

  it("keeps everything when the primary session has an active run", async () => {
    const fixture = gatewayFixture({ rows: [sessionRow({ hasActiveRun: true, status: "running" })] });
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));

    expect(result.state).toBe("skipped");
    expect(result.counts.deleted).toBe(0);
    expect(result.counts.removed).toBe(0);
    expect(fixture.calls.some((call) => call.method === "sessions.delete" && call.params.key !== " ")).toBe(false);
  });

  it("skips an ambiguous primary session link", async () => {
    const second = sessionRow({ key: "agent:programador:dashboard:k2", sessionId: "session-2" });
    const fixture = gatewayFixture({ rows: [sessionRow(), second] });
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));

    expect(result.state).toBe("skipped");
    expect(result.actions.find((action) => action.target === "session")?.reason).toContain("ambiguous");
    expect(result.counts.deleted).toBe(0);
  });

  it("reports a stale policy revision as a conflict without touching anything", async () => {
    const stale = policyState(policy("automatic"));
    const fixture = gatewayFixture();
    const result = await runPostIntegrationCleanup(input({
      expected: {
        assignee: "programador",
        evidenceRevision: EVIDENCE_REVISION,
        policyRevision: "v1:stale",
        targetBranch: "main",
      },
      readPolicy: async () => ({ ok: true, state: stale }),
      request: fixture.request,
    }));

    expect(result.state).toBe("conflict");
    expect(fixture.calls).toEqual([]);
  });

  it("reports changed ticket evidence as a conflict", async () => {
    const fixture = gatewayFixture();
    const result = await runPostIntegrationCleanup(input({
      request: fixture.request,
      readEvidenceRevision: () => "evidence-2",
    }));

    expect(result.state).toBe("conflict");
    expect(fixture.calls).toEqual([]);
  });

  it("reports a guarded delete refusal as a conflict and keeps the worktree", async () => {
    const fixture = gatewayFixture({ deleteResponse: { deleted: false } });
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));

    expect(result.state).toBe("conflict");
    expect(result.counts.deleted).toBe(0);
    expect(result.counts.removed).toBe(0);
    expect(fixture.calls.some((call) => call.method === "worktrees.remove")).toBe(false);
  });

  it("is idempotent when a repeated run finds nothing left to release", async () => {
    const fixture = gatewayFixture({ rows: [], inventory: [] });
    const result = await runPostIntegrationCleanup(input({ request: fixture.request }));

    expect(result.state).toBe("skipped");
    expect(result.counts).toEqual({ deleted: 0, removed: 0, skipped: 2, failed: 0, conflicts: 0 });
    expect(fixture.calls.some((call) => call.method === "sessions.delete" && call.params.key !== " ")).toBe(false);
  });

  it("skips cleanup when the host has no trusted request capability", async () => {
    const result = await runPostIntegrationCleanup(input());

    expect(result.state).toBe("skipped");
    expect(result.reason).toContain("Gateway request");
  });
});
