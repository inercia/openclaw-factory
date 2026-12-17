import { describe, expect, it, vi } from "vitest";

import { createSnapshotTransport } from "../transport.ts";
import { row, snapshot } from "./fixtures.test-support.ts";

function fixture(options: { status?: string; assigned?: boolean; result?: Record<string, unknown> } = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const live = row("a1", {
    status: options.status ?? "blocked",
    assignee: options.assigned === false ? undefined : "programador",
  });
  const call = vi.fn(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === "factory.viewer.workspaces.list") return {
      schemaVersion: 1, workspaces: [{ id: "alpha" }], writes: { enabled: true },
    };
    if (method === "factory.viewer.snapshot.read") return {
      ...snapshot(), boards: [{ ...snapshot().boards[0], columns: [{ status: live.status, issues: [live] }] }],
    };
    if (method === "factory.viewer.issues.read") return { issue: live };
    if (method === "factory.write.ticket.phaseDispatch") return {
      state: "accepted", sessionKey: "agent:programador:primary", resolution: "resumed",
      ...options.result,
    };
    throw new Error(`unexpected ${method}`);
  });
  return { calls, transport: createSnapshotTransport({ call, ttlMs: 0 }) };
}

describe("resume phase delegation", () => {
  it.each(["blocked", "deferred"] as const)("delegates %s work without moving ticket status", async (status) => {
    const test = fixture({ status });
    await expect(test.transport.request("factory.cards.resume", { id: "a1" })).resolves.toMatchObject({
      sessionKey: "agent:programador:primary", resolution: "resumed",
    });
    expect(test.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({
      workspaceId: "alpha", ticketId: "a1", phase: "resume", initiator: "manual",
    });
    expect(test.calls.some((entry) => entry.method === "factory.write.issue.status")).toBe(false);
  });

  it("routes confirmed Start of deferred work to Resume parity", async () => {
    const test = fixture({ status: "deferred" });
    await test.transport.request("factory.cards.start", { id: "a1", startNow: true });
    expect(test.calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({
      phase: "resume",
    });
  });

  it("refuses wrong status and missing assignment before dispatch", async () => {
    const wrong = fixture({ status: "closed" });
    await expect(wrong.transport.request("factory.cards.resume", { id: "a1" })).rejects.toMatchObject({ code: "WRONG_STATUS" });
    const unassigned = fixture({ assigned: false });
    await expect(unassigned.transport.request("factory.cards.resume", { id: "a1" })).rejects.toMatchObject({ code: "UNASSIGNED" });
  });

  it("coalesces duplicate Resume clicks in one transport", async () => {
    const test = fixture();
    await Promise.all([
      test.transport.request("factory.cards.resume", { id: "a1" }),
      test.transport.request("factory.cards.resume", { id: "a1" }),
    ]);
    expect(test.calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch")).toHaveLength(1);
  });

  it("does not turn a partial host dispatch into success", async () => {
    const test = fixture({ result: { state: "partial", sessionKey: undefined, code: "MESSAGE_FAILED", reason: "prompt uncertain" } });
    await expect(test.transport.request("factory.cards.resume", { id: "a1" })).rejects.toMatchObject({ code: "MESSAGE_FAILED" });
  });

  it("does not create or send in the browser", async () => {
    const test = fixture();
    await test.transport.request("factory.cards.resume", { id: "a1" });
    expect(test.calls.some((entry) => ["sessions.create", "sessions.pluginPatch", "sessions.send", "chat.send"].includes(entry.method))).toBe(false);
  });
});
