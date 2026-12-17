import { describe, expect, it, vi } from "vitest";

import { createSnapshotTransport } from "../transport.ts";
import { row, snapshot } from "./fixtures.test-support.ts";

function fixture(assigned: string | null = "programador") {
  const calls: { method: string; params: unknown }[] = [];
  const live = row("a1", { assignee: assigned ?? undefined, repository: "/srv/project" });
  const call = vi.fn(async (method: string, params?: unknown) => {
    calls.push({ method, params });
    if (method === "factory.viewer.workspaces.list") return {
      schemaVersion: 1, workspaces: [{ id: "alpha", name: "Alpha" }],
      writes: { enabled: true }, agents: { defaultId: "reviewer" },
    };
    if (method === "factory.viewer.snapshot.read") return {
      ...snapshot(), boards: [{ ...snapshot().boards[0], columns: [{ status: "open", issues: [live] }] }],
    };
    if (method === "factory.viewer.issues.read") return { issue: live };
    if (method === "factory.write.ticket.phaseDispatch") return assigned
      ? { state: "accepted", sessionKey: `agent:${assigned}:primary`, resolution: "created" }
      : { state: "failed", code: "UNASSIGNED", reason: `Assign the ticket first: ${live.id}` };
    throw new Error(`unexpected ${method}`);
  });
  return { calls, transport: createSnapshotTransport({ call, ttlMs: 0 }) };
}

describe("discussion phase delegation", () => {
  it("sends only phase intent and preserves the live assignee", async () => {
    const test = fixture();
    await Promise.all([
      test.transport.request("factory.cards.discuss", { id: "a1", agentId: "other" }),
      test.transport.request("factory.cards.discuss", { id: "a1", agentId: "other" }),
    ]);
    const dispatches = test.calls.filter((entry) => entry.method === "factory.write.ticket.phaseDispatch");
    expect(dispatches).toHaveLength(1);
    expect(dispatches[0]?.params).toMatchObject({
      workspaceId: "alpha", ticketId: "a1", phase: "discussion", initiator: "manual",
      discussion: { agentId: "programador" },
    });
  });

  it("surfaces host refusal for an unassigned ticket", async () => {
    const test = fixture(null);
    await expect(test.transport.request("factory.cards.discuss", { id: "a1" })).rejects.toMatchObject({
      code: "UNASSIGNED",
    });
  });

  it("does not create, link or send in the browser", async () => {
    const test = fixture();
    await test.transport.request("factory.cards.discuss", { id: "a1" });
    expect(test.calls.some((entry) => ["sessions.create", "sessions.pluginPatch", "chat.send", "sessions.send"].includes(entry.method))).toBe(false);
  });
});
