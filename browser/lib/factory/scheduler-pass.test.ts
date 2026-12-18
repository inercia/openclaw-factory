import { describe, expect, it, vi } from "vitest";

import { runTicketDrivenPass, type PassCard } from "./scheduler-pass.ts";
import { NO_ISOLATED_CHECKOUT_REASON } from "../../../src/shared/scheduler-ranking.ts";
import type { ExecutorClient, PendingArchive } from "./scheduler-executor.ts";
import type { LaunchReservation, TrackedTicket } from "./scheduler-lifecycle.ts";
import { decide } from "../../../src/shared/scheduler.ts";
import { linkKey, type LinkedSession } from "./session-link.ts";
import type { SessionLinkIndex } from "./scheduler-discovery.ts";

/**
 * ticket: one pass, ticket-driven (ob-3i5.26.7): the ticket's status frees the slot,
 * a reservation covers the launch window, and a session is never consulted.
 */
function client(
  options: {
    failLaunch?: boolean;
    failRelease?: boolean;
    launchError?: unknown;
    sessions?: Record<string, unknown>;
    ticketStatus?: string;
    /** Per-ticket `factory.viewer.issues.read` answers: a status, `missing` or `error`. */
    issueReads?: Record<string, string>;
    cards?: readonly PassCard[];
    group?: string;
    workspace?: Parameters<typeof runTicketDrivenPass>[0]["workspace"];
  } = {},
) {
  const calls: { method: string; params: unknown }[] = [];
  const rows = new Map<string, Record<string, unknown>>(
    Object.entries(options.sessions ?? {}),
  );
  const rowFor = (key: string): Record<string, unknown> => {
    const existing = rows.get(key);
    if (existing) return existing;
    const created = {
      key,
      sessionId: `sid-${key}`,
      archived: false,
      hasActiveRun: false,
      status: "done",
      lastActivityAt: 1,
    };
    rows.set(key, created);
    return created;
  };
  const request = vi.fn(async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "factory.write.ticket.phaseDispatch") {
      calls.pop();
      const ticketId = (params as { ticketId: string }).ticketId;
      const card = options.cards?.find((entry) => entry.id === ticketId);
      await request("sessions.list", { workspaceId: "alpha" });
      let cwd = card?.repository ?? card?.workdir;
      let worktree: Record<string, unknown> | undefined;
      const policy = options.workspace?.policy;
      const exclusive = (params as { scheduler?: { mode?: string } }).scheduler?.mode === "exclusive-direct";
      if (exclusive && options.workspace && cwd) {
        const inspected = await options.workspace.inspect(cwd);
        if (!inspected.ok) throw new Error(inspected.detail ?? inspected.reason ?? "repository unavailable");
      } else if (options.workspace && policy && (policy.mode !== "off" || card?.worktreeMode === "managed")) {
        cwd = await options.workspace.sourceRoot();
        worktree = {
          worktree: true,
          worktreeBaseRef: card?.worktreeBaseRef ?? policy.baseRef,
          worktreeName: `${card?.worktreeName ?? policy.name ?? "ticket"}-${ticketId}`,
        };
      } else if (card?.worktree && options.workspace?.inspect) {
        const inspected = await options.workspace.inspect(card.worktree, card.worktreeBranch, undefined);
        if (inspected.ok) cwd = card.worktree;
      }
      const created = await request("sessions.create", {
        label: `${ticketId} · ${card?.title ?? "Ticket"}`,
        ...(cwd ? { cwd } : {}),
        ...(worktree ?? {}),
        ...(options.group ? { category: options.group } : {}),
      }) as { sessionKey: string };
      await request("sessions.pluginPatch", { key: created.sessionKey, value: {
        schemaVersion: 1, workspaceId: "alpha", ticketId, launchSource: "scheduler",
      } });
      await request("chat.send", {
        sessionKey: created.sessionKey,
        message: worktree
          ? "Start in your own managed worktree"
          : exclusive ? `Start in this folder: \`${cwd}\`.` : "Start in the current folder",
      });
      await request("sessions.list", { workspaceId: "alpha" });
      return { state: "accepted", sessionKey: created.sessionKey };
    }
    if (options.failRelease && method === "factory.write.issue.scheduler" &&
        (params as { token?: string }).token === "") {
      throw new Error("PluginInstanceUnavailableError during reload");
    }
    if (method === "sessions.list") return { sessions: [] };
    if ((options.failLaunch || options.launchError) && method === "sessions.create") {
      throw options.launchError ?? new Error("no capacity");
    }
    if (method === "sessions.create") return { sessionKey: "agent:new" };
    // The departure guard reads the ticket from the store and the session
    // through the Gateway (ob-3i5.95). These tests care about the call order,
    // so the default row is quiet and finished; the guard's own rules have
    // dedicated tests.
    if (method === "factory.viewer.issues.read") {
      const issueId = (params as { issueId?: string })?.issueId ?? "";
      const scripted = options.issueReads?.[issueId];
      if (scripted === "missing") {
        throw Object.assign(new Error("Issue not found"), { code: "NOT_FOUND" });
      }
      if (scripted === "canonical-missing") {
        throw Object.assign(new Error("not_found: no issue or wisp with that id"), {
          code: "not_found",
        });
      }
      if (scripted === "error") throw new Error("store unavailable");
      return { issue: { status: scripted ?? options.ticketStatus ?? "closed" } };
    }
    if (method === "sessions.describe") {
      const key = (params as { key?: string })?.key ?? "";
      return { session: { ...rowFor(key) } };
    }
    if (method === "sessions.patch") {
      const patch = params as { key?: string; expectedSessionId?: string; archived?: boolean };
      const row = rowFor(patch.key ?? "");
      if (patch.expectedSessionId !== row.sessionId) throw new Error("session changed");
      row.archived = patch.archived === true;
      return { ok: true };
    }
    return { ok: true };
  });
  return { client: { request } as ExecutorClient, calls };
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

function pass(
  input: Partial<Parameters<typeof runTicketDrivenPass>[0]> & {
    cards: PassCard[];
    failLaunch?: boolean;
    failRelease?: boolean;
    launchError?: unknown;
    sessions?: Record<string, unknown>;
    ticketStatus?: string;
    issueReads?: Record<string, string>;
  },
) {
  const harness = client({
    failLaunch: input.failLaunch,
    failRelease: input.failRelease,
    launchError: input.launchError,
    sessions: input.sessions,
    ticketStatus: input.ticketStatus,
    issueReads: input.issueReads,
    cards: input.cards,
    group: input.group,
    workspace: input.workspace,
  });
  const tracked = input.tracked ?? new Map<string, TrackedTicket>();
  const reservations = input.reservations ?? new Map<string, LaunchReservation>();
  // Harness-only switches must not reach the pass as unknown parameters.
  const {
    failLaunch: _failLaunch,
    failRelease: _failRelease,
    launchError: _launchError,
    sessions: _sessions,
    ticketStatus: _ticketStatus,
    issueReads: _issueReads,
    ...passInput
  } = input;
  return {
    client: harness.client,
    calls: harness.calls,
    tracked,
    reservations,
    run: () =>
      runTicketDrivenPass({
        client: harness.client,
        workspaceId: "alpha",
        capacity: 2,
        boardFilter: "__all__",
        token: "run:1",
        now: 10_000,
        ...passInput,
        // Readiness is explicit: default to every open card for the existing
        // cases, and let a test supply an unreadable or narrower set.
        readyIds: Object.prototype.hasOwnProperty.call(input, "readyIds")
          ? input.readyIds
          : input.cards.filter((entry) => entry.status === "open").map((entry) => entry.id),
        cards: input.cards,
        tracked,
        reservations,
        // These tests predate the quiet window; pass it explicitly so the
        // sequencing they cover is not gated by it.
        archive: input.archive ?? { policy: { enabled: true, idleMs: 0 } },
      }),
  };
}

describe("ticket-driven pass", () => {
  it("launches ready work and tracks it as in_progress", async () => {
    const harness = pass({ cards: [card({ id: "a" })] });
    const result = await harness.run();
    expect(result.launched).toEqual([{
      id: "a",
      token: "run:1",
      reason: "P2; leaf at depth 0",
      sessionKey: "agent:new",
    }]);
    expect(result.tracked).toEqual([
      { id: "a", token: "run:1", status: "in_progress", sessionKey: "agent:new", launchedAt: 10_000 },
    ]);
    expect(harness.calls.map((call) => call.method)).toEqual([
      "factory.write.issue.scheduler",
      "sessions.list",
      "sessions.create",
      "sessions.pluginPatch",
      "chat.send",
      // Post-create re-read that converges a lost create race.
      "sessions.list",
    ]);
    // Launching never moves the ticket: the prompt asks the agent to claim it.
    expect(harness.calls.some((call) => call.method === "factory.write.issue.start")).toBe(false);
    expect(harness.calls.some((call) => call.method === "factory.write.issue.status")).toBe(false);
  });

  it("creates the scheduler session in the configured group", async () => {
    const harness = pass({ cards: [card({ id: "a" })], group: "Factory work" });
    await harness.run();
    const created = harness.calls.find((call) => call.method === "sessions.create");
    expect(created?.params).toMatchObject({ category: "Factory work" });
  });

  it("frees a slot when the owned ticket closes, then refills it", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["done", { id: "done", token: "run:1", status: "in_progress", sessionKey: "agent:done" }],
    ]);
    const harness = pass({
      cards: [
        card({ id: "done", status: "closed", schedulerToken: "run:1", sessionKey: "agent:done" }),
        card({ id: "next" }),
      ],
      tracked,
      capacity: 1,
    });
    const result = await harness.run();
    // Release first, archive after, launch the freed slot.
    expect(result.released).toBe(1);
    expect(result.archived).toBe(1);
    expect(result.launched.map((record) => record.id)).toEqual(["next"]);
    expect(harness.calls.map((call) => call.method)).toEqual([
      "factory.write.issue.scheduler",
      "factory.viewer.issues.read",
      "sessions.describe",
      "sessions.patch",
      "sessions.describe",
      "factory.write.issue.scheduler",
      "sessions.list",
      "sessions.create",
      "sessions.pluginPatch",
      "chat.send",
      // Post-create re-read that converges a lost create race.
      "sessions.list",
    ]);
  });

  it("backs off a failed closed-ticket release instead of failing every pass", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["done", { id: "done", token: "run:1", status: "in_progress", sessionKey: "agent:done" }],
    ]);
    const harness = pass({
      cards: [card({ id: "done", status: "closed", schedulerToken: "run:1", sessionKey: "agent:done" })],
      tracked,
      failRelease: true,
      now: 10_000,
    });
    const first = await harness.run();
    expect(first.failed).toEqual([{
      id: "done",
      reason: "release failed: PluginInstanceUnavailableError during reload",
      attempts: 1,
    }]);
    expect(harness.calls.filter((call) => call.method === "factory.write.issue.scheduler")).toHaveLength(1);
    expect(harness.tracked.get("done")).toMatchObject({ releaseRetryAt: 70_000 });

    await runTicketDrivenPass({
      client: harness.client,
      workspaceId: "alpha",
      capacity: 2,
      boardFilter: "__all__",
      token: "run:1",
      now: 60_000,
      cards: [card({ id: "done", status: "closed", schedulerToken: "run:1", sessionKey: "agent:done" })],
      tracked: harness.tracked,
      reservations: harness.reservations,
      readyIds: [],
      archive: { policy: { enabled: true, idleMs: 0 } },
    });
    expect(harness.calls.filter((call) => call.method === "factory.write.issue.scheduler")).toHaveLength(1);
  });

  it("keeps a ticket that is still in_progress, whatever its session does", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["a", { id: "a", token: "run:1", status: "in_progress", sessionKey: "agent:a" }],
    ]);
    const harness = pass({ cards: [card({ id: "a", status: "in_progress" })], tracked });
    const result = await harness.run();
    expect(result.released).toBe(0);
    expect(result.tracked).toEqual([
      {
        id: "a",
        token: "run:1",
        status: "in_progress",
        sessionKey: "agent:a",
        confirmedInProgress: true,
      },
    ]);
    expect(harness.calls).toEqual([]);
  });

  it("holds the slot while the snapshot still reports the launched ticket as open", async () => {
    // The board cache does not advance after a launch. Two passes over the same
    // stale cards must still launch only one ticket at capacity 1.
    const harness = pass({
      cards: [card({ id: "a" }), card({ id: "b", createdAt: 2_000 })],
      capacity: 1,
    });
    const first = await harness.run();
    expect(first.launched.map((record) => record.id)).toEqual(["a"]);

    const second = await harness.run();
    expect(second.launched).toEqual([]);
    expect(second.released).toBe(0);
    expect(second.tracked.map((ticket) => ticket.id)).toEqual(["a"]);
    // The launch must not have been released: no clearing scheduler write.
    const clears = harness.calls.filter(
      (call) => call.method === "factory.write.issue.scheduler" && (call.params as { token?: string }).token === "",
    );
    expect(clears).toEqual([]);
  });

  it("reconciles stale open occupancy after the bounded launch window", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["live", { id: "live", token: "run:1", status: "in_progress", sessionKey: "agent:live", launchedAt: -100_000 }],
      ["stale-a", { id: "stale-a", token: "run:1", status: "in_progress", sessionKey: "agent:stale-a", launchedAt: -100_000 }],
      ["stale-b", { id: "stale-b", token: "run:1", status: "in_progress", sessionKey: "agent:stale-b", launchedAt: -100_000 }],
    ]);
    const harness = pass({
      tracked,
      capacity: 3,
      cards: [
        card({ id: "live", status: "in_progress" }),
        card({ id: "stale-a", status: "open" }),
        card({ id: "stale-b", status: "open" }),
      ],
      issueReads: { "stale-a": "open", "stale-b": "open" },
      readyIds: ["stale-a", "stale-b"],
    });
    const result = await harness.run();
    expect(result.released).toBe(2);
    expect(result.tracked.map((entry) => entry.id)).toEqual(["live"]);
    expect(result.slots).toBe(2);
    expect(result.launched).toEqual([]);
    expect(harness.calls.filter((call) => call.method === "sessions.patch")).toEqual([]);
  });

  it("keeps a direct in_progress result and exposes unreadable reconciliation without a slot", async () => {
    const kept = new Map<string, TrackedTicket>([
      ["active", { id: "active", token: "run:1", status: "in_progress", sessionKey: "agent:active" }],
    ]);
    const active = pass({
      tracked: kept,
      cards: [card({ id: "active", status: "open" })],
      issueReads: { active: "in_progress" },
      readyIds: [],
    });
    expect((await active.run()).tracked[0]).toMatchObject({ id: "active", status: "in_progress" });

    const unreadable = new Map<string, TrackedTicket>([
      ["unknown", { id: "unknown", token: "run:1", status: "in_progress", sessionKey: "agent:unknown" }],
    ]);
    const failed = pass({
      tracked: unreadable,
      cards: [card({ id: "unknown", status: "open" }), card({ id: "next", status: "open" })],
      issueReads: { unknown: "error" },
    });
    const result = await failed.run();
    expect(result.tracked[0]).toMatchObject({ id: "unknown", status: "reconciliation_unreadable" });
    expect(result.reconciliationFailures?.[0]?.reason).toContain("store unavailable");
    expect(result.launched.map((entry) => entry.id)).toContain("next");
  });

  it("counts one slot for multiple authoritative tickets sharing one live session", async () => {
    const tracked = new Map<string, TrackedTicket>(
      ["a", "b", "c"].map((id) => [id, {
        id,
        token: "run:1",
        status: "in_progress",
        sessionKey: "agent:shared",
      }]),
    );
    const harness = pass({
      tracked,
      capacity: 3,
      cards: [
        card({ id: "a", status: "in_progress" }),
        card({ id: "b", status: "in_progress" }),
        card({ id: "c", status: "in_progress" }),
        card({ id: "next" }),
      ],
      maxLaunches: 1,
    });
    const result = await harness.run();
    expect(result.slots).toBe(2);
    expect(result.sharedSessionCollisions).toEqual([
      { sessionKey: "agent:shared", ticketIds: ["a", "b", "c"] },
    ]);
  });

  it("does not launch over capacity, counting reservations", async () => {
    const reservations = new Map<string, LaunchReservation>([
      ["pending", { id: "pending", token: "run:1", expiresAt: 20_000 }],
    ]);
    const harness = pass({ cards: [card({ id: "a" })], reservations, capacity: 1 });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.state).toBe("exhausted");
  });

  it("reports slots from in_progress usage, not the retained tracked set", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["deferred", { id: "deferred", token: "run:1", status: "deferred" }],
      ["blocked", { id: "blocked", token: "run:1", status: "blocked" }],
      ["missing", { id: "missing", token: "run:1", status: "missing" }],
      ["live", { id: "live", token: "run:1", status: "in_progress" }],
    ]);
    const cards = [
      card({ id: "deferred", status: "deferred" }),
      card({ id: "blocked", status: "blocked" }),
      card({ id: "missing", status: "missing" }),
      card({ id: "live", status: "in_progress" }),
      card({ id: "next", status: "open" }),
    ];
    const harness = pass({ cards, tracked, capacity: 3 });
    const result = await harness.run();
    // The retained set keeps the four non-launched entries plus the new launch;
    // only the in_progress ones hold a slot.
    expect(result.tracked).toHaveLength(5);
    expect(result.slots).toBe(2);
    expect(result.selected).toBe(1);
    expect(result.launched.map((entry) => entry.id)).toEqual(["next"]);
  });

  it("reports zero slots only when in_progress work fills capacity", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["a", { id: "a", token: "run:1", status: "in_progress" }],
      ["b", { id: "b", token: "run:1", status: "in_progress" }],
    ]);
    const cards = [
      card({ id: "a", status: "in_progress" }),
      card({ id: "b", status: "in_progress" }),
      card({ id: "next", status: "open" }),
    ];
    const harness = pass({ cards, tracked, capacity: 2 });
    const result = await harness.run();
    expect(result.slots).toBe(0);
    expect(result.selected).toBe(0);
    expect(result.launched).toEqual([]);
  });

  it("reports a failed launch and leaves the slot free for the next pass", async () => {
    const harness = pass({ cards: [card({ id: "a" })], failLaunch: true });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.failed).toMatchObject([{ id: "a", attempts: 1 }]);
    expect(result.failed[0]?.reason).toContain("no capacity");
    expect(result.reason).toContain("a:");
    expect(result.reason).toContain("no capacity");
    expect(harness.tracked.size).toBe(0);
    expect(harness.reservations.size).toBe(0);
  });

  it("parks a missing-session worktree conflict and does not retry or count it again", async () => {
    const parked = new Map();
    const conflict = Object.assign(new Error("stale owner"), {
      code: "WORKTREE_OWNER_CONFLICT",
      ownerMissing: true,
      ownerKind: "session",
      ownerId: "agent:gone:session",
      worktreeName: "ob-a",
    });
    const harness = pass({ cards: [card({ id: "a" })], launchError: conflict, parked });
    const first = await harness.run();
    expect(first.failed).toHaveLength(1);
    expect(parked.get("a")).toMatchObject({
      ticketId: "a",
      worktreeName: "ob-a",
      ownerId: "agent:gone:session",
    });

    const second = await harness.run();
    expect(second.failed).toEqual([]);
    expect(second.launched).toEqual([]);
    expect(second.skipped).toContainEqual({
      id: "a",
      reason: "managed worktree reservation is parked",
    });
    expect(harness.calls.filter((call) => call.method === "sessions.create")).toHaveLength(1);
  });

  it("does not park a worktree conflict while its owner session still exists", async () => {
    const parked = new Map();
    const conflict = Object.assign(new Error("live owner"), {
      code: "WORKTREE_OWNER_CONFLICT",
      ownerMissing: false,
      ownerKind: "session",
      ownerId: "agent:live:session",
      worktreeName: "ob-a",
    });
    const harness = pass({ cards: [card({ id: "a" })], launchError: conflict, parked });
    const first = await harness.run();
    const second = await harness.run();
    expect(first.failed).toHaveLength(1);
    expect(second.failed).toHaveLength(1);
    expect(parked.size).toBe(0);
  });

  it("clears parking when the worktree inventory no longer has the reservation", async () => {
    const parked = new Map([
      ["a", {
        ticketId: "a",
        worktreeName: "ob-a",
        ownerKind: "session",
        ownerId: "agent:gone:session",
        reason: "stale reservation",
        parkedAt: "2026-11-25T00:00:00.000Z",
      }],
    ]);
    const harness = pass({ cards: [card({ id: "a" })], parked, worktrees: [] });
    const result = await harness.run();
    expect(parked.size).toBe(0);
    expect(result.launched.map((entry) => entry.id)).toEqual(["a"]);
  });

  it("does nothing while paused", async () => {
    const harness = pass({ cards: [card({ id: "a" })], paused: true });
    const result = await harness.run();
    expect(result.state).toBe("paused");
    expect(harness.calls).toEqual([]);
  });

  it("says so when there is no workspace instead of guessing", async () => {
    const harness = pass({ cards: [card({ id: "a" })], workspaceId: undefined });
    const result = await harness.run();
    expect(result.state).toBe("paused");
    expect(result.reason).toBe("no workspace");
    expect(harness.calls).toEqual([]);
  });
});

describe("ticket sessions discovered on session rows (ob-3i5.34.1)", () => {
  const manualLink = {
    schemaVersion: 1 as const,
    workspaceId: "alpha",
    ticketId: "manual",
    launchSource: "manual" as const,
    startedAt: "2026-11-18T10:00:00Z",
  };
  const schedulerLink = {
    schemaVersion: 1 as const,
    workspaceId: "alpha",
    ticketId: "running",
    launchSource: "scheduler" as const,
    schedulerToken: "run:1",
    startedAt: "2026-11-18T10:00:00Z",
  };
  const links = new Map([
    ["alpha\u0000manual", { key: "agent:writer:manual", sessionId: "sid-manual", link: manualLink }],
    ["alpha\u0000running", { key: "agent:writer:running", sessionId: "sid-running", link: schedulerLink }],
  ]);

  it("never launches a ticket that already has a linked session", async () => {
    const harness = pass({
      cards: [card({ id: "manual" }), card({ id: "fresh", createdAt: 2_000 })],
      links,
    });
    const result = await harness.run();
    expect(result.launched.map((record) => record.id)).toEqual(["fresh"]);
  });

  it("routes an eligible quiet linked ticket through the retained session", async () => {
    const quiet = new Map(links);
    quiet.set("alpha\u0000manual", {
      ...quiet.get("alpha\u0000manual")!,
      status: "done",
      hasActiveRun: false,
    });
    const dispatches: Array<Record<string, unknown>> = [];
    const harness = pass({
      cards: [card({ id: "manual" })],
      links: quiet,
      capacity: 1,
      dispatchPhase: async (request) => {
        dispatches.push(request);
        return { state: "accepted", sessionKey: "agent:writer:manual", resolution: "resumed" };
      },
    });
    const result = await harness.run();
    expect(result.launched).toEqual([expect.objectContaining({
      id: "manual",
      sessionKey: "agent:writer:manual",
      resolution: "resumed",
    })]);
    expect(dispatches).toHaveLength(1);
    expect(harness.calls.filter((call) => call.method === "sessions.create")).toHaveLength(0);
    expect(result.admissions).toContainEqual(expect.objectContaining({ id: "manual", state: "resuming" }));
  });

  it("counts an active retained primary without selecting or duplicating it", async () => {
    const active = new Map(links);
    active.set("alpha\u0000manual", {
      ...active.get("alpha\u0000manual")!,
      status: "running",
      hasActiveRun: true,
    });
    const harness = pass({
      cards: [card({ id: "manual" }), card({ id: "fresh", createdAt: 2_000 })],
      links: active,
      capacity: 1,
    });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.slots).toBe(0);
    expect(result.heldByOtherInstances).toBe(1);
    expect(result.admissions).toContainEqual(expect.objectContaining({ id: "manual", state: "active" }));
  });

  it("launches a ticket whose only linked session is archived", async () => {
    // Archiving is how a dead attempt is retired; the ticket must become
    // selectable again instead of being blocked by its transcript link.
    const archived = new Map(links);
    const manual = archived.get("alpha\u0000manual")!;
    archived.set("alpha\u0000manual", { ...manual, archived: true });
    const harness = pass({ cards: [card({ id: "manual" })], links: archived, capacity: 1 });
    const result = await harness.run();
    expect(result.launched.map((record) => record.id)).toEqual(["manual"]);
  });

  it("restores its own launches from the links after a restart", async () => {
    // No ticket metadata and an empty in-memory set: the session rows are the
    // only place the ownership survives.
    const harness = pass({
      cards: [card({ id: "running", status: "in_progress" }), card({ id: "next", createdAt: 2_000 })],
      tracked: new Map(),
      capacity: 1,
      links,
    });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.tracked).toEqual([
      {
        id: "running",
        token: "run:1",
        status: "in_progress",
        sessionKey: "agent:writer:running",
        launchedAt: 1_794_996_000_000,
        confirmedInProgress: true,
      },
    ]);
  });

  it("archives only its own session when a ticket departs", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["running", { id: "running", token: "run:1", status: "in_progress" }],
      ["manual", { id: "manual", token: "run:1", status: "in_progress" }],
    ]);
    const harness = pass({
      cards: [
        card({ id: "running", status: "closed" }),
        card({ id: "manual", status: "closed" }),
      ],
      tracked,
      links,
      sessions: {
        "agent:writer:running": {
          key: "agent:writer:running",
          sessionId: "sid-running",
          archived: false,
          hasActiveRun: false,
          status: "done",
          lastActivityAt: 1,
        },
      },
    });
    const result = await harness.run();
    expect(result.released).toBe(2);
    expect(result.archived).toBe(1);
    const patches = harness.calls.filter((call) => call.method === "sessions.patch");
    expect(patches).toEqual([
      {
        method: "sessions.patch",
        params: { key: "agent:writer:running", expectedSessionId: "sid-running", archived: true },
      },
    ]);
  });
});

describe("capacity after a page reload (ob-ouy)", () => {
  const schedulerLink = (ticketId: string, token: string) => ({
    schemaVersion: 1 as const,
    workspaceId: "alpha",
    ticketId,
    launchSource: "scheduler" as const,
    schedulerToken: token,
    startedAt: "2026-11-18T10:00:00Z",
  });
  const withLinks = (
    entries: readonly { ticketId: string; token: string; archived?: boolean }[],
  ) =>
    new Map(
      entries.map((entry) => [
        `alpha\u0000${entry.ticketId}`,
        {
          key: `agent:writer:${entry.ticketId}`,
          sessionId: `sid-${entry.ticketId}`,
          ...(entry.archived ? { archived: true } : {}),
          link: schedulerLink(entry.ticketId, entry.token),
        },
      ]),
    );

  it("counts another instance's running launches, so a reload adds no extra session", async () => {
    // A fresh page instance: empty tracking, its own token, and the running
    // work of the previous instance visible only as session links.
    const harness = pass({
      cards: [
        card({ id: "a", status: "in_progress" }),
        card({ id: "b", status: "in_progress" }),
        card({ id: "fresh", createdAt: 2_000 }),
      ],
      links: withLinks([
        { ticketId: "a", token: "scheduler:1" },
        { ticketId: "b", token: "scheduler:1" },
      ]),
      capacity: 2,
    });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.heldByOtherInstances).toBe(2);
    expect(result.state).toBe("exhausted");
    expect(result.reason).toContain("another page instance");
    expect(harness.calls).toEqual([]);
  });

  it("launches only what remains free after another instance's launches", async () => {
    const harness = pass({
      cards: [
        card({ id: "a", status: "in_progress" }),
        card({ id: "b", status: "in_progress" }),
        card({ id: "fresh", createdAt: 2_000 }),
      ],
      links: withLinks([
        { ticketId: "a", token: "scheduler:1" },
        { ticketId: "b", token: "scheduler:1" },
      ]),
      capacity: 3,
    });
    const result = await harness.run();
    expect(result.heldByOtherInstances).toBe(2);
    expect(result.launched.map((record) => record.id)).toEqual(["fresh"]);
  });

  it("keeps counting a link whose ticket is absent from the board", async () => {
    const harness = pass({
      cards: [card({ id: "fresh" })],
      links: withLinks([{ ticketId: "elsewhere", token: "scheduler:1" }]),
      capacity: 1,
    });
    const result = await harness.run();
    expect(result.heldByOtherInstances).toBe(0);
    expect(result.launched.map((entry) => entry.id)).toEqual(["fresh"]);
    expect(harness.calls.some((call) => call.method === "sessions.create")).toBe(true);
  });

  it("does not count an archived launch or a ticket that already left in_progress", async () => {
    const harness = pass({
      cards: [
        card({ id: "archived", status: "in_progress" }),
        card({ id: "closed", status: "closed" }),
        card({ id: "fresh", createdAt: 2_000 }),
      ],
      links: withLinks([
        { ticketId: "archived", token: "scheduler:1", archived: true },
        { ticketId: "closed", token: "scheduler:1" },
      ]),
      capacity: 1,
    });
    const result = await harness.run();
    expect(result.heldByOtherInstances).toBe(0);
    expect(result.launched.map((record) => record.id)).toEqual(["fresh"]);
  });

  it("never lets a manual launch hold scheduler capacity", async () => {
    const harness = pass({
      cards: [card({ id: "manual", status: "in_progress" }), card({ id: "fresh", createdAt: 2_000 })],
      links: new Map([
        [
          "alpha\u0000manual",
          {
            key: "agent:writer:manual",
            link: { ...schedulerLink("manual", ""), launchSource: "manual" as const },
          },
        ],
      ]),
      capacity: 1,
    });
    const result = await harness.run();
    expect(result.heldByOtherInstances).toBe(0);
    expect(result.launched.map((record) => record.id)).toEqual(["fresh"]);
  });
});

it("skips non-agent assignees without making launch attempts and reports why", async () => {
  const harness = pass({ cards: [card({ id: "unknown", agentId: "writer-task-20261118" })], knownAgentIds: ["writer"] });
  const result = await harness.run();
  expect(result.skipped).toEqual([{ id: "unknown", reason: "assignee is not a Gateway agent" }]);
  expect(result.reason).toContain("unknown: assignee is not a Gateway agent");
  expect(result.failed).toEqual([]);
  expect(harness.calls).toEqual([]);
});

it("retains previous eligibility when the agent roster is unreadable", async () => {
  const harness = pass({ cards: [card({ id: "unknown", agentId: "external" })], knownAgentIds: null });
  expect((await harness.run()).launched.map((entry) => entry.id)).toEqual(["unknown"]);
});

it("reconciles cancelled archived work without writes or automatic restart across passes", async () => {
  const link = {
    key: "agent:writer:cancelled", archived: true, status: "killed", abortedLastRun: true,
    link: { schemaVersion: 1 as const, workspaceId: "alpha", ticketId: "cancelled",
      launchSource: "scheduler" as const, schedulerToken: "run:1", startedAt: "" },
  };
  const harness = pass({ capacity: 1,
    cards: [card({ id: "cancelled", status: "in_progress", schedulerToken: "run:1" })],
    links: new Map([["alpha\u0000cancelled", link]]),
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = await harness.run();
    expect(result.interrupted).toEqual(["cancelled"]);
    expect(result.tracked).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(harness.calls).toEqual([]);
  }
});

it("frees cancelled capacity for unrelated ready work, never the cancelled ticket", async () => {
  const harness = pass({ capacity: 1,
    cards: [card({ id: "cancelled", status: "open" }), card({ id: "ready" })],
    links: new Map([["alpha\u0000cancelled", {
      key: "agent:writer:cancelled", archived: true, status: "killed",
      link: { schemaVersion: 1, workspaceId: "alpha", ticketId: "cancelled",
        launchSource: "scheduler", schedulerToken: "old-run", startedAt: "" },
    }]]),
  });
  expect((await harness.run()).launched.map((entry) => entry.id)).toEqual(["ready"]);
});

describe("departure archive guard (ob-3i5.95)", () => {
  const links = new Map([
    [
      "alpha\u0000running",
      {
        key: "agent:writer:running",
        sessionId: "sid-running",
        archived: false,
        link: {
          schemaVersion: 1 as const,
          workspaceId: "alpha",
          ticketId: "running",
          launchSource: "scheduler" as const,
          schedulerToken: "run:1",
          startedAt: "2026-11-18T10:00:00Z",
        },
      },
    ],
  ]);
  const tracked = () =>
    new Map<string, TrackedTicket>([
      ["running", { id: "running", token: "run:1", status: "in_progress" }],
    ]);

  it("never archives a session with an active run, then archives it once quiet", async () => {
    const pending = new Map<string, PendingArchive>();
    const sessions = {
      "agent:writer:running": {
        key: "agent:writer:running",
        sessionId: "sid-running",
        archived: false,
        hasActiveRun: true,
        status: "running",
        lastActivityAt: 1,
      },
    };
    const first = pass({
      cards: [card({ id: "running", status: "closed" })],
      tracked: tracked(),
      links,
      sessions,
      pendingArchives: pending,
      archive: { policy: { enabled: true, idleMs: 60_000 } },
    });
    const outcome = await first.run();
    expect(outcome.archived).toBe(0);
    expect(outcome.archiveSkips).toEqual([{ id: "running", reason: "an agent run is active" }]);
    expect(first.calls.some((call) => call.method === "sessions.patch")).toBe(false);
    expect(pending.size).toBe(1);

    // The run finished; a later pass, after the quiet window, archives it.
    const later = pass({
      cards: [card({ id: "running", status: "closed" })],
      tracked: new Map(),
      links,
      sessions: {
        "agent:writer:running": {
          ...sessions["agent:writer:running"],
          hasActiveRun: false,
          status: "done",
          lastActivityAt: 1,
        },
      },
      pendingArchives: pending,
      now: 200_000,
      archive: { policy: { enabled: true, idleMs: 60_000 } },
    });
    const second = await later.run();
    expect(second.archived).toBe(1);
    expect(pending.size).toBe(0);
    expect(
      later.calls.find((call) => call.method === "sessions.patch")?.params,
    ).toEqual({ key: "agent:writer:running", expectedSessionId: "sid-running", archived: true });
  });

  it("does not archive when the board row says closed but the store still says in_progress", async () => {
    const pending = new Map<string, PendingArchive>();
    const harness = pass({
      cards: [card({ id: "running", status: "closed" })],
      tracked: tracked(),
      links,
      ticketStatus: "in_progress",
      pendingArchives: pending,
      archive: { policy: { enabled: true, idleMs: 0 } },
    });
    const result = await harness.run();
    expect(result.archived).toBe(0);
    expect(pending.size).toBe(1);
    expect(harness.calls.some((call) => call.method === "sessions.patch")).toBe(false);
  });

  it("frees the slot but never archives when the switch is disabled", async () => {
    const pending = new Map<string, PendingArchive>();
    const harness = pass({
      cards: [card({ id: "running", status: "closed" })],
      tracked: tracked(),
      links,
      pendingArchives: pending,
      archive: { policy: { enabled: false, idleMs: 0 } },
    });
    const result = await harness.run();
    expect(result.released).toBe(1);
    expect(result.archived).toBe(0);
    expect(result.archiveSkips).toEqual([
      { id: "running", reason: "sessions.archiveOnDeparture is disabled" },
    ]);
    expect(pending.size).toBe(0);
    expect(harness.calls.some((call) => call.method === "sessions.patch")).toBe(false);
  });
});

it("starts the leaf, not its parent, and explains the pick", async () => {
  const harness = pass({
    cards: [
      card({ id: "parent", createdAt: 1_000 }),
      card({ id: "child", parentId: "parent", createdAt: 2_000 }),
    ],
  });
  const result = await harness.run();
  expect(result.launched.map((entry) => entry.id)).toEqual(["child"]);
  expect(result.ranked?.[0]?.reason).toContain("leaf at depth 1");
  expect(result.reason).toContain("leaf at depth 1");
  expect(harness.calls.some((call) => call.params && (call.params as { id?: string }).id === "parent")).toBe(
    false,
  );
});

it("launches a parent only after its last child closes", async () => {
  const harness = pass({
    cards: [
      card({ id: "parent" }),
      card({ id: "child", parentId: "parent", status: "closed" }),
    ],
  });
  expect((await harness.run()).launched.map((entry) => entry.id)).toEqual(["parent"]);
});

it("never launches a manual-only ticket and reports the rejection", async () => {
  const harness = pass({
    cards: [
      card({ id: "manual", manualOnly: true, createdAt: 500 }),
      card({ id: "ordinary", createdAt: 1_000 }),
      card({ id: "not-marked", manualOnly: false, createdAt: 2_000 }),
    ],
    capacity: 2,
  });
  const result = await harness.run();

  expect(result.launched.map((entry) => entry.id)).toEqual(["ordinary", "not-marked"]);
  expect(result.skipped).toEqual([{ id: "manual", reason: "marked manual-only" }]);
  expect(harness.calls.filter((call) => call.method === "sessions.create")).toHaveLength(2);
});

it("reports an open epic whose children are all closed instead of launching it", async () => {
  const harness = pass({
    cards: [
      card({ id: "epic", type: "epic" }),
      card({ id: "child", parentId: "epic", status: "closed" }),
    ],
  });
  const result = await harness.run();
  expect(result.launched).toEqual([]);
  expect(result.closable?.map((entry) => entry.id)).toEqual(["epic"]);
  expect(result.reason).toContain("close epic");
  expect(harness.calls).toEqual([]);
});

it("fails closed and reports an unreadable ready set", async () => {
  const harness = pass({
    cards: [card({ id: "a" })],
    readyIds: undefined,
    readyError: "bd ready timed out",
  });
  const result = await harness.run();
  expect(result.state).toBe("error");
  expect(result.launched).toEqual([]);
  expect(result.reason).toBe("readiness unavailable: bd ready timed out");
  expect(harness.calls).toEqual([]);
});

it("agrees with the backend decision for the same tree", async () => {
  const cards = [
    card({ id: "parent", priorityValue: 0 }),
    card({ id: "child", parentId: "parent", priorityValue: 2 }),
    card({ id: "other", priorityValue: 1, createdAt: 500 }),
  ];
  const readyIds = ["parent", "child", "other"];
  const harness = pass({ cards, capacity: 2, readyIds });
  const result = await harness.run();

  const decision = decide({
    state: "playing",
    scope: { boardFilter: "__all__", allBoards: true },
    config: { capacity: 2 },
    cards: cards.map((entry) => ({
      id: entry.id,
      status: entry.status,
      priority: entry.priorityValue ?? 2,
      createdAt: entry.createdAt,
      ...(entry.parentId ? { parentId: entry.parentId } : {}),
      ...(entry.agentId ? { assignee: entry.agentId } : {}),
      ...(entry.repository ? { repository: entry.repository } : {}),
      ...(entry.worktreeMode ? { worktreeMode: entry.worktreeMode } : {}),
    })),
    running: [],
    readyIds,
  });

  expect(result.launched.map((entry) => entry.id)).toEqual(decision.launches);
  // Priority is now a scored signal: the P1 loose leaf beats the P2 deep leaf.
  expect(decision.launches).toEqual(["other", "child"]);
});

describe("scheduler workspace plan", () => {
  it("uses the ticket's verified worktree for a scheduler launch", async () => {
    const inspect = vi.fn(async (path: string, branch?: string) => ({
      ok: true,
      branch,
      currentBranch: "ticket/ob-1",
    }));
    const harness = pass({
      cards: [card({
        id: "ob-1",
        worktree: "/srv/wt",
        worktreeBranch: "ticket/ob-1",
        worktreeMode: "none",
      })],
      capacity: 1,
      workspace: {
        policy: { mode: "off" },
        sourceRoot: async () => "/srv/project",
        inspect,
      },
    });
    const result = await harness.run();

    expect(result.launched.map((entry) => entry.id)).toEqual(["ob-1"]);
    expect(inspect).toHaveBeenCalledWith("/srv/project");
    const created = harness.calls.find((call) => call.method === "sessions.create");
    expect(created?.params).toMatchObject({ cwd: "/srv/project" });
    expect(created?.params as Record<string, unknown>).not.toHaveProperty("worktree");
    const sent = harness.calls.find((call) => call.method === "chat.send");
    expect((sent?.params as { message: string }).message).toContain(
      "Start in this folder: `/srv/project`.",
    );
  });

  it("creates a managed worktree when the policy asks for one", async () => {
    const inspect = vi.fn(async () => ({ ok: true }));
    const harness = pass({
      cards: [card({ id: "ob-1", repository: "/srv/project", workdir: "/srv/plain" })],
      workspace: {
        policy: { mode: "required", name: "ticket" },
        sourceRoot: async () => "/srv/project",
        inspect,
      },
    });
    const result = await harness.run();

    expect(result.launched.map((entry) => entry.id)).toEqual(["ob-1"]);
    expect(inspect).not.toHaveBeenCalled();
    const created = harness.calls.find((call) => call.method === "sessions.create");
    expect(created?.params).toMatchObject({
      worktree: true,
      cwd: "/srv/project",
      worktreeName: "ticket-ob-1",
    });
    const sent = harness.calls.find((call) => call.method === "chat.send");
    expect((sent?.params as { message: string }).message).toContain("own managed worktree");
  });

  it("honours the ticket's managed intent even when the policy is off", async () => {
    const inspect = vi.fn(async () => ({ ok: true }));
    const harness = pass({
      cards: [
        card({
          id: "ob-1",
          repository: "/srv/project",
          worktreeMode: "managed",
          worktreeBaseRef: "develop",
          worktreeName: "ticket",
          workdir: "/srv/plain",
        }),
      ],
      // Off is only the fallback: the ticket itself asks for isolation.
      workspace: {
        policy: { mode: "off" },
        sourceRoot: async () => "/srv/project",
        inspect,
      },
    });
    const result = await harness.run();

    expect(result.launched.map((entry) => entry.id)).toEqual(["ob-1"]);
    expect(inspect).not.toHaveBeenCalled();
    const created = harness.calls.find((call) => call.method === "sessions.create");
    expect(created?.params).toMatchObject({
      worktree: true,
      cwd: "/srv/project",
      worktreeBaseRef: "develop",
      worktreeName: "ticket-ob-1",
    });
    const sent = harness.calls.find((call) => call.method === "chat.send");
    expect((sent?.params as { message: string }).message).toContain("own managed worktree");
  });

  it("never prompts when a managed scheduler ticket has no repository", async () => {
    const harness = pass({
      cards: [card({ id: "ob-1", repository: undefined, worktreeMode: "managed" })],
      workspace: {
        policy: { mode: "off" },
        sourceRoot: async () => "/srv/project",
        inspect: vi.fn(async () => ({ ok: true })),
      },
    });
    const result = await harness.run();

    expect(result.launched).toEqual([]);
    expect(result.failed).toEqual([]);
    expect(result.skipped).toContainEqual({ id: "ob-1", reason: "repository missing" });
    expect(harness.calls.some((call) => call.method === "sessions.create")).toBe(false);
  });
});

describe("concurrent scheduling checkout isolation", () => {
  const direct = (id: string) => card({
    id,
    repository: undefined,
    worktreeMode: undefined,
  });

  it("skips repository-less direct candidates with the explicit requirement", async () => {
    const harness = pass({ capacity: 2, cards: [direct("a"), direct("b")] });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.skipped).toEqual([
      { id: "a", reason: "repository missing" },
      { id: "b", reason: "repository missing" },
    ]);
    expect(result.reason).toContain("repository missing");
    expect(harness.calls).toEqual([]);
  });

  it("keeps managed intent eligible regardless of the policy", async () => {
    const harness = pass({
      capacity: 2,
      cards: [card({ id: "managed" })],
      workspace: {
        policy: { mode: "off" },
        sourceRoot: async () => "/srv/project",
        inspect: vi.fn(async () => ({ ok: true })),
      },
    });
    expect((await harness.run()).launched.map((entry) => entry.id)).toEqual(["managed"]);
  });

  it("launches explicit none exclusively even when automatic managed checkouts are enabled", async () => {
    const harness = pass({
      capacity: 2,
      cards: [card({ id: "direct", worktreeMode: "none" })],
      workspace: {
        policy: { mode: "auto" },
        sourceRoot: async () => "/srv/project",
        inspect: vi.fn(async () => ({ ok: true })),
      },
    });
    const result = await harness.run();
    expect(result.launched.map((entry) => entry.id)).toEqual(["direct"]);
    expect(result.exclusiveDirect).toBe(true);
    expect(result.effectiveCapacity).toBe(1);
    expect(result.slots).toBe(0);
  });

  it("allows inherited auto and required managed checkouts", async () => {
    for (const mode of ["auto", "required"] as const) {
      const harness = pass({
        capacity: 2,
        cards: [card({ id: mode, worktreeMode: undefined })],
        workspace: {
          policy: { mode },
          sourceRoot: async () => "/srv/project",
          inspect: vi.fn(async () => ({ ok: true })),
        },
      });
      expect((await harness.run()).launched.map((entry) => entry.id)).toEqual([mode]);
    }
  });

  it("does not select implicit direct work even at capacity one or for one-shot Next", async () => {
    const capacityOne = pass({ capacity: 1, cards: [direct("capacity-one")] });
    expect((await capacityOne.run()).launched).toEqual([]);
    const next = pass({ capacity: 2, maxLaunches: 1, cards: [direct("next")] });
    expect((await next.run()).launched).toEqual([]);
  });

  it("prefers managed work and never admits a direct fallback around it", async () => {
    const harness = pass({
      capacity: 3,
      cards: [
        card({ id: "managed-a" }),
        card({ id: "direct", worktreeMode: "none" }),
        card({ id: "managed-b" }),
      ],
      workspace: {
        policy: { mode: "off" },
        sourceRoot: async () => "/srv/project",
        inspect: async () => ({ ok: true }),
      },
    });
    const result = await harness.run();
    expect(result.launched.map((entry) => entry.id)).toEqual(["managed-a", "managed-b"]);
    expect(result.exclusiveDirect).toBeUndefined();
  });

  it("blocks direct fallback while managed, review or reserved work exists", async () => {
    const variants: Array<Partial<Parameters<typeof runTicketDrivenPass>[0]>> = [
      { tracked: new Map([["active", { id: "active", token: "other", status: "in_progress" }]]) },
      { reservations: new Map([["reserved", { id: "reserved", token: "other", expiresAt: 99_000 }]]) },
      { cards: [card({ id: "review", status: "in_review", worktreeMode: "none" }), card({ id: "direct", worktreeMode: "none" })] },
    ];
    for (const variant of variants) {
      const cards = variant.cards ?? [card({ id: "direct", worktreeMode: "none" })];
      const harness = pass({ ...variant, cards });
      expect((await harness.run()).launched).toEqual([]);
    }
  });

  it("releases a direct episode after departure and restores configured capacity", async () => {
    const tracked = new Map<string, TrackedTicket>([["direct", {
      id: "direct",
      token: "run:1",
      status: "in_progress",
      sessionKey: "agent:direct",
      exclusiveDirect: true,
      repository: "/srv/project",
    }]]);
    const harness = pass({
      capacity: 3,
      tracked,
      cards: [card({ id: "direct", status: "closed", worktreeMode: "none" })],
      issueReads: { direct: "closed" },
    });
    const result = await harness.run();
    expect(result.effectiveCapacity).toBe(3);
    expect(result.exclusiveDirect).toBeUndefined();
    expect(result.slots).toBe(3);
  });

  it("aborts and releases the claim when the direct fence loses a race", async () => {
    const refreshLinks = vi.fn(async () => new Map([[
      "race\u0000other",
      {
        key: "agent:other",
        hasActiveRun: true,
        link: { schemaVersion: 1 as const, workspaceId: "alpha", ticketId: "other", startedAt: "now" },
      },
    ]]) as SessionLinkIndex);
    const harness = pass({
      capacity: 3,
      cards: [card({ id: "direct", worktreeMode: "none" })],
      workspace: { policy: { mode: "off" }, sourceRoot: async () => "/srv/project", inspect: async () => ({ ok: true }) },
      refreshLinks,
    });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.failed).toEqual([{
      id: "direct",
      reason: "claim failed: exclusive-direct fence lost to concurrent scheduler ownership",
      attempts: 1,
    }]);
    expect(harness.calls.filter((call) => call.method === "factory.write.issue.scheduler")).toEqual([
      expect.objectContaining({ params: expect.objectContaining({ token: "run:1" }) }),
      expect.objectContaining({ params: expect.objectContaining({ token: "" }) }),
    ]);
    expect(harness.calls.some((call) => call.method === "sessions.create")).toBe(false);
  });

  it("reconstructs an active direct episode from a scheduler link", async () => {
    const directLink: LinkedSession = {
      key: "agent:direct",
      hasActiveRun: true,
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "direct",
        launchSource: "scheduler",
        schedulerToken: "run:1",
        schedulerMode: "exclusive-direct",
        repository: "/srv/project",
        startedAt: "now",
      },
    };
    const harness = pass({
      capacity: 3,
      cards: [card({ id: "direct", status: "in_progress", worktreeMode: "none" })],
      links: new Map([[linkKey("alpha", "direct"), directLink]]),
    });
    const result = await harness.run();
    expect(result.effectiveCapacity).toBe(1);
    expect(result.slots).toBe(0);
    expect(result.tracked).toContainEqual(expect.objectContaining({ id: "direct", exclusiveDirect: true }));
  });

  it("fails closed when the exclusive repository cannot be verified", async () => {
    const harness = pass({
      capacity: 3,
      cards: [card({ id: "direct", worktreeMode: "none" })],
      workspace: {
        policy: { mode: "off" },
        sourceRoot: async () => "/srv/project",
        inspect: async () => ({ ok: false, reason: "unverifiable", detail: "git status unavailable" }),
      },
    });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.failed[0]?.reason).toContain("git status unavailable");
    expect(harness.calls.some((call) => call.method === "sessions.create")).toBe(false);
  });

  it("treats an uncertain direct create as the sole occupied episode", async () => {
    const harness = pass({
      capacity: 3,
      cards: [card({ id: "direct", worktreeMode: "none" })],
      workspace: { policy: { mode: "off" }, sourceRoot: async () => "/srv/project", inspect: async () => ({ ok: true }) },
      launchError: Object.assign(new Error("create outcome unknown"), { stage: "create" }),
    });
    const result = await harness.run();
    expect(result.failed[0]?.uncertain).toBe(true);
    expect(result.exclusiveDirect).toBe(true);
    expect(result.effectiveCapacity).toBe(1);
    expect(result.slots).toBe(0);
    expect(result.tracked).toContainEqual(expect.objectContaining({ id: "direct", exclusiveDirect: true }));
  });

  it("fences a direct repository owned from another workspace", async () => {
    const foreign: LinkedSession = {
      key: "agent:foreign",
      hasActiveRun: true,
      link: {
        schemaVersion: 1,
        workspaceId: "beta",
        ticketId: "foreign",
        launchSource: "scheduler",
        schedulerToken: "foreign-token",
        schedulerMode: "exclusive-direct",
        repository: "/srv/project",
        startedAt: "now",
      },
    };
    const harness = pass({
      capacity: 3,
      cards: [card({ id: "direct", worktreeMode: "none" })],
      links: new Map([[linkKey("beta", "foreign"), foreign]]),
    });
    expect((await harness.run()).launched).toEqual([]);
  });
});

describe("no-checkout scheduler capacity", () => {
  const nonCode = (id: string, createdAt = 1_000): PassCard => card({
    id,
    createdAt,
    repository: undefined,
    worktreeMode: undefined,
    integrationOverride: "none",
  });

  it("launches one no-checkout plus one managed ticket at a dedicated cap of one", async () => {
    const harness = pass({
      capacity: 3,
      noCheckoutMaxConcurrent: 1,
      cards: [
        nonCode("spike-a"),
        nonCode("spike-b", 2_000),
        card({ id: "managed", createdAt: 3_000 }),
      ],
    });
    const result = await harness.run();
    expect(result.launched.map((entry) => entry.id)).toEqual(["spike-a", "managed"]);
    expect(result.launched).toContainEqual(expect.objectContaining({ id: "spike-a", noCheckout: true }));
    expect(result.tracked).toContainEqual(expect.objectContaining({ id: "spike-a", noCheckout: true }));
    expect(result.skipped).toContainEqual({ id: "spike-b", reason: "no-checkout capacity reached" });

  });

  it("counts no-checkout sessions from another scheduler instance", async () => {
    const linked: LinkedSession = {
      key: "agent:other-spike",
      hasActiveRun: true,
      link: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "other-spike",
        launchSource: "scheduler",
        schedulerToken: "other-run",
        schedulerMode: "no-checkout",
        startedAt: new Date(10_000).toISOString(),
      },
    };
    const harness = pass({
      capacity: 3,
      noCheckoutMaxConcurrent: 1,
      cards: [nonCode("other-spike"), nonCode("next-spike")],
      links: new Map([[linkKey("alpha", "other-spike"), linked]]),
    });
    const result = await harness.run();
    expect(result.launched).toEqual([]);
    expect(result.skipped).toContainEqual({ id: "next-spike", reason: "no-checkout capacity reached" });
  });

  it("retains cap accounting across restart and releases expired reservations", async () => {
    const tracked = new Map<string, TrackedTicket>([["persisted", {
      id: "persisted",
      token: "previous-run",
      status: "in_progress",
      confirmedInProgress: true,
      noCheckout: true,
    }]]);
    const reservations = new Map<string, LaunchReservation>([["expired", {
      id: "expired",
      token: "run:1",
      expiresAt: 9_999,
      noCheckout: true,
    }]]);
    const blocked = await pass({
      capacity: 3,
      noCheckoutMaxConcurrent: 1,
      cards: [nonCode("next"), card({ id: "persisted", status: "in_progress" })],
      tracked,
      reservations,
    }).run();
    expect(blocked.launched).toEqual([]);
    expect(blocked.skipped).toContainEqual({ id: "next", reason: "no-checkout capacity reached" });

    reservations.delete("expired");
    tracked.clear();
    const released = await pass({
      capacity: 3,
      noCheckoutMaxConcurrent: 1,
      cards: [nonCode("next")],
      reservations,
    }).run();
    expect(released.launched.map((entry) => entry.id)).toEqual(["next"]);
  });

  it("disables automatic no-checkout launches at zero without rejecting managed work", async () => {
    const harness = pass({
      capacity: 2,
      noCheckoutMaxConcurrent: 0,
      cards: [nonCode("spike"), card({ id: "managed" })],
    });
    const result = await harness.run();
    expect(result.launched.map((entry) => entry.id)).toEqual(["managed"]);
    expect(result.skipped).toContainEqual({ id: "spike", reason: "no-checkout capacity reached" });
  });

  it("keeps exclusive-direct fencing conservative", async () => {
    const tracked = new Map<string, TrackedTicket>([["direct", {
      id: "direct",
      token: "run:1",
      status: "in_progress",
      confirmedInProgress: true,
      exclusiveDirect: true,
    }]]);
    const result = await pass({
      capacity: 3,
      cards: [nonCode("spike"), card({ id: "direct", status: "in_progress", worktreeMode: "none" })],
      tracked,
    }).run();
    expect(result.launched).toEqual([]);
    expect(result.slots).toBe(0);
  });

  it("does not enter exclusive-direct fallback while a no-checkout ticket is active", async () => {
    const tracked = new Map<string, TrackedTicket>([["spike", {
      id: "spike",
      token: "run:1",
      status: "in_progress",
      confirmedInProgress: true,
      noCheckout: true,
    }]]);
    const result = await pass({
      capacity: 3,
      cards: [
        { ...nonCode("spike"), status: "in_progress" },
        card({ id: "direct", worktreeMode: "none" }),
      ],
      tracked,
    }).run();
    expect(result.launched).toEqual([]);
    expect(result.exclusiveDirect).toBeUndefined();
  });
});

describe("stale tracked entries (ob-3i5.247)", () => {
  it("keeps a vanished entry after one pass, then drops it once the store confirms absence", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["gone", { id: "gone", token: "run:1", status: "in_progress", sessionKey: "agent:gone" }],
    ]);
    const harness = pass({ cards: [], tracked, issueReads: { gone: "missing" } });

    // One omitted row is not completion: the entry is retained as `missing`
    // and nothing is read or written.
    const first = await harness.run();
    expect(first.tracked).toEqual([
      { id: "gone", token: "run:1", status: "missing", sessionKey: "agent:gone" },
    ]);
    expect(first.pruned).toBeUndefined();
    expect(harness.calls).toEqual([]);

    // The next pass asks the store directly; NOT_FOUND is its own proof.
    const second = await harness.run();
    expect(second.tracked).toEqual([]);
    expect(second.pruned).toEqual([
      { id: "gone", reason: "confirmed absent from the store" },
    ]);
    // Nothing durable is released for a ticket that no longer exists.
    expect(harness.calls.map((call) => call.method)).toEqual(["factory.viewer.issues.read"]);
  });

  it("keeps a vanished entry when the confirmation read fails", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["gone", { id: "gone", token: "run:1", status: "missing", sessionKey: "agent:gone" }],
    ]);
    const harness = pass({ cards: [], tracked, issueReads: { gone: "error" } });
    const result = await harness.run();
    expect(result.tracked).toEqual([
      { id: "gone", token: "run:1", status: "reconciliation_unreadable", sessionKey: "agent:gone" },
    ]);
    expect(result.pruned).toBeUndefined();
    expect(harness.calls.map((call) => call.method)).toEqual(["factory.viewer.issues.read"]);
  });

  it("classifies the canonical issue/wisp error as confirmed absence", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["gone", { id: "gone", token: "run:1", status: "missing" }],
    ]);
    const harness = pass({ cards: [], tracked, issueReads: { gone: "canonical-missing" } });
    const result = await harness.run();
    expect(result.pruned).toEqual([{ id: "gone", reason: "confirmed absent from the store" }]);
    expect(result.missingConfirmed).toBe(1);
    expect(result.reconciliationUnreadable).toBe(0);
    expect(result.reconciliationFailures).toBeUndefined();
  });

  it("retries a stored release failure while the store still reports the ticket", async () => {
    const tracked = new Map<string, TrackedTicket>([
      [
        "blocked",
        {
          id: "blocked",
          token: "run:1",
          status: "blocked",
          releaseRetryAt: 5_000,
          releaseFailure: "PluginInstanceUnavailableError during reload",
        },
      ],
    ]);
    const harness = pass({
      cards: [card({ id: "blocked", status: "blocked" })],
      tracked,
    });
    const result = await harness.run();
    // The departure path is reachable again instead of freezing as `missing`.
    expect(result.released).toBe(1);
    expect(result.pruned).toBeUndefined();
    expect(
      harness.calls.filter((call) => call.method === "factory.write.issue.scheduler"),
    ).toEqual([{ method: "factory.write.issue.scheduler", params: { workspaceId: "alpha", issueId: "blocked", token: "" } }]);
    expect(harness.tracked.has("blocked")).toBe(false);
  });

  it("drops a stored release failure whose ticket is confirmed gone", async () => {
    const tracked = new Map<string, TrackedTicket>([
      [
        "dead",
        {
          id: "dead",
          token: "run:1",
          status: "closed",
          releaseRetryAt: 5_000,
          releaseFailure: "PluginInstanceUnavailableError during reload",
        },
      ],
    ]);
    const harness = pass({ cards: [], tracked, issueReads: { dead: "missing" } });
    const result = await harness.run();
    expect(result.pruned).toEqual([
      { id: "dead", reason: "confirmed absent from the store" },
    ]);
    expect(result.tracked).toEqual([]);
    // No release write against a ticket the store no longer has.
    expect(
      harness.calls.filter((call) => call.method === "factory.write.issue.scheduler"),
    ).toEqual([]);
  });

  it("reconciles a confirmed-absent entry back into real work when the store has it", async () => {
    const tracked = new Map<string, TrackedTicket>([
      ["revived", { id: "revived", token: "run:1", status: "missing" }],
    ]);
    const harness = pass({ cards: [], tracked, issueReads: { revived: "open" } });
    const result = await harness.run();
    // An authoritative open row is a real reopen, so it holds no slot.
    expect(result.tracked).toEqual([]);
    expect(result.pruned).toBeUndefined();
  });
});

describe("live stale-set shape (ob-3i5.247)", () => {
  it("prunes every confirmed-absent entry in one pass and keeps the real tickets", async () => {
    // The persisted set on 2026-11-30: 39 entries, 34 of them rows the store no
    // longer has, and 20 of those carrying a stale release failure.
    const tracked = new Map<string, TrackedTicket>();
    const issueReads: Record<string, string> = {};
    for (let index = 0; index < 34; index += 1) {
      const id = `gone-${index}`;
      tracked.set(id, {
        id,
        token: "run:1",
        status: "missing",
        sessionKey: `agent:${id}`,
        ...(index < 20
          ? { releaseRetryAt: 1_795_685_516_947, releaseFailure: "PluginInstanceUnavailableError during reload" }
          : {}),
      });
      issueReads[id] = "missing";
    }
    const live: [string, string][] = [
      ["working-a", "in_progress"],
      ["working-b", "in_progress"],
      ["working-c", "in_progress"],
      ["handoff-a", "ready_to_integrate"],
      ["handoff-b", "ready_to_integrate"],
    ];
    for (const [id, status] of live) {
      tracked.set(id, { id, token: "run:1", status: "in_progress", confirmedInProgress: true });
    }

    const harness = pass({
      capacity: 3,
      cards: live.map(([id, status]) => card({ id, status })),
      tracked,
      issueReads,
    });
    const result = await harness.run();

    expect(result.pruned).toHaveLength(34);
    expect(result.tracked.map((entry) => entry.id).sort()).toEqual(live.map(([id]) => id).sort());
    // Absent entries are dropped, never "released": there is no row to clear.
    expect(
      harness.calls.filter((call) => call.method === "factory.write.issue.scheduler"),
    ).toEqual([]);
    // One bounded per-ticket read per vanished entry, and nothing else.
    expect(harness.calls).toHaveLength(34);
  });

  it("drains more than one bounded batch without reporting deferred rows as failures", async () => {
    const tracked = new Map<string, TrackedTicket>();
    const issueReads: Record<string, string> = {};
    for (let index = 0; index < 75; index += 1) {
      const id = `gone-${index}`;
      tracked.set(id, { id, token: "run:1", status: "missing" });
      issueReads[id] = "canonical-missing";
    }
    const harness = pass({ cards: [], tracked, issueReads });

    const first = await harness.run();
    expect(first.pruned).toHaveLength(50);
    expect(first.reconciliationFailures).toBeUndefined();
    expect(first.tracked).toHaveLength(25);

    const second = await harness.run();
    expect(second.pruned).toHaveLength(25);
    expect(second.reconciliationFailures).toBeUndefined();
    expect(second.tracked).toEqual([]);
    expect(harness.calls).toHaveLength(75);
  });

  it("rotates unreadable entries so later missing rows are not starved", async () => {
    const tracked = new Map<string, TrackedTicket>();
    const issueReads: Record<string, string> = {};
    for (let index = 0; index < 50; index += 1) {
      const id = `retry-${index}`;
      tracked.set(id, { id, token: "run:1", status: "missing" });
      issueReads[id] = "error";
    }
    for (let index = 0; index < 50; index += 1) {
      const id = `gone-${index}`;
      tracked.set(id, { id, token: "run:1", status: "missing" });
      issueReads[id] = "canonical-missing";
    }
    const harness = pass({ cards: [], tracked, issueReads });

    const first = await harness.run();
    expect(first.reconciliationFailures).toHaveLength(50);
    expect(first.pruned).toBeUndefined();
    expect(first.tracked.slice(0, 50).map((entry) => entry.id)).toEqual(
      Array.from({ length: 50 }, (_, index) => `gone-${index}`),
    );

    const second = await harness.run();
    expect(second.pruned).toHaveLength(50);
    expect(second.reconciliationFailures).toBeUndefined();
    expect(second.tracked).toHaveLength(50);
  });
});
