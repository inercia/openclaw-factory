import { describe, expect, it, vi } from "vitest";
import { chooseWinningLink, resolveTicketSession } from "./session-launch.ts";

const row = (key: string, startedAt: string, extra: Record<string, unknown> = {}) => ({
  key, sessionId: `id-${key}`, archived: false, hasActiveRun: false, ...extra,
  pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
    schemaVersion: 1, workspaceId: "ws", ticketId: "t-1", role: "primary", startedAt,
  } }],
});

function fixture(sessions: unknown[], extra: Record<string, unknown> = {}) {
  const calls: Array<{ method: string; params: any }> = [];
  const request = vi.fn(async (method: string, params: any = {}) => {
    calls.push({ method, params });
    if (method === "sessions.list") return { sessions };
    if (method === "sessions.patch") {
      const match = sessions.find((session) =>
        typeof session === "object" && session !== null &&
        (session as { key?: unknown }).key === params.key,
      ) as { archived?: boolean } | undefined;
      if (match) match.archived = params.archived;
    }
    if (method === "sessions.create") return { sessionKey: "created" };
    return {};
  });
  const input = {
    client: { request }, agentId: "agent", workspaceId: "ws", ticketId: "t-1", title: "T",
    resumeMessage: "resume", createMessage: "start",
    link: { launchSource: "manual" as const, startedAt: "" }, ...extra,
  };
  return { input, calls };
}

describe("duplicate link convergence", () => {
  it("keeps the delivery-evidence session over a newer one", async () => {
    const { input, calls } = fixture(
      [row("a", "2026-01-01T00:00:00Z"), row("b", "2026-01-02T00:00:00Z")],
      { expectedSessionKey: "a" },
    );
    const result = await resolveTicketSession(input);
    expect(result.sessionKey).toBe("a");
    expect(calls.find((c) => c.method === "sessions.pluginPatch")?.params).toMatchObject({ key: "b", unset: true });
    expect(calls.filter((c) => c.method === "sessions.send").map((c) => c.params.key)).toEqual(["a"]);
  });

  it("picks the latest startedAt, then updatedAt, then key", () => {
    const rows = (e: Array<[string, string, number?]>) =>
      e.map(([k, s, u]) => ({ key: k, link: { startedAt: s }, ...(u ? { updatedAt: u } : {}) })) as any[];
    expect(chooseWinningLink(rows([["a", "2026-01-01"], ["b", "2026-01-02"]])).key).toBe("b");
    expect(chooseWinningLink(rows([["a", "2026-01-01", 1], ["b", "2026-01-01", 2]])).key).toBe("b");
    expect(chooseWinningLink(rows([["b", "2026-01-01"], ["a", "2026-01-01"]])).key).toBe("a");
  });

  it("never prompts the loser and does not touch other tickets", async () => {
    const other = { ...row("x", "2026-01-03T00:00:00Z"), pluginExtensions: [{ pluginId: "factory", namespace: "ticket",
      value: { schemaVersion: 1, workspaceId: "ws", ticketId: "t-2", startedAt: "" } }] };
    const { input, calls } = fixture([row("a", "2026-01-01T00:00:00Z"), row("b", "2026-01-02T00:00:00Z"), other]);
    await resolveTicketSession(input);
    const touched = calls.filter((c) => c.method !== "sessions.list").map((c) => c.params.key);
    expect(touched).not.toContain("x");
    expect(calls.filter((c) => c.method === "sessions.send").map((c) => c.params.key)).toEqual(["b"]);
  });

  it("refuses duplicates when the listing is incomplete", async () => {
    const { input } = fixture([row("a", "1"), row("b", "2")], {});
    (input.client.request as any).mockImplementation(async (m: string) => {
      if (m === "sessions.list") return { sessions: [row("a", "1"), row("b", "2")], hasMore: true, nextOffset: 2 }
      throw new Error("offline");
    });
    await expect(resolveTicketSession({ ...input, allowInconclusiveStart: true })).rejects.toMatchObject({ code: "AMBIGUOUS_LINK" });
  });

  it("reports the diagnostic with both keys", async () => {
    const seen: any[] = [];
    const { input } = fixture([row("a", "1"), row("b", "2")], { onLinksConverged: (e: any) => { seen.push(e); } });
    await resolveTicketSession(input);
    expect(seen).toEqual([expect.objectContaining({ winner: "b", losers: ["a"] })]);
  });

  it("leaves single live and archived-only paths unchanged", async () => {
    const one = fixture([row("a", "1")]);
    expect((await resolveTicketSession(one.input)).resolution).toBe("resumed");
    expect(one.calls.some((c) => c.method === "sessions.pluginPatch")).toBe(false);
    const arch = fixture([row("a", "1", { archived: true })]);
    expect((await resolveTicketSession(arch.input)).resolution).toBe("restored");
  });
});

describe("post-create convergence", () => {
  it("converges when a racing create left two live links", async () => {
    let created = false;
    const calls: Array<{ method: string; params: any }> = [];
    const request = vi.fn(async (method: string, params: any = {}) => {
      calls.push({ method, params });
      if (method === "sessions.list") {
        return { sessions: created ? [row("racer", "2026-01-01T00:00:00Z"), row("mine", "2026-01-02T00:00:00Z")] : [] };
      }
      if (method === "sessions.create") { created = true; return { sessionKey: "mine" }; }
      return {};
    });
    const result = await resolveTicketSession({
      client: { request }, agentId: "agent", workspaceId: "ws", ticketId: "t-1", title: "T",
      resumeMessage: "r", createMessage: "c", link: { launchSource: "manual", startedAt: "" },
    });
    expect(result).toMatchObject({ resolution: "created", sessionKey: "mine" });
    expect(calls.find((c) => c.method === "sessions.pluginPatch" && c.params.unset)?.params.key).toBe("racer");
  });
});

describe("orphan from a lost race", () => {
  it("does not block a later launch once it is archived and unlinked", async () => {
    const orphan = { key: "orphan", sessionId: "id-orphan", archived: true, hasActiveRun: false, label: "t-1 · T" };
    const { input, calls } = fixture([orphan]);
    const result = await resolveTicketSession(input);
    expect(result.resolution).toBe("created");
    expect(calls.some((c) => c.method === "sessions.create")).toBe(true);
  });
});
