import { describe, expect, it, vi } from "vitest";

import { createLaunchGate } from "./scheduler-gate.ts";
import { createNextAction, runNextOnce } from "./scheduler-next.ts";
import type { ExecutorClient } from "./scheduler-executor.ts";
import type { PassCard } from "./scheduler-pass.ts";
import type { LaunchReservation, TrackedTicket } from "./scheduler-lifecycle.ts";

/**
 * ticket: one-shot Next. It is the automatic pass with a single
 * slot, so these tests stay about the two things the pass does not decide:
 * "exactly one, never a loop" and "never race the automatic loop or a lost
 * response into a second session".
 */

interface ClientOptions {
  readonly failCreate?: string;
  readonly failLink?: string;
  readonly noKey?: boolean;
  readonly createGate?: Promise<void>;
  readonly group?: string;
}

function client(options: ClientOptions = {}) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const request = vi.fn(async (method: string, params?: unknown) => {
    const fields = (params ?? {}) as Record<string, unknown>;
    calls.push({ method, params: fields });
    if (method === "factory.write.ticket.phaseDispatch") {
      calls.pop();
      const ticketId = String(fields.ticketId);
      await request("sessions.list", {});
      const created = await request("sessions.create", {
        label: `${ticketId} · Ticket ${ticketId}`,
        ...(options.group ? { category: options.group } : {}),
      }) as { sessionKey?: string };
      if (!created.sessionKey) throw Object.assign(new Error("session create returned no key"), { stage: "create" });
      try {
        await request("sessions.pluginPatch", { key: created.sessionKey });
      } catch (error) {
        return {
          state: "partial",
          sessionKey: created.sessionKey,
          code: "LINK_FAILED",
          reason: `The ticket link could not be stored: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      await request("chat.send", {
        sessionKey: created.sessionKey,
        message: "bd update --if-assignee writer --if-status <status> --status in_progress --json",
      });
      return { state: "accepted", sessionKey: created.sessionKey };
    }
    if (method === "sessions.list") return { sessions: [] };
    if (method === "sessions.create") {
      if (options.createGate) await options.createGate;
      if (options.failCreate) throw new Error(options.failCreate);
      if (options.noKey) return {};
      const label = String(fields.label ?? "");
      return { sessionKey: `agent:${label.split(" · ")[0]}` };
    }
    if (method === "sessions.pluginPatch" && options.failLink) throw new Error(options.failLink);
    return { ok: true };
  });
  const counts = () => ({
    creates: calls.filter((call) => call.method === "sessions.create").length,
    // Any ticket lifecycle write: the launch must never make one.
    ticketWrites: calls.filter(
      (call) =>
        call.method === "factory.write.issue.start" || call.method === "factory.write.issue.status",
    ).length,
  });
  return { client: { request } as ExecutorClient, calls, counts };
}

function card(overrides: Partial<PassCard> & { id: string }): PassCard {
  return {
    title: `Ticket ${overrides.id}`,
    status: "open",
    agentId: "writer",
    priorityValue: 2,
    createdAt: 1_000,
    repository: "/srv/project",
    worktreeMode: "managed",
    ...overrides,
  };
}

function next(
  input: Partial<Parameters<typeof runNextOnce>[0]> & {
    cards: PassCard[];
    clientOptions?: ClientOptions;
  },
) {
  const harness = client({ ...input.clientOptions, group: input.group });
  const tracked = input.tracked ?? new Map<string, TrackedTicket>();
  const reservations = input.reservations ?? new Map<string, LaunchReservation>();
  const { clientOptions: _ignored, ...params } = input;
  return {
    client: harness.client,
    calls: harness.calls,
    counts: harness.counts,
    tracked,
    reservations,
    run: () =>
      runNextOnce({
        client: harness.client,
        workspaceId: "alpha",
        capacity: 2,
        boardFilter: "__all__",
        token: "run:1",
        now: 10_000,
        readyIds: input.cards.filter((row) => row.status === "open").map((row) => row.id),
        ...params,
        cards: input.cards,
        tracked,
        reservations,
      }),
  };
}

describe("one-shot Next", () => {
  it("launches exactly one ticket even when capacity allows more", async () => {
    const harness = next({
      cards: [
        card({ id: "first", priorityValue: 1, createdAt: 1 }),
        card({ id: "second", priorityValue: 2, createdAt: 2 }),
      ],
      capacity: 4,
    });
    const result = await harness.run();
    expect(result.status).toBe("launched");
    expect(result.launch).toEqual({
      id: "first",
      token: "run:1",
      reason: "P1; leaf at depth 0",
      sessionKey: "agent:first",
    });
    expect(result.reason).toBe("launched first");
    expect(harness.counts()).toEqual({ creates: 1, ticketWrites: 0 });
    // The other candidate was not touched: no refill, no second dispatch.
    expect(harness.tracked.has("second")).toBe(false);
    expect(harness.reservations.size).toBe(0);
  });

  it("passes the configured group through the one-shot launch", async () => {
    const harness = next({ cards: [card({ id: "grouped" })], group: "Factory work" });
    expect((await harness.run()).status).toBe("launched");
    expect(harness.calls.find((call) => call.method === "sessions.create")?.params).toMatchObject({
      category: "Factory work",
    });
  });

  it("starts no session and says why when nothing is eligible", async () => {
    const harness = next({ cards: [card({ id: "epic", type: "epic" })] });
    const result = await harness.run();
    expect(result.status).toBe("none");
    expect(result.reason).toBe("no eligible ticket");
    expect(result.launch).toBeUndefined();
    expect(harness.calls).toEqual([]);
  });

  it("keeps the scheduler's board scope instead of widening it", async () => {
    const harness = next({
      cards: [card({ id: "here", boardId: "alpha", priorityValue: 2 }), card({ id: "other", boardId: "beta", priorityValue: 1 })],
      boardFilter: "alpha",
    });
    const result = await harness.run();
    expect(result.launch?.id).toBe("here");
    expect(harness.tracked.has("other")).toBe(false);
  });

  it("reports the assignee who is not a Gateway agent instead of launching them", async () => {
    const harness = next({
      cards: [card({ id: "unknown", agentId: "writer-task-20261118" })],
      knownAgentIds: ["writer"],
    });
    const result = await harness.run();
    expect(result.status).toBe("none");
    expect(result.reason).toContain("assignee is not a Gateway agent");
    expect(result.skipped).toEqual([{ id: "unknown", reason: "assignee is not a Gateway agent" }]);
    expect(harness.calls).toEqual([]);
  });

  it("waits for a slot when capacity is already taken", async () => {
    const harness = next({
      cards: [card({ id: "busy", status: "in_progress" }), card({ id: "fresh" })],
      capacity: 1,
      tracked: new Map<string, TrackedTicket>([
        ["busy", { id: "busy", token: "run:1", status: "in_progress", sessionKey: "agent:busy" }],
      ]),
    });
    const result = await harness.run();
    expect(result.status).toBe("none");
    expect(result.reason).toBe("waiting for a slot");
    expect(harness.counts().creates).toBe(0);
  });

  it("refuses while automatic scheduling is running", async () => {
    const harness = next({ cards: [card({ id: "a" })], automaticRunning: true });
    const result = await harness.run();
    expect(result).toEqual({ status: "busy", reason: "automatic scheduling is running" });
    expect(harness.calls).toEqual([]);
  });

  it("refuses while another launch holds the shared gate", async () => {
    const gate = createLaunchGate();
    expect(gate.tryAcquire("automatic")).toBe(true);
    const harness = next({ cards: [card({ id: "a" })], gate });
    const result = await harness.run();
    expect(result).toEqual({ status: "busy", reason: "a launch is already in progress" });
    expect(harness.calls).toEqual([]);
    gate.release("automatic");
    expect(gate.holder()).toBeUndefined();
  });

  it("releases the gate after a launch, including a failed one", async () => {
    const gate = createLaunchGate();
    const harness = next({ cards: [card({ id: "a" })], gate, clientOptions: { failLink: "patch denied" } });
    expect((await harness.run()).status).toBe("failed");
    expect(gate.holder()).toBeUndefined();
    // The gate is usable again: the failure did not lock the board.
    expect(gate.tryAcquire("next")).toBe(true);
    gate.release("next");
  });

  it("does not race Play: the automatic pass cannot take the gate mid-launch", async () => {
    const gate = createLaunchGate();
    let open!: () => void;
    const createGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const harness = next({ cards: [card({ id: "a" })], gate, clientOptions: { createGate } });
    const pending = harness.run();
    await vi.waitFor(() => expect(harness.counts().creates).toBe(1));
    expect(gate.tryAcquire("automatic")).toBe(false);
    open();
    expect((await pending).status).toBe("launched");
    expect(gate.holder()).toBeUndefined();
    expect(gate.tryAcquire("automatic")).toBe(true);
  });

  it("shares one attempt between concurrent clicks", async () => {
    let open!: () => void;
    const createGate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const harness = next({ cards: [card({ id: "a" }), card({ id: "b" })], clientOptions: { createGate } });
    const action = createNextAction({
      client: harness.client,
      workspaceId: () => "alpha",
      capacity: () => 2,
      boardFilter: () => "__all__",
      cards: () => [card({ id: "a" }), card({ id: "b" })],
      readyIds: () => ["a", "b"],
      tracked: harness.tracked,
      reservations: harness.reservations,
      token: "run:1",
      automaticRunning: () => false,
      gate: createLaunchGate(),
      now: () => 10_000,
    });
    const first = action.run();
    const second = action.run();
    expect(second).toBe(first);
    expect(action.running()).toBe(true);
    open();
    const [left, right] = await Promise.all([first, second]);
    expect(left.status).toBe("launched");
    expect(right).toBe(left);
    expect(harness.counts()).toEqual({ creates: 1, ticketWrites: 0 });
    expect(action.running()).toBe(false);
  });

  it("does not retry blindly when the launch outcome is unknown", async () => {
    const harness = next({
      cards: [card({ id: "a" })],
      clientOptions: { failLink: "patch denied" },
    });
    const action = createNextAction({
      client: harness.client,
      workspaceId: () => "alpha",
      capacity: () => 2,
      boardFilter: () => "__all__",
      cards: () => [card({ id: "a" })],
      readyIds: () => ["a"],
      tracked: harness.tracked,
      reservations: harness.reservations,
      token: "run:1",
      automaticRunning: () => false,
      gate: createLaunchGate(),
      now: () => 10_000,
    });
    const first = await action.run();
    expect(first.status).toBe("failed");
    expect(first.reason).toBe("The ticket link could not be stored: patch denied");
    expect(first.uncertainTicket).toBe("a");
    expect(action.uncertain()).toEqual(["a"]);

    // The session may exist: a second click must not create another one.
    const second = await action.run();
    expect(second.status).toBe("none");
    expect(second.reason).toBe("no eligible ticket");
    expect(harness.counts().creates).toBe(1);

    // The operator can still release it explicitly.
    action.clearUncertain("a");
    expect(action.uncertain()).toEqual([]);
    expect(harness.counts().creates).toBe(1);
  });

  it("allows a retry after a definite create failure and writes no status", async () => {
    const harness = next({
      cards: [card({ id: "a" })],
      clientOptions: { failCreate: "label already in use: a · Ticket a" },
    });
    const first = await harness.run();
    expect(first.status).toBe("failed");
    expect(first.uncertainTicket).toBeUndefined();
    expect(harness.counts()).toEqual({ creates: 1, ticketWrites: 0 });
  });

  it("never claims the ticket for the plugin", async () => {
    const harness = next({ cards: [card({ id: "a" })] });
    const result = await harness.run();
    expect(result.status).toBe("launched");
    expect(harness.counts()).toEqual({ creates: 1, ticketWrites: 0 });
    const sent = harness.calls.find((call) => call.method === "chat.send");
    const message = (sent?.params as { message?: string }).message ?? "";
    expect(message).not.toContain("--claim --json");
    expect(message).toContain("--if-status <status> --status in_progress");
  });

  it("survives a create that returns no key without claiming success", async () => {
    const harness = next({ cards: [card({ id: "a" })], clientOptions: { noKey: true } });
    const result = await harness.run();
    expect(result.status).toBe("failed");
    expect(result.uncertainTicket).toBe("a");
    expect(harness.counts().creates).toBe(1);
  });

  it("does nothing more once the attempt is done", async () => {
    const harness = next({ cards: [card({ id: "a" }), card({ id: "b" })] });
    await harness.run();
    const calls = harness.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(harness.calls.length).toBe(calls);
    expect(harness.counts().creates).toBe(1);
  });

  it("says there is no workspace instead of launching nowhere", async () => {
    const harness = next({ cards: [card({ id: "a" })], workspaceId: undefined });
    const result = await harness.run();
    expect(result.status).toBe("none");
    expect(result.reason).toBe("no workspace");
    expect(harness.calls).toEqual([]);
  });
});
