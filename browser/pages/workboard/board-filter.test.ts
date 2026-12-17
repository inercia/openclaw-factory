import { describe, expect, it } from "vitest";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryBoardSummary, FactoryCard } from "../../lib/workboard/types.ts";
import {
  buildBoardFilterOptions,
  matchesBoardFilter,
  FACTORY_ALL_BOARDS_FILTER,
} from "./board-filter.ts";

function card(boardId?: string): FactoryCard {
  return createFactoryCard({
    id: boardId ?? "default-card",
    title: boardId ?? "Default card",
    position: 1,
    ...(boardId ? { metadata: { automation: { boardId } } } : {}),
  });
}

function board(overrides: Partial<FactoryBoardSummary> & Pick<FactoryBoardSummary, "id">) {
  return {
    total: 0,
    active: 0,
    archived: 0,
    byStatus: {},
    ...overrides,
  } satisfies FactoryBoardSummary;
}

describe("Factory board filter", () => {
  it.each([true, false])("keeps board identities, complete=%s", (cardsComplete) => {
    const options = buildBoardFilterOptions(
      [
        board({ id: "archive", name: "Old work", archivedAt: 9 }),
        board({ id: "ops", name: "Operations", total: 99, active: 99 }),
        board({ id: "default", total: 99, active: 99 }),
        board({ id: "ops", name: "Duplicate" }),
      ],
      [
        card(),
        card("ops"),
        { ...card("ops"), id: "ops-2" },
        {
          ...card("ops"),
          id: "ops-archived",
          metadata: { automation: { boardId: "ops" }, archivedAt: 9 },
        },
      ],
      cardsComplete,
    );
    expect(options.map((option) => option.value)).toEqual([
      FACTORY_ALL_BOARDS_FILTER,
      "default",
      "archive",
      "ops",
    ]);
    expect(options[1]?.label).toBe("Default board");
    expect(options[2]).toMatchObject({
      label: "Old work (archive)",
      description: "Archived · 0 active · 0 total",
    });
    expect(options[3]).toMatchObject({
      label: "Operations (ops)",
      description: cardsComplete ? "2 active · 3 total" : "99 active · 99 total",
    });
  });

  it("disambiguates a custom name for the default board", () => {
    const options = buildBoardFilterOptions(
      [board({ id: "default", name: "Operations" }), board({ id: "operations" })],
      [],
    );

    expect(options.map((option) => option.label)).toEqual([
      "All boards",
      "Operations (default)",
      "operations",
    ]);
  });

  it("maps cards without an explicit board to default", () => {
    expect(matchesBoardFilter(card(), "default")).toBe(true);
    expect(matchesBoardFilter(card("ops"), "default")).toBe(false);
    expect(matchesBoardFilter(card("ops"), "ops")).toBe(true);
    expect(matchesBoardFilter(card("ops"), FACTORY_ALL_BOARDS_FILTER)).toBe(true);
  });

  it("filters qualified native board ids without merging stores", () => {
    const alpha = createFactoryCard({
      id: "alpha/one",
      metadata: { tickets: { status: "open", type: "task", boardId: "alpha/shared", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
    });
    const beta = createFactoryCard({
      id: "beta/two",
      metadata: { tickets: { status: "open", type: "task", boardId: "beta/shared", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
    });

    expect(matchesBoardFilter(alpha, "alpha/shared")).toBe(true);
    expect(matchesBoardFilter(beta, "alpha/shared")).toBe(false);
  });
});
