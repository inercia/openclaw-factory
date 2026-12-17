import { describe, expect, it } from "vitest";

import {
  availableSlots,
  captureScope,
  decide,
  nextLaunches,
  rankSchedulerCandidates,
  transition,
  type SchedulerCard,
  type SchedulerInput,
} from "../../shared/scheduler.ts";

/**
 * ticket: the coordinator's rules, tested without a Gateway, a clock or a session.
 * Ranking itself is covered in scheduler-ranking.test.ts; these cases prove the
 * coordinator gates, applies capacity and reports the shared ranking's reasons.
 */
function card(overrides: Partial<SchedulerCard> & { id: string }): SchedulerCard {
  return {
    status: "open",
    priority: 2,
    createdAt: 1_000,
    type: "task",
    boardId: "alpha",
    assignee: "writer",
    repository: "/srv/project",
    worktreeMode: "managed",
    ...overrides,
  };
}

const scope = captureScope("alpha");
const config = { capacity: 2 };

function readyFor(cards: readonly SchedulerCard[]): string[] {
  return cards.filter((entry) => entry.status === "open").map((entry) => entry.id);
}

function input(overrides: Partial<SchedulerInput> = {}): SchedulerInput {
  const cards = overrides.cards ?? [];
  return {
    state: "playing",
    scope,
    config,
    cards,
    running: [],
    readyIds: readyFor(cards),
    ...overrides,
  };
}

describe("scope capture", () => {
  it("fixes the board at activation, including the all-boards case", () => {
    expect(captureScope("alpha")).toEqual({ boardFilter: "alpha", allBoards: false });
    expect(captureScope("__all__")).toEqual({ boardFilter: "__all__", allBoards: true });
    expect(captureScope("  ")).toEqual({ boardFilter: "__all__", allBoards: true });
    const captured = captureScope("alpha");
    expect(captured.boardFilter).toBe("alpha");
  });
});

describe("eligibility", () => {
  it("accepts open, ready, assigned work in scope", () => {
    expect(nextLaunches(input({ cards: [card({ id: "a" })] }))).toEqual(["a"]);
  });

  it("refuses epics, blocked, deferred, closed and unassigned tickets", () => {
    expect(
      nextLaunches(
        input({
          cards: [
            card({ id: "epic", type: "epic" }),
            card({ id: "blocked", status: "blocked" }),
            card({ id: "deferred", status: "deferred" }),
            card({ id: "closed", status: "closed" }),
            card({ id: "free", assignee: undefined }),
          ],
        }),
      ),
    ).toEqual([]);
  });

  it("refuses work outside the captured scope or already managed", () => {
    expect(
      nextLaunches(
        input({
          cards: [card({ id: "other", boardId: "beta" })],
        }),
      ),
    ).toEqual([]);
    expect(
      nextLaunches(
        input({
          cards: [card({ id: "managed", managedSessionKey: "s1" })],
        }),
      ),
    ).toEqual([]);
    expect(
      nextLaunches(
        input({
          cards: [card({ id: "running" })],
          running: ["running"],
        }),
      ),
    ).toEqual([]);
    expect(
      nextLaunches(
        input({
          scope: captureScope("__all__"),
          cards: [card({ id: "other", boardId: "beta" })],
        }),
      ),
    ).toEqual(["other"]);
  });

  it("never starts a parent while a child is still open, and selects it after the last child closes", () => {
    const parent = card({ id: "parent" });
    const child = card({ id: "child", parentId: "parent" });
    expect(nextLaunches(input({ cards: [parent, child] }))).toEqual(["child"]);
    expect(
      nextLaunches(
        input({
          cards: [parent, { ...child, status: "closed" }],
        }),
      ),
    ).toEqual(["parent"]);
  });

  it("does not accept an open ticket that is absent from the blocker-aware ready set", () => {
    expect(
      nextLaunches(
        input({ cards: [card({ id: "a" })], readyIds: [] }),
      ),
    ).toEqual([]);
  });
});

describe("ordering and capacity", () => {
  it("orders by priority, then age, then id", () => {
    const launches = nextLaunches(
      input({
        config: { capacity: 10 },
        cards: [
          card({ id: "b", priority: 2, createdAt: 5 }),
          card({ id: "a", priority: 2, createdAt: 5 }),
          card({ id: "old", priority: 2, createdAt: 1 }),
          card({ id: "urgent", priority: 0, createdAt: 9 }),
        ],
      }),
    );
    expect(launches).toEqual(["urgent", "old", "a", "b"]);
  });

  it("never exceeds capacity and never repeats running work", () => {
    const cards = [card({ id: "a" }), card({ id: "b" }), card({ id: "c" })];
    expect(nextLaunches(input({ cards }))).toEqual(["a", "b"]);
    expect(nextLaunches(input({ cards, running: ["a"] }))).toEqual(["b"]);
    expect(nextLaunches(input({ cards, running: ["a"], config: { capacity: 3 } }))).toEqual([
      "b",
      "c",
    ]);
    expect(nextLaunches(input({ cards, running: ["a", "b"] }))).toEqual([]);
  });

  it("treats a broken capacity as zero, not as unlimited", () => {
    expect(availableSlots({ capacity: 0 }, [])).toBe(0);
    expect(availableSlots({ capacity: -3 }, [])).toBe(0);
    expect(availableSlots({ capacity: Number.NaN }, [])).toBe(0);
    expect(availableSlots({ capacity: 2.9 }, [])).toBe(2);
    expect(nextLaunches(input({ cards: [card({ id: "a" })], config: { capacity: 0 } }))).toEqual([]);
  });
});

describe("decisions", () => {
  it("does nothing while idle or paused", () => {
    expect(decide(input({ state: "idle", cards: [card({ id: "a" })] }))).toMatchObject({
      state: "idle",
      launches: [],
    });
    expect(decide(input({ state: "paused", cards: [card({ id: "a" })] }))).toMatchObject({
      state: "paused",
      launches: [],
      paused: true,
    });
  });

  it("reports exhaustion explicitly instead of spinning", () => {
    const empty = decide(input({ cards: [] }));
    expect(empty).toMatchObject({ state: "exhausted", launches: [], exhausted: true });
    expect(decide(input({ state: empty.state, cards: [] })).launches).toEqual([]);
    expect(decide(input({ cards: [card({ id: "c", status: "closed" })] })).state).toBe("exhausted");
  });

  it("waits, without claiming exhaustion, when every slot is busy", () => {
    const decision = decide(
      input({ cards: [card({ id: "a" })], running: ["x", "y"], config: { capacity: 2 } }),
    );
    expect(decision.state).toBe("playing");
    expect(decision.launches).toEqual([]);
    expect(decision.reason).toBe("waiting for a slot");
  });

  it("keeps the last error until the operator plays again", () => {
    const failed = decide(input({ state: "error", failed: { a: "sessions.create failed" } }));
    expect(failed).toMatchObject({ state: "error", error: "sessions.create failed" });
    expect(failed.launches).toEqual([]);
  });

  it("fails closed and reports an unreadable ready set", () => {
    const decision = decide(
      input({
        cards: [card({ id: "a" })],
        readyIds: undefined,
        readyError: "bd ready timed out",
      }),
    );
    expect(decision.state).toBe("error");
    expect(decision.launches).toEqual([]);
    expect(decision.reason).toBe("readiness unavailable: bd ready timed out");
  });

  it("reports the hierarchical reason behind the pick", () => {
    const decision = decide(
      input({
        cards: [
          card({ id: "root" }),
          card({ id: "done", parentId: "root", status: "closed" }),
          card({ id: "pick", parentId: "root" }),
        ],
      }),
    );
    expect(decision.launches).toEqual(["pick"]);
    expect(decision.ranked?.[0]?.reason).toContain("last open child of root");
    expect(decision.reason).toContain("last open child of root");
  });

  it("reports an open epic whose children are all closed as closable, not launchable", () => {
    const decision = decide(
      input({
        cards: [
          card({ id: "epic", type: "epic" }),
          card({ id: "child", parentId: "epic", status: "closed" }),
        ],
      }),
    );
    expect(decision.state).toBe("exhausted");
    expect(decision.closable?.map((entry) => entry.id)).toEqual(["epic"]);
    expect(decision.reason).toContain("close epic");
  });
});

describe("transitions", () => {
  it("captures the scope on play and keeps it on pause", () => {
    const played = transition({ state: "idle", scope: null }, { kind: "play", scope });
    expect(played).toEqual({ state: "playing", scope });
    const paused = transition(played, { kind: "pause" });
    expect(paused).toEqual({ state: "paused", scope });
    expect(transition(paused, { kind: "play", scope: played.scope! })).toMatchObject({
      state: "playing",
    });
  });

  it("records a failure and clears everything on reset", () => {
    expect(
      transition({ state: "playing", scope }, { kind: "failed", reason: "launch failed" }),
    ).toEqual({ state: "error", scope, error: "launch failed" });
    expect(transition({ state: "error", scope }, { kind: "reset" })).toEqual({
      state: "idle",
      scope: null,
    });
  });

  it("lets play recover from exhausted and from error", () => {
    expect(transition({ state: "exhausted", scope }, { kind: "play", scope }).state).toBe("playing");
    expect(transition({ state: "error", scope }, { kind: "play", scope })).toEqual({
      state: "playing",
      scope,
    });
  });
});

describe("shared ranking", () => {
  it("does not select a non-agent assignee when the roster is available", () => {
    const cards = [
      card({ id: "unknown", assignee: "writer-task-20261118" }),
    ];
    const decision = decide(input({ cards, knownAgentIds: ["writer"] }));
    expect(decision).toMatchObject({
      launches: [],
      reason: "unknown: assignee is not a Gateway agent",
    });
    expect(decide(input({ cards, knownAgentIds: null })).launches).toEqual(["unknown"]);
  });

  it("exposes the same choices the decision launches", () => {
    const cards = [card({ id: "a" }), card({ id: "b" })];
    const ranked = rankSchedulerCandidates(input({ cards }));
    expect(ranked.choices.map((choice) => choice.id)).toEqual(["a", "b"]);
    expect(decide(input({ cards })).launches).toEqual(["a", "b"]);
  });
});

describe("concurrent scheduling checkout isolation", () => {
  const direct = (id: string) => card({
    id,
    repository: undefined,
    worktreeMode: undefined,
  });

  it("keeps implicit direct work ineligible regardless of launch limit", () => {
    expect(nextLaunches(input({ cards: [direct("a")], config: { capacity: 1 } }))).toEqual([]);
    expect(nextLaunches(input({ cards: [direct("a")] }))).toEqual([]);
    expect(nextLaunches(input({ cards: [direct("a")], maxLaunches: 1 }))).toEqual([]);
    expect(decide(input({ cards: [direct("a")] })).reason).toContain(
      "no isolated checkout (required for concurrent scheduling)",
    );
  });

  it("follows managed, none and policy inheritance without changing ranking order", () => {
    expect(nextLaunches(input({
      cards: [card({ id: "managed" }), direct("direct")],
      worktreePolicy: "off",
    }))).toEqual(["managed"]);
    expect(nextLaunches(input({
      cards: [card({ id: "none", worktreeMode: "none" })],
      worktreePolicy: "required",
    }))).toEqual([]);
    for (const policy of ["auto", "required"] as const) {
      expect(nextLaunches(input({
        cards: [card({ id: policy, worktreeMode: undefined })],
        worktreePolicy: policy,
      }))).toEqual([policy]);
    }
  });
});
