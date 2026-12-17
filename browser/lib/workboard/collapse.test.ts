import { describe, expect, it } from "vitest";
import { getFactoryState } from "./runtime.ts";
import {
  applyFactoryEpicCollapse,
  factoryCollapseScope,
  factoryEpicCollapsed,
  factoryParentId,
  collapsedEpicIdsFor,
  defaultCollapsedClosedEpicIds,
  expandedEpicIdsFor,
  indexFactoryCollapse,
  pruneFactorySelectionForCollapse,
  setFactoryEpicCollapsed,
  toggleFactoryEpicCollapsed,
} from "./collapse.ts";
import { createFactoryCard } from "./test/index-helpers.ts";
import type { FactoryCard, FactoryStatus, FactoryUiState } from "./types.ts";

function factoryMeta(options: { type?: string; parentId?: string } = {}) {
  return {
    tickets: {
      status: "open",
      type: options.type ?? "task",
      ...(options.parentId ? { parentId: options.parentId } : {}),
      dependencyCount: 0,
      dependentCount: 0,
      commentCount: 0,
    },
  };
}

function epic(
  id: string,
  options: { parentId?: string; status?: FactoryStatus } = {},
): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
    status: options.status ?? "open",
    metadata: factoryMeta({ type: "epic", ...options }),
  });
}

function child(
  id: string,
  parentId: string,
  options: { status?: FactoryStatus; type?: string } = {},
): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
    status: options.status ?? "open",
    metadata: factoryMeta({ type: options.type ?? "task", parentId }),
  });
}

function index(
  loaded: FactoryCard[],
  presented: FactoryCard[],
  collapsed: string[],
) {
  return indexFactoryCollapse({ loaded, presented, collapsed: new Set(collapsed) });
}

function stateWith(workspaceId: string, boardFilter: string): FactoryUiState {
  const state = getFactoryState({});
  state.workspaceId = workspaceId;
  state.boardFilter = boardFilter;
  return state;
}

describe("factory collapse index", () => {
  it("hides and restores a whole subtree while the epic stays visible", () => {
    const outer = epic("outer");
    const inner = epic("inner", { parentId: "outer" });
    const leaf = child("leaf", "inner");
    const cards = [outer, inner, leaf];

    const collapsed = index(cards, cards, ["outer"]);
    expect([...collapsed.hiddenIds].sort()).toEqual(["inner", "leaf"]);
    expect(collapsed.hiddenIds.has("outer")).toBe(false);
    expect(collapsed.descendantCounts.get("outer")).toBe(2);
    expect(collapsed.descendantCounts.get("inner")).toBe(1);

    const expanded = index(cards, cards, []);
    expect(expanded.hiddenIds.size).toBe(0);
  });

  it("keeps descendants that sit in another status column visible", () => {
    const outer = epic("outer");
    const done = child("done", "outer", { status: "closed" });
    const collapsed = index([outer, done], [outer, done], ["outer"]);
    expect(collapsed.hiddenIds.has("done")).toBe(false);
    expect(collapsed.descendantCounts.has("outer")).toBe(false);
  });

  it("keeps nested collapse states when an ancestor expands", () => {
    const outer = epic("outer");
    const inner = epic("inner", { parentId: "outer" });
    const leaf = child("leaf", "inner");
    const cards = [outer, inner, leaf];

    const both = index(cards, cards, ["outer", "inner"]);
    expect(both.hiddenIds.has("leaf")).toBe(true);

    // Expanding the ancestor leaves the nested epic collapsed.
    const innerOnly = index(cards, cards, ["inner"]);
    expect(innerOnly.hiddenIds.has("inner")).toBe(false);
    expect(innerOnly.hiddenIds.has("leaf")).toBe(true);

    // Independent epics are unaffected by each other.
    const sibling = epic("sibling");
    const siblingLeaf = child("sibling-leaf", "sibling");
    const independent = index([...cards, sibling, siblingLeaf], [...cards, sibling, siblingLeaf], [
      "inner",
    ]);
    expect(independent.hiddenIds.has("sibling-leaf")).toBe(false);
  });

  it("does not hide children of an epic the presentation filters removed", () => {
    const outer = epic("outer");
    const leaf = child("leaf", "outer");
    const collapsed = index([outer, leaf], [leaf], ["outer"]);
    expect(collapsed.hiddenIds.size).toBe(0);
  });

  it("walks loaded ancestors through a filtered-out intermediate node", () => {
    const outer = epic("outer");
    const middle = child("middle", "outer");
    const leaf = child("leaf", "middle");
    const collapsed = index([outer, middle, leaf], [outer, leaf], ["outer"]);
    expect(collapsed.hiddenIds.has("leaf")).toBe(true);
    expect(collapsed.descendantCounts.get("outer")).toBe(1);
  });

  it("counts only presented descendants so cross-board children offer no toggle", () => {
    const outer = epic("outer");
    const here = child("here", "outer");
    const elsewhere = child("elsewhere", "outer");
    const collapsed = index([outer, here, elsewhere], [outer, here], []);
    expect(collapsed.descendantCounts.get("outer")).toBe(1);
  });

  it("terminates on missing parents, self-parenting and cycles", () => {
    const missing = child("missing", "ghost");
    const self = createFactoryCard({
      id: "self",
      metadata: factoryMeta({ type: "epic", parentId: "self" }),
    });
    expect(factoryParentId(self)).toBeUndefined();

    const a = epic("a", { parentId: "b" });
    const b = epic("b", { parentId: "a" });
    const cycle = index([a, b, missing], [a, b, missing], ["a"]);
    expect(cycle.hiddenIds.has("b")).toBe(true);
    // The collapsed epic itself is not hidden by the cycle it closes.
    expect(cycle.hiddenIds.has("a")).toBe(false);
    expect(cycle.hiddenIds.has("missing")).toBe(false);
  });

  it("ignores a self-parent that is not a native epic", () => {
    const task = createFactoryCard({ id: "task", metadata: factoryMeta({ parentId: "task" }) });
    expect(factoryParentId(task)).toBeUndefined();
  });
});

describe("reduced closed column collapse default", () => {
  it("names finished epics whose presented descendants are all closed", () => {
    const done = epic("done", { status: "closed" });
    const doneChild = child("done-child", "done", { status: "closed" });
    const doneLeaf = child("done-leaf", "done-child", { status: "closed" });
    const live = epic("live", { status: "closed" });
    const liveChild = child("live-child", "live");
    const openEpic = epic("open-epic");
    const openChild = child("open-child", "open-epic");
    const cards = [done, doneChild, doneLeaf, live, liveChild, openEpic, openChild];

    expect([...defaultCollapsedClosedEpicIds({ loaded: cards, presented: cards })]).toEqual([
      "done",
    ]);
    // An explicit expansion wins over the default.
    expect(
      defaultCollapsedClosedEpicIds({
        loaded: cards,
        presented: cards,
        expanded: new Set(["done"]),
      }).size,
    ).toBe(0);
    // A filtered-out epic cannot be collapsed from this view.
    expect(
      defaultCollapsedClosedEpicIds({
        loaded: cards,
        presented: [doneChild, doneLeaf],
      }).size,
    ).toBe(0);
  });

  it("hides the defaulted subtrees and still exposes the toggle count", () => {
    const done = epic("done", { status: "closed" });
    const doneChild = child("done-child", "done", { status: "closed" });
    const doneLeaf = child("done-leaf", "done-child", { status: "closed" });
    const cards = [done, doneChild, doneLeaf];

    const collapsed = indexFactoryCollapse({
      loaded: cards,
      presented: cards,
      collapsed: new Set(),
      defaultCollapsed: new Set(["done"]),
    });
    expect([...collapsed.hiddenIds].sort()).toEqual(["done-child", "done-leaf"]);
    expect([...collapsed.defaultCollapsedIds]).toEqual(["done"]);
    expect([...collapsed.collapsedIds]).toEqual(["done"]);
    expect(collapsed.descendantCounts.get("done")).toBe(2);
  });

  it("keeps an explicit expansion over the default and records where it ends", () => {
    const state = stateWith("ws", "board");
    expect(factoryEpicCollapsed(state, "epic", true)).toBe(true);

    expect(toggleFactoryEpicCollapsed(state, "epic", { defaultCollapsed: true })).toBe(false);
    expect(expandedEpicIdsFor(state).has("epic")).toBe(true);
    expect(factoryEpicCollapsed(state, "epic", true)).toBe(false);

    expect(toggleFactoryEpicCollapsed(state, "epic", { defaultCollapsed: true })).toBe(true);
    expect(collapsedEpicIdsFor(state).has("epic")).toBe(true);
    expect(expandedEpicIdsFor(state).has("epic")).toBe(false);
    expect(factoryEpicCollapsed(state, "epic", false)).toBe(true);
  });

  it("drops the explicit expansions when the board changes", () => {
    const state = stateWith("ws", "board-a");
    toggleFactoryEpicCollapsed(state, "epic", { defaultCollapsed: true });
    expect(expandedEpicIdsFor(state).has("epic")).toBe(true);
    state.boardFilter = "board-b";
    expect(expandedEpicIdsFor(state).size).toBe(0);
  });
});

describe("factory collapse state", () => {
  it("installs restored choices only for the current store and board", () => {
    const state = stateWith("ws", "board-a");
    setFactoryEpicCollapsed(state, "old", true);
    state.boardFilter = "board-b";
    applyFactoryEpicCollapse(state, {
      collapsed: ["collapsed"],
      expanded: ["expanded"],
    });

    expect([...collapsedEpicIdsFor(state)]).toEqual(["collapsed"]);
    expect([...expandedEpicIdsFor(state)]).toEqual(["expanded"]);
    expect(state.collapsedEpicScope).toBe(factoryCollapseScope(state));
    state.boardFilter = "board-a";
    expect(collapsedEpicIdsFor(state).size).toBe(0);
    expect(expandedEpicIdsFor(state).size).toBe(0);
  });

  it("toggles one epic inside the current store and board", () => {
    const state = stateWith("ws", "board-a");
    expect(toggleFactoryEpicCollapsed(state, "epic")).toBe(true);
    expect(collapsedEpicIdsFor(state).has("epic")).toBe(true);
    expect(toggleFactoryEpicCollapsed(state, "epic")).toBe(false);
    expect(collapsedEpicIdsFor(state).has("epic")).toBe(false);
  });

  it("starts expanded in another board and does not leak the previous set", () => {
    const state = stateWith("ws", "board-a");
    setFactoryEpicCollapsed(state, "epic", true);
    expect(collapsedEpicIdsFor(state).has("epic")).toBe(true);

    state.boardFilter = "board-b";
    expect(collapsedEpicIdsFor(state).size).toBe(0);
    setFactoryEpicCollapsed(state, "other", true);
    expect([...state.collapsedEpicIds]).toEqual(["other"]);
    expect(state.collapsedEpicScope).toBe(factoryCollapseScope(state));
  });

  it("starts expanded in another store", () => {
    const state = stateWith("ws-a", "board");
    setFactoryEpicCollapsed(state, "epic", true);
    state.workspaceId = "ws-b";
    expect(collapsedEpicIdsFor(state).size).toBe(0);
  });

  it("drops hidden cards from the current selection", () => {
    const state = stateWith("ws", "board");
    const outer = epic("outer");
    const leaf = child("leaf", "outer");
    state.cards = [outer, leaf];
    state.selectedCardIds = new Set(["leaf"]);
    setFactoryEpicCollapsed(state, "outer", true);
    pruneFactorySelectionForCollapse(state);
    expect(state.selectedCardIds.size).toBe(0);
  });
});
