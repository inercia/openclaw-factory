import "../../test/dom.setup.ts";
import { afterEach, expect, it, vi } from "vitest";
import { flush } from "solid-js";
import { EPIC_PALETTE, epicColor, epicColorLookup } from "../../lib/workboard/epic-color.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { createFactoryView } from "./view.test-support.ts";

vi.mock("../../lib/workboard/epic-color.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/workboard/epic-color.ts")>();
  return { ...actual, epicColorLookup: vi.fn(actual.epicColorLookup) };
});

function card(id: string, type: string, parentId?: string): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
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

function mount(cards: FactoryCard[]) {
  const view = createFactoryView();
  view.state.cards = cards;
  view.renderView();
  flush();
  const article = (id: string) => {
    const found = [...view.container.querySelectorAll<HTMLElement>(".factory-card")].find(
      (node) => node.textContent?.includes(id),
    );
    if (!found) throw new Error(`no card rendered for ${id}`);
    return found;
  };
  return { ...view, article };
}

function colorOf(element: HTMLElement): string {
  return element.style.getPropertyValue("--factory-epic-color").trim();
}

afterEach(() => {
  document.body.innerHTML = "";
  vi.mocked(epicColorLookup).mockClear();
});

it("colours an epic and its descendants from the epic id", () => {
  const cards = [
    card("ob-root", "epic"),
    card("ob-child", "task", "ob-root"),
    card("ob-grandchild", "task", "ob-child"),
  ];
  const view = mount(cards);
  const expected = `var(--session-color-${epicColor("ob-root")})`;
  for (const entry of cards) {
    const element = view.article(entry.id);
    expect(element.classList.contains("factory-card--epic-color")).toBe(true);
    expect(colorOf(element)).toBe(expected);
  }
  // The epic card keeps its own tint; descendants carry the rail class instead.
  expect(view.article("ob-root").classList.contains("factory-card--epic")).toBe(true);
  expect(view.article("ob-child").classList.contains("factory-card--epic")).toBe(false);
});

it("starts a new colour at a nested epic and keeps an orphan neutral", () => {
  const cards = [
    card("ob-outer", "epic"),
    card("ob-inner", "epic", "ob-outer"),
    card("ob-leaf", "task", "ob-inner"),
    card("ob-orphan", "task", "ob-absent"),
  ];
  const view = mount(cards);
  const inner = `var(--session-color-${epicColor("ob-inner")})`;
  expect(colorOf(view.article("ob-inner"))).toBe(inner);
  expect(colorOf(view.article("ob-leaf"))).toBe(inner);
  expect(colorOf(view.article("ob-outer"))).not.toBe(inner);
  expect(view.article("ob-orphan").classList.contains("factory-card--epic-color")).toBe(false);
});

it("colours the list surface through the same card", () => {
  const view = mount([card("ob-root", "epic"), card("ob-child", "task", "ob-root")]);
  view.state.viewMode = "list";
  view.renderView();
  flush();
  const row = view.article("ob-child");
  expect(row.classList.contains("factory-card--list")).toBe(true);
  expect(colorOf(row)).toBe(`var(--session-color-${epicColor("ob-root")})`);
});

it("switching the setting off restores the plain card immediately", () => {
  const view = mount([card("ob-root", "epic"), card("ob-child", "task", "ob-root")]);
  expect(colorOf(view.article("ob-child"))).not.toBe("");

  const toggle = view.container.querySelector<HTMLInputElement>(".factory-filter-switch input");
  expect(toggle).not.toBeNull();
  expect(toggle!.checked).toBe(true);
  toggle!.click();
  flush();

  expect(view.state.epicColors).toBe(false);
  expect(view.article("ob-child").classList.contains("factory-card--epic-color")).toBe(false);
  expect(colorOf(view.article("ob-child"))).toBe("");

  toggle!.click();
  flush();
  expect(view.state.epicColors).toBe(true);
  expect(view.article("ob-child").classList.contains("factory-card--epic-color")).toBe(true);
});

it("shares one computed colour map across every rendered row", () => {
  const cards = [
    card("ob-root", "epic"),
    card("ob-child", "task", "ob-root"),
    card("ob-second", "epic"),
    card("ob-second-child", "task", "ob-second"),
  ];
  vi.mocked(epicColorLookup).mockClear();
  mount(cards);
  const values = vi.mocked(epicColorLookup).mock.results.map((result) => result.value);
  expect(values.length).toBeGreaterThanOrEqual(cards.length);
  // Every row read the same cached map: no per-row rebuild of the colours.
  expect(new Set(values).size).toBe(1);
  const shared = values[0] as Map<string, string>;
  expect(shared.get("ob-child")).toBe(epicColor("ob-root"));
  expect(EPIC_PALETTE).toContain(shared.get("ob-second-child"));
});
