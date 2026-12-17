import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_EXECUTOR_BUDGET,
  retryDelay,
  runSchedulerPass,
  launchTicket,
  type ExecutorClient,
  type LaunchRecord,
  type SchedulerOrder,
} from "./scheduler-executor.ts";

const cards = new Map<string, SchedulerOrder>([
  ["a", { id: "a", title: "A", assignee: "writer" }],
  ["b", { id: "b", title: "B", assignee: "writer" }],
  ["noagent", { id: "noagent", title: "Unassigned" }],
]);

function pass(options: {
  orders?: { state: string; launches: string[] };
  dispatch?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>;
  launched?: Map<string, LaunchRecord>;
} = {}) {
  const calls: { method: string; params: unknown }[] = [];
  const request = vi.fn(async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "factory.write.ticket.phaseDispatch") {
      return options.dispatch?.(params as Record<string, unknown>) ?? {
        state: "accepted",
        sessionKey: `agent:writer:${String((params as { ticketId: string }).ticketId)}`,
      };
    }
    return { ok: true };
  });
  const launched = options.launched ?? new Map<string, LaunchRecord>();
  const failures = new Map<string, { attempts: number; readyAt: number; reason?: string }>();
  return {
    calls,
    launched,
    failures,
    run: () => runSchedulerPass({
      client: { request } as ExecutorClient,
      orders: {
        orders: async (input) => {
          calls.push({ method: "orders", params: input });
          return options.orders ?? { state: "playing", launches: ["a"] };
        },
      },
      workspaceId: "alpha",
      capacity: 2,
      boardFilter: "__all__",
      token: "run:1",
      cards,
      launched,
      failures,
      now: 1_000,
    }),
  };
}

describe("scheduler phase delegation", () => {
  it("claims ownership, delegates one host request and records only accepted dispatch", async () => {
    const harness = pass();
    const outcome = await harness.run();
    expect(harness.calls.map((call) => call.method)).toEqual([
      "orders",
      "factory.write.issue.scheduler",
      "factory.write.ticket.phaseDispatch",
    ]);
    expect(harness.calls[2]?.params).toMatchObject({
      workspaceId: "alpha",
      ticketId: "a",
      phase: "implementation",
      initiator: "scheduler",
      schedulerToken: "run:1",
    });
    expect(outcome.launched).toEqual([{ id: "a", token: "run:1", sessionKey: "agent:writer:a" }]);
    expect(outcome.failed).toEqual([]);
    expect(harness.calls.some((call) => ["sessions.create", "sessions.send", "chat.send"].includes(call.method))).toBe(false);
  });

  it("passes exclusive-direct intent without deriving session, prompt or checkout facts", async () => {
    const dispatch = vi.fn(async () => ({ state: "accepted", sessionKey: "agent:writer:a" }));
    await launchTicket({
      client: { request: async () => ({ ok: true }) },
      workspaceId: "alpha",
      token: "run:1",
      dispatchPhase: dispatch,
    }, { id: "a", title: "A", assignee: "writer", exclusiveDirect: true, repository: "/repo" }, DEFAULT_EXECUTOR_BUDGET);
    expect(dispatch).toHaveBeenCalledWith({
      workspaceId: "alpha",
      ticketId: "a",
      phase: "implementation",
      initiator: "scheduler",
      schedulerToken: "run:1",
      scheduler: { mode: "exclusive-direct" },
    });
  });

  it.each(["failed", "partial"] as const)("does not report a %s host dispatch as launched", async (state) => {
    const harness = pass({
      dispatch: async () => ({
        state,
        reason: "socket closed after create",
        ...(state === "partial" ? { sessionKey: "agent:writer:a", code: "MESSAGE_FAILED" } : {}),
      }),
    });
    const outcome = await harness.run();
    expect(outcome.launched).toEqual([]);
    expect(outcome.failed).toHaveLength(1);
    if (state === "partial") expect(outcome.failed[0]).toMatchObject({ uncertain: true });
    else expect(outcome.failed[0]).not.toHaveProperty("uncertain");
    expect(harness.launched.size).toBe(0);
  });

  it("preserves a host-reported worktree owner conflict for parking", async () => {
    const outcome = await launchTicket({
      client: { request: async () => ({ ok: true }) },
      workspaceId: "alpha",
      token: "run:1",
      dispatchPhase: async () => ({
        state: "failed",
        code: "WORKTREE_OWNER_CONFLICT",
        reason: "missing owner",
        ownerConflict: { ownerKind: "session", ownerId: "agent:old:a", worktreeName: "ticket-a" },
      }),
    }, { id: "a", title: "A", assignee: "writer" }, DEFAULT_EXECUTOR_BUDGET);
    expect(outcome).toMatchObject({
      ok: false,
      ownerConflict: { ownerKind: "session", ownerId: "agent:old:a", worktreeName: "ticket-a" },
    });
  });

  it("never launches the same ticket twice across passes", async () => {
    const harness = pass({ orders: { state: "playing", launches: ["a", "b"] } });
    await harness.run();
    const second = await harness.run();
    expect(second.launched).toEqual([]);
    expect(second.skipped.sort()).toEqual(["a", "b"]);
    expect(harness.calls.filter((call) => call.method === "factory.write.ticket.phaseDispatch")).toHaveLength(2);
  });

  it("backs off after a refused dispatch", async () => {
    const harness = pass({ dispatch: async () => ({ state: "failed", reason: "session refused" }) });
    const first = await harness.run();
    expect(first.failed).toMatchObject([{ id: "a", attempts: 1 }]);
    expect(harness.failures.get("a")?.readyAt).toBe(1_000 + retryDelay(1));
    expect((await harness.run()).skipped).toContain("a");
  });

  it("does not dispatch an unassigned ticket", async () => {
    const outcome = await pass({ orders: { state: "playing", launches: ["noagent"] } }).run();
    expect(outcome.failed).toEqual([{ id: "noagent", reason: "unassigned", attempts: 1 }]);
  });

  it("stops before claiming while paused and skips unknown orders", async () => {
    const paused = pass();
    expect(await runSchedulerPass({
      client: { request: async () => ({ ok: true }) },
      orders: { orders: async () => ({ state: "playing", launches: ["a"] }) },
      workspaceId: "alpha", capacity: 1, boardFilter: "__all__", token: "run:1",
      cards, launched: new Map(), failures: new Map(), now: 1, paused: true,
    })).toMatchObject({ state: "paused", launched: [], failed: [] });
    expect((await pass({ orders: { state: "playing", launches: ["ghost"] } }).run()).skipped).toContain("ghost");
  });

  it("keeps exponential backoff bounded", () => {
    expect(retryDelay(1)).toBe(DEFAULT_EXECUTOR_BUDGET.baseDelayMs);
    expect(retryDelay(2)).toBe(DEFAULT_EXECUTOR_BUDGET.baseDelayMs * 2);
    expect(retryDelay(99)).toBe(10 * 60_000);
  });
});
