import { describe, expect, it, vi } from "vitest";

import { createSnapshotTransport } from "../transport.ts";
import type { ViewerSnapshot } from "../types.ts";

function makeFixture(options: {
  status?: string;
  result?: Record<string, unknown>;
  integrationMode?: "direct_merge" | "pull_request";
} = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const row: Record<string, unknown> = {
    id: "a1", title: "Ticket a1", issueType: "task", status: options.status ?? "open",
    priority: 2, labels: [], assignee: "programador", dependencyCount: 0, dependentCount: 0,
    commentCount: 0, createdAt: "2026-11-20T10:00:00Z", updatedAt: "2026-11-20T10:00:00Z",
    ...(options.integrationMode === "pull_request"
      ? { delivery: { status: "valid", revision: "evidence:1" } }
      : {}),
  };
  const snap = {
    schemaVersion: 1, workspaceId: "alpha", generation: 1, capturedAt: row.updatedAt,
    refreshedAt: row.updatedAt, health: "ok",
    boards: [{ key: "board-a", epicId: "a0", name: "Board A", columns: [{ status: row.status, issues: [row] }] }],
    unfiled: [], diagnostics: [],
    delivery: {
      status: "initialized",
      revision: "v1:test",
      policy: { integrationMode: options.integrationMode ?? "direct_merge", targetBranch: "main" },
    },
  } as ViewerSnapshot;
  const call = vi.fn(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === "factory.viewer.workspaces.list") return {
      workspaces: [{ id: "alpha" }], writes: { enabled: true }, delivery: { integration: true },
    };
    if (method === "factory.viewer.snapshot.read") return snap;
    if (method === "factory.viewer.issues.read") return { issue: row };
    if (method === "factory.viewer.delivery.status") return { headSha: "a".repeat(40), targetSha: "b".repeat(40), readinessRevision: "ready:1" };
    if (method === "factory.viewer.issues.comments") return { comments: [] };
    if (method === "factory.write.ticket.phaseDispatch") return {
      state: "accepted", sessionKey: "agent:programador:primary", sourceSha: "a".repeat(40),
      ...options.result,
    };
    if (method === "sessions.github.readiness") return { status: "not_started" };
    if (method.startsWith("factory.write.")) return { ok: true, prompt: "recover", recovery: { state: "requested" } };
    throw new Error(`unexpected ${method}`);
  });
  return { calls, transport: createSnapshotTransport({ call, ttlMs: 0 }) };
}

describe("manual phase-dispatch parity", () => {
  it("normalizes Start clicks into one host request", async () => {
    const fixture = makeFixture();
    await Promise.all([
      fixture.transport.request("factory.cards.start", { id: "a1" }),
      fixture.transport.request("factory.cards.start", { id: "a1" }),
    ]);
    const dispatches = fixture.calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.params).toMatchObject({ workspaceId: "alpha", ticketId: "a1", phase: "implementation", initiator: "manual" });
  });

  it.each([
    ["factory.cards.resume", "blocked", "resume"],
    ["factory.cards.requestVerification", "ready_to_integrate", "verify"],
    ["factory.cards.integrate", "ready_to_integrate", "integration"],
    ["factory.cards.recordIntegration", "ready_to_integrate", "integration"],
  ] as const)("delegates %s to phase %s", async (method, status, phase) => {
    const fixture = makeFixture({ status });
    await fixture.transport.request(method, { id: "a1" });
    expect(fixture.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({ phase });
  });

  it("returns host failure facts and never fabricates success", async () => {
    const fixture = makeFixture({ result: { state: "partial", sessionKey: undefined, code: "MESSAGE_FAILED", reason: "send uncertain" } });
    await expect(fixture.transport.request("factory.cards.start", { id: "a1" })).rejects.toMatchObject({
      code: "MESSAGE_FAILED",
      phaseDispatch: { state: "partial", code: "MESSAGE_FAILED" },
    });
  });

  it("uses retained integration dispatch state for reconcile-only publication", async () => {
    const fixture = makeFixture({ status: "ready_to_integrate" });
    await fixture.transport.request("factory.cards.recordIntegration", { id: "a1" });
    expect(fixture.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({
      phase: "integration", reconcileOnly: true,
    });
  });

  it.each([
    ["factory.cards.integrate", "failed", "WRONG_STATUS", "Integration dispatch requires a ready integration episode"],
    ["factory.cards.recordIntegration", "partial", "MESSAGE_FAILED", "Integration prompt send is uncertain"],
  ] as const)("rejects structured %s dispatch failures", async (method, state, code, reason) => {
    const fixture = makeFixture({
      status: "ready_to_integrate",
      result: { state, sessionKey: undefined, code, reason },
    });

    await expect(fixture.transport.request(method, { id: "a1" })).rejects.toMatchObject({
      message: `${reason} (${code})`,
      code,
      phaseDispatch: { state, code, reason },
    });
    expect(fixture.calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch"))
      .toHaveLength(1);
  });

  it("dispatches pull-request publication through the retained primary before readiness", async () => {
    const fixture = makeFixture({
      status: "ready_to_integrate",
      integrationMode: "pull_request",
    });
    const result = await fixture.transport.request("factory.cards.integrate", { id: "a1" });
    expect(fixture.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params)
      .toMatchObject({ phase: "publication" });
    expect(result).toMatchObject({ state: "pending" });
  });

  it("rejects pull-request publication dispatch failure before broker work", async () => {
    const fixture = makeFixture({
      status: "ready_to_integrate",
      integrationMode: "pull_request",
      result: { state: "failed", sessionKey: undefined, code: "WRONG_STATUS", reason: "stale status" },
    });

    await expect(fixture.transport.request("factory.cards.integrate", { id: "a1" }))
      .rejects.toMatchObject({ code: "WRONG_STATUS", phaseDispatch: { state: "failed" } });
    expect(fixture.calls.some((entry) => entry.method === "sessions.github.readiness")).toBe(false);
  });

  it("keeps browser code free of create, link and send effects", async () => {
    const fixture = makeFixture();
    await fixture.transport.request("factory.cards.start", { id: "a1" });
    expect(fixture.calls.some((entry) => ["sessions.create", "sessions.pluginPatch", "sessions.send", "chat.send"].includes(entry.method))).toBe(false);
  });
});
