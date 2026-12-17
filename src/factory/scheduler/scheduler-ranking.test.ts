import { describe, expect, it } from "vitest";

import {
  MAX_TREE_DEPTH,
  rankCandidates,
  type RankingInput,
  type RankingRow,
} from "../../shared/scheduler-ranking.ts";

/**
 * ticket: the shared selector's matrix (ob-3i5.75). Every case is a rule from the
 * ticket: leaf over container, depth, sibling completion, ancestor completion,
 * deterministic fallback, and the unsafe shapes must not hang or widen.
 */
function row(overrides: Partial<RankingRow> & { id: string }): RankingRow {
  return {
    status: "open",
    priority: 2,
    createdAt: 1_000,
    type: "task",
    boardId: "alpha",
    assignee: "writer",
    ...overrides,
  };
}

const scope = { boardFilter: "alpha", allBoards: false };

function rank(
  rows: readonly RankingRow[],
  overrides: Partial<RankingInput> = {},
): ReturnType<typeof rankCandidates> {
  return rankCandidates({
    rows,
    scope,
    readiness: {
      kind: "available",
      ids: new Set(rows.filter((entry) => entry.status === "open").map((entry) => entry.id)),
    },
    now: 10_000,
    ...overrides,
  });
}

function picked(rows: readonly RankingRow[]): string[] {
  return rank(rows).choices.map((choice) => choice.id);
}

describe("leaf-first containment", () => {
  it("offers the leaf, never the container, while a child is open", () => {
    const result = rank([
      row({ id: "parent" }),
      row({ id: "child", parentId: "parent" }),
    ]);
    expect(result.choices.map((choice) => choice.id)).toEqual(["child"]);
    expect(result.rejections).toContainEqual({
      id: "parent",
      reason: "container with open children",
    });
  });

  it("turns a parent into a leaf once every child is closed", () => {
    expect(
      picked([
        row({ id: "parent" }),
        row({ id: "one", parentId: "parent", status: "closed" }),
        row({ id: "two", parentId: "parent", status: "closed" }),
      ]),
    ).toEqual(["parent"]);
  });

  it("keeps a parent out of the launch order while a child is in progress", () => {
    expect(
      picked([
        row({ id: "parent" }),
        row({ id: "one", parentId: "parent", status: "in_progress" }),
      ]),
    ).toEqual([]);
  });

  it("prefers deeper leaves over shallower ones", () => {
    const rows = [
      row({ id: "a" }),
      row({ id: "a1", parentId: "a" }),
      row({ id: "b" }),
      row({ id: "b1", parentId: "b" }),
      row({ id: "b2", parentId: "b1" }),
    ];
    expect(picked(rows)).toEqual(["b2", "a1"]);
  });
});

describe("strict P0 tier", () => {
  it("keeps P0 ahead of a deep P1 and retains depth inside one priority", () => {
    const rows = [
      row({ id: "p0", priority: 0 }),
      row({ id: "root", priority: 1 }),
      row({ id: "mid", parentId: "root", priority: 1 }),
      row({ id: "deep", parentId: "mid", priority: 1 }),
      row({ id: "p1-shallow", priority: 1 }),
    ];
    expect(picked(rows)[0]).toBe("p0");
    const withoutP0 = picked(rows.slice(1));
    expect(withoutP0.indexOf("deep")).toBeLessThan(withoutP0.indexOf("p1-shallow"));
  });
});

describe("manual-only metadata", () => {
  it("rejects exact manual-only tickets without changing ordinary candidates", () => {
    const result = rank([
      row({ id: "manual", manualOnly: true }),
      row({ id: "ordinary" }),
      row({ id: "false", manualOnly: false }),
      row({ id: "non-boolean", manualOnly: "true" as never }),
    ]);

    expect(result.choices.map((choice) => choice.id)).toEqual([
      "false",
      "non-boolean",
      "ordinary",
    ]);
    expect(result.rejections).toContainEqual({
      id: "manual",
      reason: "marked manual-only",
    });
  });

  it("does not apply a parent marker to its children", () => {
    const result = rank([
      row({ id: "parent", type: "epic", manualOnly: true }),
      row({ id: "child", parentId: "parent" }),
    ]);

    expect(result.choices.map((choice) => choice.id)).toEqual(["child"]);
  });
});

describe("hierarchical progress", () => {
  it("prefers the last non-closed child over a partially completed level", () => {
    const rows = [
      row({ id: "p" }),
      row({ id: "p1", parentId: "p" }),
      row({ id: "p2", parentId: "p" }),
      row({ id: "q" }),
      row({ id: "q1", parentId: "q", status: "closed" }),
      row({ id: "q2", parentId: "q" }),
    ];
    // q2 is the last open child of q; p1 and p2 still have each other.
    expect(picked(rows)).toEqual(["q2", "p1", "p2"]);
  });

  it("rates a more complete sibling set higher when neither is last", () => {
    const rows = [
      row({ id: "p" }),
      row({ id: "p1", parentId: "p", status: "closed" }),
      row({ id: "p2", parentId: "p", status: "closed" }),
      row({ id: "p3", parentId: "p" }),
      row({ id: "p4", parentId: "p" }),
      row({ id: "q" }),
      row({ id: "q1", parentId: "q", status: "closed" }),
      row({ id: "q2", parentId: "q" }),
      row({ id: "q3", parentId: "q" }),
    ];
    const result = rank(rows);
    expect(result.choices.map((choice) => choice.id)).toEqual(["p3", "p4", "q2", "q3"]);
    expect(result.choices[0]!.siblingCompletion).toBeGreaterThan(
      result.choices.find((choice) => choice.id === "q2")!.siblingCompletion,
    );
  });

  it("uses ancestor completion when leaf, depth and siblings tie", () => {
    // C sits under a nearly complete root; D under an untouched one.
    const rows = [
      row({ id: "r" }),
      row({ id: "r1", parentId: "r", status: "closed" }),
      row({ id: "r2", parentId: "r" }),
      row({ id: "c", parentId: "r2" }),
      row({ id: "s" }),
      row({ id: "s1", parentId: "s" }),
      row({ id: "s2", parentId: "s" }),
      row({ id: "d", parentId: "s1" }),
      row({ id: "s1b", parentId: "s1" }),
    ];
    const result = rank(rows);
    const c = result.choices.find((choice) => choice.id === "c")!;
    const d = result.choices.find((choice) => choice.id === "d")!;
    expect(c.ancestorCompletion).toBeGreaterThan(d.ancestorCompletion);
    expect(result.choices.map((choice) => choice.id).indexOf("c")).toBeLessThan(
      result.choices.map((choice) => choice.id).indexOf("d"),
    );
  });

  it("falls back to priority, age and id deterministically", () => {
    const rows = [
      row({ id: "b", priority: 2, createdAt: 5 }),
      row({ id: "a", priority: 2, createdAt: 5 }),
      row({ id: "old", priority: 2, createdAt: 1 }),
      row({ id: "urgent", priority: 0, createdAt: 9 }),
    ];
    expect(picked(rows)).toEqual(["urgent", "old", "a", "b"]);
    expect(rank([...rows].reverse()).choices.map((choice) => choice.id)).toEqual(
      picked(rows),
    );
  });
});

describe("safe tree shapes", () => {
  it("treats a missing parent as a root", () => {
    expect(picked([row({ id: "orphan", parentId: "gone" })])).toEqual(["orphan"]);
  });

  it("treats a self-parent as a root", () => {
    expect(picked([row({ id: "self", parentId: "self" })])).toEqual(["self"]);
  });

  it("does not hang on a parent cycle", () => {
    const result = rank([
      row({ id: "a", parentId: "b" }),
      row({ id: "b", parentId: "a" }),
    ]);
    expect(result.choices.map((choice) => choice.id).sort()).toEqual(["a", "b"]);
    expect(result.choices.every((choice) => choice.depth === 0)).toBe(true);
  });

  it("allows a child of a closed parent", () => {
    expect(
      picked([
        row({ id: "parent", status: "closed" }),
        row({ id: "child", parentId: "parent" }),
      ]),
    ).toEqual(["child"]);
  });

  it("stops walking beyond the depth bound", () => {
    const deep = Array.from({ length: MAX_TREE_DEPTH + 5 }, (_, index) =>
      row({ id: `n${index}`, parentId: index ? `n${index - 1}` : undefined }),
    );
    const result = rank(deep);
    const last = result.choices.find((choice) => choice.id === `n${MAX_TREE_DEPTH + 4}`);
    expect(last).toBeDefined();
    expect(last!.depth).toBeLessThanOrEqual(MAX_TREE_DEPTH);
  });

  it("keeps a cross-board child out of scope but still counts as an open child", () => {
    const rows = [
      row({ id: "parent", type: "task" }),
      row({ id: "child", parentId: "parent", boardId: "beta" }),
    ];
    expect(rank(rows).choices).toEqual([]);
    expect(rank(rows, { scope: { boardFilter: "__all__", allBoards: true } }).choices.map(
      (choice) => choice.id,
    )).toEqual(["child"]);
  });

  it("excludes nested epics and still ranks their leaf descendants", () => {
    const rows = [
      row({ id: "outer", type: "epic" }),
      row({ id: "inner", type: "epic", parentId: "outer" }),
      row({ id: "leaf", parentId: "inner" }),
    ];
    const result = rank(rows);
    expect(result.choices.map((choice) => choice.id)).toEqual(["leaf"]);
    expect(result.rejections).toContainEqual({ id: "inner", reason: "epic container" });
  });
});

describe("gating", () => {
  it("excludes epics, unassigned, out-of-scope, managed and unknown-agent rows", () => {
    const rows = [
      row({ id: "epic", type: "epic" }),
      row({ id: "free", assignee: undefined }),
      row({ id: "other", boardId: "beta" }),
      row({ id: "managed" }),
      row({ id: "unknown", assignee: "someone-else" }),
      row({ id: "fine" }),
    ];
    const result = rank(rows, {
      excluded: ["managed"],
      knownAgentIds: ["writer"],
    });
    expect(result.choices.map((choice) => choice.id)).toEqual(["fine"]);
    expect(result.rejections).toEqual(
      expect.arrayContaining([
        { id: "epic", reason: "epic container" },
        { id: "free", reason: "unassigned" },
        { id: "other", reason: "outside the captured scope" },
        { id: "managed", reason: "already managed" },
        { id: "unknown", reason: "assignee is not a Gateway agent" },
      ]),
    );
  });

  it("requires membership in the blocker-aware ready set, not just an open status", () => {
    const rows = [row({ id: "blocked" }), row({ id: "ready" })];
    const result = rank(rows, {
      readiness: { kind: "available", ids: new Set(["ready"]) },
    });
    expect(result.choices.map((choice) => choice.id)).toEqual(["ready"]);
    expect(result.rejections).toContainEqual({ id: "blocked", reason: "not ready" });
  });

  it("fails closed when the ready set is unreadable", () => {
    const result = rank([row({ id: "anything" })], {
      readiness: { kind: "unavailable", reason: "bd ready timed out" },
    });
    expect(result.choices).toEqual([]);
    expect(result.readiness).toBe("unavailable");
    expect(result.readinessReason).toBe("bd ready timed out");
  });

  it("reports an open epic whose children are all closed instead of launching it", () => {
    const result = rank([
      row({ id: "epic", type: "epic" }),
      row({ id: "child", parentId: "epic", status: "closed" }),
    ]);
    expect(result.choices).toEqual([]);
    expect(result.closable.map((entry) => entry.id)).toEqual(["epic"]);
  });
});

describe("explanations", () => {
  it("names the depth, last-child and completion signals behind a pick", () => {
    const rows = [
      row({ id: "root" }),
      row({ id: "done", parentId: "root", status: "closed" }),
      row({ id: "pick", parentId: "root" }),
    ];
    const choice = rank(rows).choices[0]!;
    expect(choice.reason).toContain("leaf at depth 1");
    expect(choice.reason).toContain("last open child of root");
    expect(choice.reason).toContain("1/1 siblings closed");
    expect(choice.reason).toContain("ancestors 50% closed");
  });
});

describe("ranking signals", () => {
  const now = Date.parse("2026-11-24T12:00:00Z");

  it("counts transitive blocks edges, ignores parent-child edges and terminates cycles", () => {
    const rows = [
      row({ id: "better" }),
      row({ id: "worse" }),
      row({ id: "a", dependencies: [{ type: "blocks", issueId: "a", dependsOnId: "better" }] }),
      row({ id: "b", dependencies: [{ type: "blocks", issueId: "b", dependsOnId: "a" }] }),
      row({ id: "cycle", dependencies: [{ type: "blocks", issueId: "cycle", dependsOnId: "b" }] }),
      row({ id: "a2", dependencies: [{ type: "blocks", issueId: "better", dependsOnId: "cycle" }] }),
      row({ id: "child", dependencies: [{ type: "parent-child", issueId: "child", dependsOnId: "worse" }] }),
    ];
    const result = rank(rows, { now });
    expect(result.choices.findIndex((choice) => choice.id === "better")).toBeLessThan(
      result.choices.findIndex((choice) => choice.id === "worse"),
    );
    expect(result.choices.find((choice) => choice.id === "better")?.reason).toContain("unblocks 3");
  });

  it("uses recent and current sibling work, but not a sibling closed outside the window", () => {
    const rows = [
      row({ id: "parent-recent" }),
      row({ id: "recent-done", parentId: "parent-recent", status: "closed", closedAt: now - 5 * 3_600_000 }),
      row({ id: "recent", parentId: "parent-recent" }),
      row({ id: "parent-old" }),
      row({ id: "old-done", parentId: "parent-old", status: "closed", closedAt: now - 49 * 3_600_000 }),
      row({ id: "old", parentId: "parent-old" }),
      row({ id: "parent-active" }),
      row({ id: "active-sibling", parentId: "parent-active", status: "in_progress" }),
      row({ id: "active", parentId: "parent-active" }),
    ];
    const choices = rank(rows, { now }).choices.map((choice) => choice.id);
    expect(choices.indexOf("recent")).toBeLessThan(choices.indexOf("old"));
    expect(choices).toContain("active");
    expect(rank(rows, { now }).choices.find((choice) => choice.id === "active")?.reason)
      .toContain("sibling of active-sibling is in_progress");
  });

  it("recognizes a related edge in either direction", () => {
    const rows = [
      row({ id: "candidate" }),
      row({ id: "closed", status: "closed", closedAt: now - 3_600_000,
        dependencies: [{ type: "relates-to", issueId: "closed", dependsOnId: "candidate" }] }),
      row({ id: "plain" }),
    ];
    expect(rank(rows, { now }).choices.map((choice) => choice.id)[0]).toBe("candidate");
    expect(rank([...rows].reverse(), { now }).choices.find((choice) => choice.id === "candidate")?.reason)
      .toContain("related of closed");
  });

  it("caps age and keeps it below one priority level", () => {
    const result = rank([
      row({ id: "p2-old", priority: 2, createdAt: now - 10 * 365 * 24 * 3_600_000 }),
      row({ id: "p1-new", priority: 1, createdAt: now }),
    ], { now });
    expect(result.choices.map((choice) => choice.id)).toEqual(["p1-new", "p2-old"]);
    expect(result.choices.find((choice) => choice.id === "p2-old")?.reason).toContain("age bonus 100");
  });

  it("names priority, unblock, tree, affinity and age signals that contribute", () => {
    const choice = rank([
      row({ id: "parent" }),
      row({ id: "done", parentId: "parent", status: "closed", closedAt: now - 3_600_000 }),
      row({ id: "pick", parentId: "parent", priority: 1, createdAt: now - 100 * 24 * 3_600_000 }),
      row({ id: "dependent", dependencies: [{ type: "blocks", issueId: "dependent", dependsOnId: "pick" }] }),
    ], { now }).choices.find((entry) => entry.id === "pick")!;
    expect(choice.reason).toContain("P1");
    expect(choice.reason).toContain("unblocks 1");
    expect(choice.reason).toContain("last open child of parent");
    expect(choice.reason).toContain("sibling of done closed 1h ago");
    expect(choice.reason).toContain("age bonus 100");
  });

  it("ignores missing and malformed edge and close-time data without throwing", () => {
    const rows = [
      row({ id: "safe" }),
      row({ id: "malformed", closedAt: Number.NaN, dependencies: [null, { type: "blocks" }] as never }),
    ];
    expect(() => rank(rows, { now })).not.toThrow();
    expect(rank(rows, { now }).choices.find((choice) => choice.id === "malformed")?.reason)
      .not.toContain("unblocks");
  });
});

describe("managed repository requirement", () => {
  it("rejects a managed ticket without a repository before launch", () => {
    const result = rank([row({ id: "missing", worktreeMode: "managed" })]);
    expect(result.choices).toEqual([]);
    expect(result.rejections).toContainEqual({ id: "missing", reason: "repository missing" });
  });

  it("accepts a repository or an explicit direct-worktree choice", () => {
    expect(picked([
      row({ id: "configured", repository: "/srv/project", worktreeMode: "managed" }),
      row({ id: "direct", worktreeMode: "none" }),
    ])).toEqual(["configured", "direct"]);
  });

  it("rejects a parked worktree reservation without changing candidate ranking", () => {
    const parked = new Map([["parked", {
      ticketId: "parked",
      worktreeName: "parked",
      ownerKind: "session",
      ownerId: "agent:gone:session",
      reason: "missing owner",
      parkedAt: "2026-11-25T00:00:00.000Z",
    }]]);
    const result = rank([
      row({ id: "parked", repository: "/srv/project", worktreeMode: "managed" }),
      row({ id: "next", createdAt: 2_000, repository: "/srv/project", worktreeMode: "managed" }),
    ], { parked });
    expect(result.choices.map((choice) => choice.id)).toEqual(["next"]);
    expect(result.rejections).toContainEqual({
      id: "parked",
      reason: "managed worktree reservation is parked",
    });
  });

  it("inherits auto and required policy unless the ticket opts out", () => {
    const rows = [row({ id: "implicit" }), row({ id: "direct", worktreeMode: "none" })];
    for (const worktreePolicy of ["auto", "required"] as const) {
      const result = rank(rows, { worktreePolicy });
      expect(result.choices.map((choice) => choice.id)).toEqual(["direct"]);
      expect(result.rejections).toContainEqual({ id: "implicit", reason: "repository missing" });
    }
  });
});

describe("concurrent checkout requirement", () => {
  it("accepts capacity zero or one without an isolated checkout", () => {
    for (const concurrency of [0, 1]) {
      expect(rank([row({ id: `c${concurrency}` })], { concurrency }).choices).toHaveLength(1);
    }
  });

  it("uses the shared managed intent and policy matrix at higher concurrency", () => {
    const cases = [
      { mode: undefined, policy: "off", expected: false },
      { mode: "none", policy: "off", expected: false },
      { mode: "none", policy: "auto", expected: false },
      { mode: undefined, policy: "auto", expected: true },
      { mode: "managed", policy: "off", expected: true },
      { mode: "managed", policy: "required", expected: true },
      { mode: undefined, policy: "required", expected: true },
    ] as const;

    for (const [index, test] of cases.entries()) {
      const result = rank([
        row({
          id: `case-${index}`,
          repository: "/srv/project",
          worktreeMode: test.mode,
        }),
      ], {
        concurrency: 2,
        worktreePolicy: test.policy,
      });
      expect(result.choices).toHaveLength(test.expected ? 1 : 0);
      expect(result.rejections.some((entry) =>
        entry.reason === "no isolated checkout (required for concurrent scheduling)"
      )).toBe(!test.expected);
    }
  });
});

describe("no-checkout isolated selection", () => {
  const noCheckout = (id: string, overrides: Partial<RankingRow> = {}) => row({
    id,
    integrationOverride: "none",
    hasCodeEvidence: false,
    ...overrides,
  });

  it.each(["off", "auto", "required"] as const)(
    "selects a classified non-code ticket under %s policy",
    (worktreePolicy) => {
      const result = rank([noCheckout("spike")], {
        selectionMode: "isolated",
        worktreePolicy,
      });
      expect(result.choices.map((choice) => choice.id)).toEqual(["spike"]);
    },
  );

  it("keeps one no-checkout slot while filling normal capacity with managed work", () => {
    const result = rank([
      noCheckout("one"),
      noCheckout("two", { createdAt: 2_000 }),
      row({ id: "managed", createdAt: 3_000, repository: "/repo", worktreeMode: "managed" }),
    ], {
      selectionMode: "isolated",
      concurrency: 3,
      noCheckoutMaxConcurrent: 1,
    });
    expect(result.choices.map((choice) => choice.id)).toEqual(["one", "managed"]);
    expect(result.rejections).toContainEqual({
      id: "two",
      reason: "no-checkout capacity reached",
    });
  });

  it("uses explicit rejection reasons and keeps exclusive-direct checkout-only", () => {
    const result = rank([
      noCheckout("legacy", { worktree: "/old" }),
      noCheckout("managed-intent", { worktreeMode: "managed" }),
      noCheckout("evidence", { hasCodeEvidence: true }),
      row({ id: "conflict", integrationOverride: "none", requirementError: "bad", hasCodeEvidence: false }),
      row({ id: "missing", repository: undefined, worktreeMode: "managed" }),
    ], { selectionMode: "isolated" });
    expect(Object.fromEntries(result.rejections.map((entry) => [entry.id, entry.reason])))
      .toMatchObject({
        legacy: "legacy checkout metadata",
        "managed-intent": "managed worktree requires repository",
        evidence: "code evidence present",
        conflict: "delivery requirement conflict",
        missing: "repository missing",
      });

    const direct = rank([noCheckout("spike")], { selectionMode: "exclusive-direct" });
    expect(direct.choices).toEqual([]);
  });

  it("reports cap exhaustion at zero", () => {
    const result = rank([noCheckout("spike")], {
      selectionMode: "isolated",
      noCheckoutMaxConcurrent: 0,
    });
    expect(result.rejections).toContainEqual({
      id: "spike",
      reason: "no-checkout capacity reached",
    });
  });

  it("fails closed when a repository-less row lacks decoded evidence state", () => {
    const result = rank([row({ id: "unknown", integrationOverride: "none" })], {
      selectionMode: "isolated",
    });
    expect(result.choices).toEqual([]);
    expect(result.rejections).toContainEqual({ id: "unknown", reason: "code evidence present" });
  });
});
