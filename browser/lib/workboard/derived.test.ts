import { expect, it } from "vitest";
import { FACTORY_ALL_BOARDS_FILTER } from "./board-filter.ts";
import {
  countFactoryClosedCards,
  FACTORY_REDUCED_CLOSED_CARDS_THRESHOLD,
  groupFactoryCardsByStatus,
  MAX_FACTORY_NESTING_DEPTH,
  orderFactoryCardsByHierarchy,
  readFactoryCardNesting,
  reduceFactoryClosedCards,
} from "./derived.ts";
import { createFactoryCard } from "./test/index-helpers.ts";
import type { FactoryBoardSummary, FactoryCard, FactoryStatus } from "./types.ts";

function card(id: string, status: FactoryStatus, parentId?: string): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
    status,
    metadata: {
      tickets: {
        status,
        type: parentId ? "task" : "epic",
        parentId,
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

it("keeps roots in snapshot order and places descendants immediately after their parent", () => {
  const cards = [
    card("child-2", "open", "epic"),
    card("other", "open"),
    card("epic", "open"),
    card("child-1", "open", "epic"),
    card("grandchild", "open", "child-1"),
  ];
  expect(orderFactoryCardsByHierarchy(cards).map((entry) => entry.id)).toEqual([
    "other",
    "epic",
    "child-2",
    "child-1",
    "grandchild",
  ]);
});

it("leaves cards with an absent parent at the root", () => {
  const cards = [card("orphan", "open", "missing"), card("root", "open")];
  expect(orderFactoryCardsByHierarchy(cards).map((entry) => entry.id)).toEqual([
    "orphan",
    "root",
  ]);
  const nesting = readFactoryCardNesting(cards);
  expect(nesting.get("orphan")).toEqual({
    depth: 0,
    parentId: null,
    crossColumnParentId: null,
  });
});

it("breaks parent cycles once in snapshot order", () => {
  const cards = [card("a", "open", "b"), card("b", "open", "a"), card("c", "open", "a")];
  const ordered = orderFactoryCardsByHierarchy(cards);
  expect(ordered.map((entry) => entry.id)).toEqual(["a", "b", "c"]);
  const nesting = readFactoryCardNesting(ordered);
  expect(nesting.get("a")?.depth).toBe(0);
  expect(nesting.get("b")?.depth).toBe(1);
  expect(nesting.get("c")?.depth).toBe(1);
});

it("treats self-parenting as a flat root", () => {
  const cards = [card("self", "open", "self"), card("child", "open", "self")];
  expect(orderFactoryCardsByHierarchy(cards).map((entry) => entry.id)).toEqual(["self", "child"]);
  const nesting = readFactoryCardNesting(orderFactoryCardsByHierarchy(cards));
  expect(nesting.get("self")).toEqual({
    depth: 0,
    parentId: null,
    crossColumnParentId: null,
  });
  expect(nesting.get("child")?.depth).toBe(1);
});

it("caps the rendered depth without dropping deeper descendants", () => {
  const cards: FactoryCard[] = [];
  for (let index = 0; index <= MAX_FACTORY_NESTING_DEPTH + 2; index += 1) {
    cards.push(card(`level-${index}`, "open", index ? `level-${index - 1}` : undefined));
  }
  const ordered = orderFactoryCardsByHierarchy(cards);
  expect(ordered).toHaveLength(cards.length);
  const nesting = readFactoryCardNesting(ordered);
  expect(nesting.get(`level-${MAX_FACTORY_NESTING_DEPTH}`)?.depth).toBe(MAX_FACTORY_NESTING_DEPTH);
  expect(nesting.get(`level-${MAX_FACTORY_NESTING_DEPTH + 2}`)?.depth).toBe(
    MAX_FACTORY_NESTING_DEPTH,
  );
});

it("marks a parent that is visible in another column and does not indent it", () => {
  const epic = card("epic", "open");
  const child = card("child", "in_progress", "epic");
  const nesting = readFactoryCardNesting([child], [epic, child]);
  expect(nesting.get("child")).toEqual({
    depth: 0,
    parentId: null,
    crossColumnParentId: "epic",
  });
});

it("does not mark a parent that is absent from the visible board", () => {
  const child = card("child", "in_progress", "filtered-out");
  const nesting = readFactoryCardNesting([child], [child]);
  expect(nesting.get("child")?.crossColumnParentId).toBeNull();
});

it("orders each grouped column independently", () => {
  const cards = [
    card("open-child", "open", "open-epic"),
    card("done-root", "closed"),
    card("open-epic", "open"),
  ];
  const groups = groupFactoryCardsByStatus(cards, ["open", "in_progress", "closed"]);
  expect(groups.get("open")?.map((entry) => entry.id)).toEqual(["open-epic", "open-child"]);
  expect(groups.get("closed")?.map((entry) => entry.id)).toEqual(["done-root"]);
  expect(groups.get("in_progress")).toEqual([]);
});

function closedCard(id: string, boardId?: string): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
    status: "closed",
    metadata: {
      tickets: {
        status: "closed",
        type: "task",
        ...(boardId ? { boardId } : {}),
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

function boardSummary(id: string, closed: number): FactoryBoardSummary {
  return { id, total: closed, active: 0, archived: 0, byStatus: { closed } };
}

it("counts closed tickets of the active board from its summary", () => {
  const boards = [boardSummary("alpha", 11), boardSummary("beta", 3)];
  expect(
    countFactoryClosedCards({ boards, cards: [], boardFilter: "alpha" }),
  ).toBe(11);
});

it("sums the board summaries when every board is selected", () => {
  const boards = [boardSummary("alpha", 11), boardSummary("beta", 3)];
  expect(
    countFactoryClosedCards({ boards, cards: [], boardFilter: FACTORY_ALL_BOARDS_FILTER }),
  ).toBe(14);
});

it("falls back to the loaded snapshot when a board has no summary", () => {
  const cards = [closedCard("a", "alpha"), closedCard("b", "alpha"), closedCard("c", "beta")];
  expect(countFactoryClosedCards({ boards: [], cards, boardFilter: "alpha" })).toBe(2);
  expect(
    countFactoryClosedCards({ boards: [], cards, boardFilter: FACTORY_ALL_BOARDS_FILTER }),
  ).toBe(3);
});

it("keeps the full card at ten closed tickets and reduces at eleven", () => {
  expect(FACTORY_REDUCED_CLOSED_CARDS_THRESHOLD).toBe(10);
  expect(
    reduceFactoryClosedCards({
      boards: [boardSummary("alpha", 10)],
      cards: [],
      boardFilter: "alpha",
    }),
  ).toBe(false);
  expect(
    reduceFactoryClosedCards({
      boards: [boardSummary("alpha", 11)],
      cards: [],
      boardFilter: "alpha",
    }),
  ).toBe(true);
});
