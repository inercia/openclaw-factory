import { describe, it, expect } from "vitest";
import { backfillLegacyLinks } from "./legacy-session-backfill.ts";
const candidate = { workspaceId: "store", ticketId: "task", agentId: "worker", sessionKey: "agent:worker:task" };
const row = { key: candidate.sessionKey, agentId: "worker", archived: false, pluginExtensions: [] };
describe("legacy session backfill", () => {
  it("reports hidden, archived, wrong-agent and compact rows without mutations", async () => {
    const request = async () => { throw new Error("must not mutate"); };
    for (const rows of [[], [{ ...row, archived: true }], [{ ...row, agentId: "other" }], [{ key: row.key, agentId: "worker" }]]) {
      expect((await backfillLegacyLinks({ request }, [candidate], rows, true))[0].outcome).toBe("conflict");
    }
  });
  it("is report-first and idempotent and never overwrites another ticket", async () => {
    const calls: unknown[] = [];
    const client = { request: async (_method: string, params?: unknown) => { calls.push(params); } };
    await backfillLegacyLinks(client, [candidate], [row]);
    expect(calls).toEqual([]);
    await backfillLegacyLinks(client, [candidate], [row], true);
    expect(calls).toHaveLength(1);
    const value = (calls[0] as { value: unknown }).value;
    const linked = { ...row, pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value }] };
    expect((await backfillLegacyLinks(client, [candidate], [linked], true))[0].outcome).toBe("unchanged");
    expect((await backfillLegacyLinks(client, [{ ...candidate, ticketId: "other" }], [linked], true))[0].outcome).toBe("conflict");
    expect(calls).toHaveLength(1);
  });
  it("refuses to backfill a session whose managed checkout is owned by another key", async () => {
    const managed = {
      ...row,
      spawnedCwd: "/worktrees/task",
      worktree: { repoRoot: "/repo", branch: "openclaw/task" },
    };
    const calls: unknown[] = [];
    const client = { request: async (method: string, params?: unknown) => {
      calls.push({ method, params });
      if (method === "worktrees.list") return { worktrees: [{
        id: "wt-foreign", path: managed.spawnedCwd, branch: "openclaw/task",
        ownerKind: "session", ownerId: "agent:worker:other-ticket",
      }] };
      return {};
    } };
    const result = await backfillLegacyLinks(client, [candidate], [managed], true);
    expect(result[0]).toMatchObject({ outcome: "conflict", reason: "managed checkout belongs to another session" });
    expect(calls.map((entry) => (entry as { method: string }).method)).toEqual(["worktrees.list"]);
  });
});
