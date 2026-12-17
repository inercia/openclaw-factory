import { expect, it } from "vitest";
import {
  EPIC_PALETTE,
  ancestorEpicOf,
  epicColor,
  epicColorLookup,
  epicColorOf,
  hashTicketId,
} from "./epic-color.ts";
import { createFactoryCard } from "./test/index-helpers.ts";
import type { FactoryCard } from "./types.ts";

function epic(id: string, overrides: Partial<FactoryCard> = {}): FactoryCard {
  return createFactoryCard({
    id,
    metadata: { tickets: { status: "open", type: "epic", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
    ...overrides,
  });
}

function child(id: string, parentId: string | undefined, type = "task"): FactoryCard {
  return createFactoryCard({
    id,
    metadata: {
      tickets: {
        status: "open",
        type,
        ...(parentId ? { parentId } : {}),
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

function byId(cards: readonly FactoryCard[]): Map<string, FactoryCard> {
  return new Map(cards.map((card) => [card.id, card]));
}

it("hashes a ticket id to a stable palette entry", () => {
  // A fixed expectation: the same ids always map to the same colour, in every
  // session and browser profile. Changing the hash is a visible change.
  expect(hashTicketId("ob-3i5")).toBe(2048750210);
  expect(epicColor("ob-3i5")).toBe("green");
  expect(epicColor("ob-3i5.83")).toBe("orange");
  expect(epicColor("x")).toBe("cyan");
  expect(epicColor("ob-3i5")).toBe(epicColor("ob-3i5"));
});

it("covers the whole host appearance palette", () => {
  const seen = new Set<string>();
  for (let index = 0; index < 200; index += 1) {
    seen.add(epicColor(`ob-seed-${index}`));
  }
  expect([...seen].sort()).toEqual([...EPIC_PALETTE].sort());
});

it("gives an epic and its descendants one colour", () => {
  const cards = [
    epic("ob-root"),
    child("ob-child", "ob-root"),
    child("ob-grandchild", "ob-child"),
  ];
  const map = byId(cards);
  expect(ancestorEpicOf(cards[0]!, map)).toBe("ob-root");
  expect(ancestorEpicOf(cards[1]!, map)).toBe("ob-root");
  expect(ancestorEpicOf(cards[2]!, map)).toBe("ob-root");
  expect(epicColorOf(cards[2]!, map)).toBe(epicColor("ob-root"));
});

it("starts a new colour at a nested epic boundary", () => {
  const cards = [
    epic("ob-outer"),
    child("ob-middle", "ob-outer"),
    // The nested epic hangs under the outer epic in the same tree.
    child("ob-inner", "ob-outer", "epic"),
    child("ob-leaf", "ob-inner"),
  ];
  const map = byId(cards);
  expect(ancestorEpicOf(cards[1]!, map)).toBe("ob-outer");
  expect(ancestorEpicOf(cards[2]!, map)).toBe("ob-inner");
  expect(ancestorEpicOf(cards[3]!, map)).toBe("ob-inner");
  expect(epicColor("ob-inner")).not.toBe(epicColor("ob-outer"));
  expect(epicColorOf(cards[3]!, map)).toBe(epicColor("ob-inner"));
});

it("stays neutral when the parent is absent unless the card is an epic", () => {
  const orphan = child("ob-orphan", "ob-missing");
  const loner = createFactoryCard({ id: "ob-loner" });
  const map = byId([orphan, loner]);
  expect(ancestorEpicOf(orphan, map)).toBeUndefined();
  expect(epicColorOf(loner, map)).toBeUndefined();
  expect(ancestorEpicOf(epic("ob-epic"), map)).toBe("ob-epic");
});

it("ends a cyclic parent chain without inventing an epic", () => {
  const first = child("ob-a", "ob-b");
  const second = child("ob-b", "ob-a");
  const map = byId([first, second]);
  expect(ancestorEpicOf(first, map)).toBeUndefined();
  expect(ancestorEpicOf(second, map)).toBeUndefined();
});

it("bounds a very deep non-epic chain", () => {
  const cards: FactoryCard[] = [];
  for (let index = 0; index < 100; index += 1) {
    cards.push(child(`ob-deep-${index}`, index === 0 ? undefined : `ob-deep-${index - 1}`));
  }
  cards.push(epic("ob-deep-epic"));
  cards[0] = child("ob-deep-0", "ob-deep-epic");
  const map = byId(cards);
  expect(ancestorEpicOf(cards[99]!, map)).toBeUndefined();
});

it("caches one lookup per snapshot and skips it when switched off", () => {
  const cards = [epic("ob-root"), child("ob-child", "ob-root")];
  const first = epicColorLookup(cards, true);
  expect(first?.get("ob-child")).toBe(epicColor("ob-root"));
  // The same snapshot array reuses the computed map instead of walking again.
  expect(epicColorLookup(cards, true)).toBe(first);
  // A replacement snapshot is a new card set and gets its own map.
  const next = [...cards];
  expect(epicColorLookup(next, true)).not.toBe(first);
  // The switch costs nothing beyond the flag check.
  expect(epicColorLookup(cards, false)).toBeNull();
});
