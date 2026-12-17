import { describe, expect, it, vi } from "vitest";

import {
  cleanupCandidates,
  cleanupScopeLabel,
  cleanupTargets,
  danglingDependencyEdges,
  planCleanup,
  runCleanup,
  ALL_BOARDS,
} from "./cleanup-scope.ts";

/**
 * ticket: cleanup deletes completed factory, and its scope is the board — never
 * what a transient filter happens to show (ob-3i5.25).
 */
const cards = [
  { id: "done-a", status: "closed", updatedAt: 10, type: "task", boardId: "alpha" },
  { id: "done-b", status: "closed", updatedAt: 11, type: "bug", boardId: "beta" },
  { id: "open-a", status: "open", updatedAt: 12, type: "task", boardId: "alpha" },
  { id: "epic-a", status: "closed", updatedAt: 13, type: "epic", boardId: "alpha" },
  { id: "gone-a", status: "closed", updatedAt: 14, type: "task", boardId: "alpha", archived: true },
];

describe("cleanup scope", () => {
  it("takes closed work in the selected board only", () => {
    expect(cleanupCandidates(cards, "alpha").map((card) => card.id)).toEqual(["done-a", "epic-a"]);
    expect(cleanupCandidates(cards, "beta").map((card) => card.id)).toEqual(["done-b"]);
  });

  it("takes every board when the board filter means all of them", () => {
    expect(cleanupCandidates(cards, ALL_BOARDS).map((card) => card.id)).toEqual([
      "done-a",
      "done-b",
      "epic-a",
    ]);
  });

  it("takes closed epics but never an archived ticket", () => {
    const ids = cleanupCandidates(cards, ALL_BOARDS).map((card) => card.id);
    expect(ids).toContain("epic-a");
    expect(ids).not.toContain("gone-a");
  });

  it("says the scope in words the reader can check", () => {
    expect(cleanupScopeLabel(ALL_BOARDS, () => "x")).toBe("every board");
    expect(cleanupScopeLabel("alpha", () => "Alpha board")).toBe('the board "Alpha board"');
    expect(cleanupScopeLabel("", () => "x")).toBe("every board");
  });

  it("carries the rendered state as the guard for each deletion", () => {
    expect(cleanupTargets(cards, "alpha")).toEqual([
      { id: "done-a", expectedUpdatedAt: 10 },
      { id: "epic-a", expectedUpdatedAt: 13 },
    ]);
  });
});

describe("cleanup run", () => {
  it("deletes each target and reports the ones that failed", async () => {
    const remove = vi.fn(async (target: { id: string }) => {
      if (target.id === "b") throw new Error("the ticket changed");
      return { deleted: true };
    });
    const outcome = await runCleanup(
      [
        { id: "a", expectedUpdatedAt: 1 },
        { id: "b", expectedUpdatedAt: 2 },
        { id: "c", expectedUpdatedAt: 3 },
      ],
      remove,
    );
    expect(outcome.deleted).toBe(2);
    expect(outcome.failed).toEqual([{ id: "b", reason: "the ticket changed" }]);
    // Sequential and complete: nothing is skipped after a failure.
    expect(remove).toHaveBeenCalledTimes(3);
  });

  it("stops before the next deletion and reports what it left", async () => {
    const remove = vi.fn(async () => ({ deleted: true }));
    const outcome = await runCleanup(
      [
        { id: "a", expectedUpdatedAt: 1 },
        { id: "b", expectedUpdatedAt: 2 },
        { id: "c", expectedUpdatedAt: 3 },
      ],
      remove,
      { halt: () => (remove.mock.calls.length >= 1 ? "the store changed" : null) },
    );
    expect(outcome.deleted).toBe(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(outcome.halted).toEqual({
      reason: "the store changed",
      remaining: ["b", "c"],
    });
  });

  it("does nothing, and says so, when the set is empty", async () => {
    const remove = vi.fn();
    expect(await runCleanup([], remove)).toEqual({ deleted: 0, failed: [] });
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("cleanup and open epics", () => {
  /**
   * ticket: a purge of five closed children of an open epic left dangling
   * edges. A closed child only leaves the board with its whole family.
   */
  const family = [
    { id: "epic-open", status: "open", updatedAt: 1, type: "epic", boardId: "b" },
    { id: "child-closed", status: "closed", updatedAt: 2, type: "task", boardId: "b", parentId: "epic-open" },
    { id: "child-open", status: "open", updatedAt: 3, type: "task", boardId: "b", parentId: "epic-open" },
    { id: "epic-closed", status: "closed", updatedAt: 4, type: "epic", boardId: "b" },
    { id: "grandchild-closed", status: "closed", updatedAt: 5, type: "task", boardId: "b", parentId: "epic-closed" },
    { id: "orphan-closed", status: "closed", updatedAt: 6, type: "task", boardId: "b" },
  ];

  it("skips a closed child of an open epic and names the blocking ancestor", () => {
    const plan = planCleanup(family, "b");
    expect(plan.targets.map((target) => target.id)).toEqual([
      "epic-closed",
      "grandchild-closed",
      "orphan-closed",
    ]);
    expect(plan.skippedOpenAncestor).toEqual([
      { id: "child-closed", ancestorId: "epic-open", ancestorStatus: "open" },
    ]);
  });

  it("walks the whole chain, not just the direct parent", () => {
    const cards = [
      { id: "top-open", status: "open", updatedAt: 1, boardId: "b" },
      { id: "middle-closed", status: "closed", updatedAt: 2, boardId: "b", parentId: "top-open" },
      { id: "leaf-closed", status: "closed", updatedAt: 3, boardId: "b", parentId: "middle-closed" },
    ];
    expect(planCleanup(cards, "b").skippedOpenAncestor).toEqual([
      { id: "middle-closed", ancestorId: "top-open", ancestorStatus: "open" },
      { id: "leaf-closed", ancestorId: "top-open", ancestorStatus: "open" },
    ]);
    expect(planCleanup(cards, "b").targets).toEqual([]);
  });

  it("keeps a child whose ancestor is not in the snapshot instead of guessing", () => {
    const cards = [
      { id: "child-closed", status: "closed", updatedAt: 2, boardId: "b", parentId: "not-loaded" },
    ];
    const plan = planCleanup(cards, "b");
    expect(plan.targets).toEqual([]);
    expect(plan.skippedOpenAncestor).toEqual([
      { id: "child-closed", ancestorId: "not-loaded", ancestorStatus: null },
    ]);
  });

  it("deletes open-epic children only with the explicit opt-in", () => {
    const plan = planCleanup(family, "b", { includeOpenEpicChildren: true });
    expect(plan.targets.map((target) => target.id)).toEqual([
      "child-closed",
      "epic-closed",
      "grandchild-closed",
      "orphan-closed",
    ]);
    expect(plan.skippedOpenAncestor).toEqual([]);
  });

  it("reports dependency edges that still point at a deleted ticket", () => {
    const edgeCards = [
      {
        id: "survivor",
        dependencies: [
          { issueId: "survivor", dependsOnId: "purged", type: "blocks" },
          { issueId: "survivor", dependsOnId: "alive", type: "blocks" },
        ],
      },
      { id: "alive", dependencies: [{ issueId: "alive", dependsOnId: "purged", type: "blocks" }] },
      { id: "purged" },
    ];
    expect(danglingDependencyEdges(edgeCards, ["purged"])).toEqual([
      { issueId: "survivor", dependsOnId: "purged", type: "blocks" },
      { issueId: "alive", dependsOnId: "purged", type: "blocks" },
    ]);
    // The edge owned by a deleted ticket left with it; surviving edges remain.
    expect(danglingDependencyEdges(edgeCards, ["purged", "alive"])).toEqual([
      { issueId: "survivor", dependsOnId: "purged", type: "blocks" },
      { issueId: "survivor", dependsOnId: "alive", type: "blocks" },
    ]);
  });
});

