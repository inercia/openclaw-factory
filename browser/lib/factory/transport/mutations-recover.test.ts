import { describe, expect, it, vi } from "vitest";

import { createSnapshotTransport } from "../transport.ts";
import type { ViewerSnapshot } from "../types.ts";

const NOW = Date.parse("2026-11-24T10:00:00.000Z");
const REVISION = "r1|aaaa|bbbb|clean|-|-|-|-|110|check_missing";

function fixture(options: {
  readonly active?: boolean;
  readonly statusError?: () => Error | undefined;
  readonly recoverError?: () => Error | undefined;
  readonly prompt?: string;
  readonly writesEnabled?: boolean;
} = {}) {
  let now = NOW;
  let commentSeq = 0;
  const comments: { id: string; text: string; author: string; createdAt: string }[] = [];
  const calls: { method: string; params: unknown }[] = [];
  const row = {
    id: "a1",
    title: "Ticket a1",
    issueType: "task",
    status: "in_progress",
    priority: 2,
    labels: [],
    assignee: "programador",
    repository: "/repo",
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-11-20T10:00:00Z",
    updatedAt: "2026-11-24T09:00:00Z",
  };
  const snap: ViewerSnapshot = {
    schemaVersion: 1,
    workspaceId: "alpha",
    generation: 1,
    capturedAt: row.updatedAt,
    refreshedAt: row.updatedAt,
    health: "ok",
    boards: [{ key: "board-a", epicId: "a0", name: "Board A", columns: [{ status: "in_progress", issues: [row] }] }],
    unfiled: [],
    diagnostics: [],
    delivery: {
      status: "initialized",
      revision: "policy-rev-1",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "either", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit" },
      },
    } as unknown as NonNullable<ViewerSnapshot["delivery"]>,
  };
  const call = vi.fn(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === "factory.viewer.workspaces.list") {
      return { workspaces: [{ id: "alpha" }], writes: { enabled: options.writesEnabled !== false } };
    }
    if (method === "factory.viewer.snapshot.read") return snap;
    if (method === "factory.viewer.issues.read") return { issue: row };
    if (method === "factory.viewer.issues.comments") return { comments: [...comments] };
    if (method === "factory.viewer.delivery.status") {
      const failure = options.statusError?.();
      if (failure) throw failure;
      return {
        schemaVersion: 1,
        workspaceId: "alpha",
        issueId: "a1",
        ready: false,
        headSha: "a".repeat(40),
        blockers: ["check_missing"],
        blockerDetails: [],
        readinessRevision: REVISION,
        diagnostics: [],
        legacy: false,
      };
    }
    if (method === "factory.write.delivery.recover") {
      const failure = options.recoverError?.();
      if (failure) throw failure;
      return {
        schemaVersion: 1,
        workspaceId: "alpha",
        issueId: "a1",
        action: (params as { action?: unknown }).action,
        outcome: "accepted",
        readinessRevision: REVISION,
        prompt: options.prompt ?? "Verify the current commit and post one CHECK.",
      };
    }
    if (method === "factory.write.issue.comment") {
      commentSeq += 1;
      comments.push({
        id: `comment-${commentSeq}`,
        text: String((params as { text?: unknown }).text ?? ""),
        author: "openclaw-factory-plugin",
        createdAt: new Date(now).toISOString(),
      });
      return { added: true };
    }
    if (method === "factory.write.issue.update") return { ok: true };
    if (method === "factory.write.ticket.phaseDispatch") return options.active
      ? { state: "failed", code: "SESSION_ACTIVE", reason: "The agent is still responding" }
      : { state: "accepted", sessionKey: "agent:programador:live" };
    if (method === "sessions.list") {
      return {
        sessions: [{
          key: "agent:programador:live",
          sessionId: "session-live",
          archived: false,
          label: "a1 · Ticket a1",
          status: options.active ? "running" : "idle",
          hasActiveRun: options.active === true,
          pluginExtensions: [{
            pluginId: "factory",
            namespace: "ticket",
            value: {
              schemaVersion: 1,
              workspaceId: "alpha",
              ticketId: "a1",
              launchSource: "manual",
              startedAt: row.createdAt,
            },
          }],
        }],
      };
    }
    if (method === "sessions.send") return { ok: true };
    throw new Error(`unexpected ${method}`);
  });
  return {
    calls,
    comments,
    transport: createSnapshotTransport({ call, ttlMs: 0, now: () => now }),
    advance: (ms: number) => { now += ms; },
  };
}

const sends = (calls: readonly { method: string }[]) =>
  calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch");

describe("factory.cards.deliveryRecover", () => {
  it("sends one blocker-specific host phase with the observed guards", async () => {
    const { transport, calls, comments } = fixture({ prompt: "Verified prompt for aaaaaaaa" });
    const result = await transport.request("factory.cards.deliveryRecover", {
      id: "a1",
      action: "request_verification",
      blockerCode: "check_missing",
    });

    expect(result).toMatchObject({
      action: "request_verification",
      outcome: "accepted",
      effect: "prompt",
      sessionKey: "agent:programador:live",
      sha: "a".repeat(40),
      feedback: { tone: "info" },
    });
    const recoverCall = calls.find((entry) => entry.method === "factory.write.delivery.recover");
    expect(recoverCall?.params).toMatchObject({
      workspaceId: "alpha",
      issueId: "a1",
      action: "request_verification",
      blockerCode: "check_missing",
      expectedStatus: "in_progress",
      expectedAssignee: "programador",
      expectedReadinessRevision: REVISION,
      expectedPolicyRevision: "policy-rev-1",
    });
    const sent = sends(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params).toMatchObject({ phase: "recovery", recovery: { action: "request_verification" } });
    expect(comments).toHaveLength(0);
    expect(comments.some((comment) => comment.text.includes("PROGRESS: CHECK:"))).toBe(false);
  });

  it("refuses an active session without sending or creating another", async () => {
    const { transport, calls } = fixture({ active: true });
    const result = await transport.request("factory.cards.deliveryRecover", {
      id: "a1",
      action: "request_verification",
      blockerCode: "check_missing",
    });

    expect(result).toMatchObject({
      outcome: "rejected",
      code: "SESSION_ACTIVE",
      effect: "prompt",
    });
    expect(sends(calls)).toHaveLength(1);
    expect(calls.some((entry) => entry.method === "sessions.send" || entry.method === "chat.send")).toBe(false);
  });

  it("rejects a stale readiness revision before dispatching", async () => {
    const { transport, calls } = fixture({
      recoverError: () => Object.assign(new Error("The delivery readiness changed; re-read the ticket before recovering"), {
        code: "CONFLICT",
      }),
    });
    const result = await transport.request("factory.cards.deliveryRecover", {
      id: "a1",
      action: "request_verification",
      blockerCode: "check_missing",
    });

    expect(result).toMatchObject({ outcome: "rejected", code: "CONFLICT" });
    expect((result as { feedback: { message: string } }).feedback.message).toContain("readiness changed");
    expect(sends(calls)).toHaveLength(0);
  });

  it("re-reads readiness for retry_readiness and sends no prompt", async () => {
    const { transport, calls } = fixture();
    const result = await transport.request("factory.cards.deliveryRecover", {
      id: "a1",
      action: "retry_readiness",
      blockerCode: "check_missing",
    });

    expect(result).toMatchObject({ action: "retry_readiness", outcome: "accepted", effect: "read" });
    expect(sends(calls)).toHaveLength(0);
    const reads = calls.filter((entry) => entry.method === "factory.viewer.delivery.status");
    expect(reads.length).toBeGreaterThanOrEqual(2);
    expect(reads.every((entry) => (entry.params as { refresh?: unknown }).refresh === true)).toBe(true);
  });

  it("refuses an unknown action before calling the gateway", async () => {
    const { transport, calls } = fixture();
    await expect(transport.request("factory.cards.deliveryRecover", {
      id: "a1",
      action: "delete_ticket",
    })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(calls.some((entry) => entry.method === "factory.write.delivery.recover")).toBe(false);
  });

  it("refuses when writes are disabled", async () => {
    const { transport } = fixture({ writesEnabled: false });
    await expect(transport.request("factory.cards.deliveryRecover", {
      id: "a1",
      action: "request_verification",
    })).rejects.toMatchObject({ code: "WRITES_DISABLED" });
  });
});
