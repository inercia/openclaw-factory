import { expect, it, vi } from "vitest";
import { repairAssignee, type RepairDependencies } from "./assignee-repair.ts";
import { buildWriteArguments } from "./write-commands.ts";

const raw = "writer-task-20261118";
function harness(options: { assignee?: string; status?: string; active?: boolean | null; agents?: string[]; failWrite?: number; failSessions?: boolean } = {}) {
  let assignee = options.assignee ?? raw;
  const writes: unknown[] = [];
  const writer = { write: vi.fn(async (_workspace: string, request: any) => {
    writes.push(request);
    if (writes.length === options.failWrite) return { ok: false, error: { code: "conflict" }, durationMs: 1 };
    if (request.kind === "assign") assignee = request.assignee;
    return { ok: true, value: null, durationMs: 1 };
  }) };
  const request = vi.fn(async (method: string) => {
    if (method === "agents.list") return { agents: (options.agents ?? ["writer"]).map((id) => ({ id })) };
    if (options.failSessions) throw new Error("offline");
    return { hasMore: false, sessions: options.active === undefined ? [] : [{
      key: "session", hasActiveRun: options.active, pluginExtensions: [{
        pluginId: "factory", namespace: "ticket", value: { workspaceId: "alpha", ticketId: "fx-1" },
      }],
    }] };
  });
  const reader = { read: vi.fn(async () => ({ ok: true, durationMs: 1, value: [{
    id: "fx-1", title: "Probe", issue_type: "task", status: options.status ?? "open",
    priority: 2, created_at: "2026-11-18T00:00:00Z", updated_at: "2026-11-18T00:00:00Z",
    assignee, labels: [],
  }] })) };
  const deps = { reader, writer, request, log: vi.fn() } as unknown as RepairDependencies;
  return { deps, writer, writes, request };
}

it("uses a guarded payload, audits old/new values and is idempotent", async () => {
  const h = harness();
  expect(await repairAssignee(h.deps, "alpha", "fx-1", raw)).toMatchObject({ status: "repaired", previous: raw, assignee: "writer" });
  expect(h.writes).toHaveLength(3);
  expect(h.writes[0]).toMatchObject({ kind: "comment", text: expect.stringContaining(raw) });
  expect(h.writes[1]).toEqual({ kind: "assign", id: "fx-1", assignee: "writer", expectedAssignee: raw, expectedStatus: "open" });
  expect(buildWriteArguments(h.writes[1] as never)).toEqual([
    "update", "fx-1", "--assignee", "writer", "--if-assignee", raw, "--if-status", "open", "--json",
  ]);
  expect(h.writes[2]).toMatchObject({ kind: "comment", text: expect.stringContaining("completed") });
  expect(h.deps.log).toHaveBeenCalledWith(expect.stringContaining(raw));
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("unchanged");
  expect(h.writes).toHaveLength(3);
});

it.each([true, null])("refuses active or unknown linked-run facts (%s)", async (active) => {
  const h = harness({ active });
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("busy");
  expect(h.writes).toEqual([]);
});

it("allows an explicitly idle linked run", async () => {
  const h = harness({ active: false });
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("repaired");
});

it("refuses another actor's in-progress claim", async () => {
  const h = harness({ status: "in_progress" });
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("busy");
  expect(h.writes).toEqual([]);
});

it("does not guess ambiguous prefixes", async () => {
  const h = harness({ agents: ["writer", "writer-tools"] });
  expect((await repairAssignee(h.deps, "alpha", "fx-1", "writer-tools-task-20261118")).status).toBe("ambiguous");
  expect(h.writes).toEqual([]);
});

it("never repairs people or arbitrary external IDs", async () => {
  for (const value of ["Jane Doe", "external-agent", "writer", ""]) {
    const h = harness();
    expect((await repairAssignee(h.deps, "alpha", "fx-1", value)).status).toBe("not_detected");
    expect(h.writes).toEqual([]);
  }
});

it("refuses stale assignments and unreadable session facts", async () => {
  const conflict = harness({ assignee: "someone-else" });
  expect((await repairAssignee(conflict.deps, "alpha", "fx-1", raw)).status).toBe("conflict");
  const offline = harness({ failSessions: true });
  expect((await repairAssignee(offline.deps, "alpha", "fx-1", raw)).status).toBe("unavailable");
  expect(conflict.writes).toEqual([]);
  expect(offline.writes).toEqual([]);
});

it("makes no assignment when intent fails and never retries a guard", async () => {
  for (const failWrite of [1, 2]) {
    const h = harness({ failWrite });
    expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe(failWrite === 2 ? "conflict" : "unavailable");
    expect(h.writes).toHaveLength(failWrite);
  }
});

it("reports a completion-audit failure without concealing that assignment changed", async () => {
  const h = harness({ failWrite: 3 });
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("audit_failed");
  expect(h.writes).toHaveLength(3);
  expect(h.deps.log).toHaveBeenCalledWith(expect.stringContaining("assignee repaired"));
});

it("refuses incomplete session listings instead of assuming no linked run", async () => {
  const h = harness();
  h.request.mockImplementation(async (method: string) =>
    method === "agents.list" ? { agents: [{ id: "writer" }] } as never : { sessions: [], hasMore: true, nextOffset: 0 } as never);
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("unavailable");
  expect(h.writes).toEqual([]);
});

it("rechecks idle facts after the audit intent before assignment", async () => {
  const h = harness({ active: false });
  const original = h.request.getMockImplementation()!;
  let lists = 0;
  h.request.mockImplementation(async (method: string) => {
    const result = await original(method);
    if (method === "sessions.list" && ++lists === 2) {
      return { ...result, sessions: [{ hasActiveRun: true, pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: { workspaceId: "alpha", ticketId: "fx-1" } }] }] } as never;
    }
    return result;
  });
  expect((await repairAssignee(h.deps, "alpha", "fx-1", raw)).status).toBe("busy");
  expect(h.writes).toHaveLength(1);
  expect(h.writes[0]).toMatchObject({ kind: "comment" });
});
