import "../../test/dom.setup.ts";
import { describe, expect, it } from "vitest";

import { workboardCss as stylesheet } from "../../styles/workboard.test-source.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { createFactoryView } from "./view.test-support.ts";

const css = stylesheet.replace(/\s+/g, " ");

function expectRule(selector: string, declarations: string[]): void {
  const marker = `${selector} {`;
  let start = -1;
  let offset = 0;
  while (start < 0) {
    const candidate = css.indexOf(marker, offset);
    if (candidate < 0) break;
    if (candidate === 0 || /[};/{]$/.test(css.slice(0, candidate).trimEnd())) {
      start = candidate;
    } else {
      offset = candidate + marker.length;
    }
  }
  expect(start, `missing rule ${selector}`).toBeGreaterThanOrEqual(0);
  const body = css.slice(start + marker.length, css.indexOf("}", start));
  for (const declaration of declarations) {
    expect(body, `${selector} should declare ${declaration}`).toContain(
      declaration,
    );
  }
}

describe("Factory board sticky controls", () => {
  it("groups the heading and toolbar without capturing optional notices or scrolling content", () => {
    const heading = document.createElement("span");
    heading.className = "factory-page-title";
    heading.textContent = "Fixture board";
    const { state, container, renderView } = createFactoryView({
      heading,
      discoveryCandidates: [
        {
          workspaceId: "fixture",
          canonicalPath: "/tmp/fixture",
          projectId: "aaaaaaaa-1111-4111-8111-111111111111",
          fingerprint: "a".repeat(64),
          openTickets: 3,
          automaticDelivery: false,
          firstSeen: "2026-11-25T20:00:00Z",
          lastSeen: "2026-11-25T20:00:01Z",
          state: "pending",
          previouslyAutoAdopted: false,
          warning: "Fixture warning",
        },
      ],
    });
    state.startedSession = {
      ticketId: "fixture-1",
      sessionKey: "agent:fixture:1",
    };
    renderView();

    const controls = container.querySelector<HTMLElement>(
      ".factory-sticky-controls",
    );
    expect(controls).not.toBeNull();
    expect(
      controls!.querySelector(".factory-page-title")?.textContent,
    ).toContain("Fixture board");
    expect(
      controls!.querySelector(".factory-heading__actions .factory-refresh"),
    ).not.toBeNull();
    expect(
      controls!.querySelector(".factory-toolbar .factory-status-tabs"),
    ).not.toBeNull();
    expect(
      controls!.querySelector(".factory-toolbar .factory-search-control"),
    ).not.toBeNull();
    expect(
      controls!.querySelector(".factory-toolbar .factory-filter-trigger"),
    ).not.toBeNull();

    for (const selector of [
      ".factory-store-adoption",
      ".factory-start-notice",
    ]) {
      const notice = container.querySelector<HTMLElement>(selector);
      expect(notice, selector).not.toBeNull();
      expect(notice!.closest(".factory-sticky-controls")).toBeNull();
    }
    expect(
      container
        .querySelector(".factory-board-viewport")
        ?.closest(".factory-sticky-controls"),
    ).toBeNull();
  });

  it("keeps expanded active filters inside the same pinned region", () => {
    const { state, container, renderView } = createFactoryView();
    state.query = "needs review";
    renderView();

    const controls = container.querySelector(".factory-sticky-controls");
    expect(
      controls?.querySelector(".factory-toolbar .factory-active-filters"),
    ).not.toBeNull();
    expect(
      controls?.querySelector(".factory-toolbar .factory-filter-chip")
        ?.textContent,
    ).toContain("needs review");
  });

  it("keeps selection actions in the pinned toolbar without duplicating status tabs", () => {
    const card = createFactoryCard();
    const { state, container, renderView } = createFactoryView();
    state.cards = [card];
    state.selectedCardIds.add(card.id);
    renderView();

    const controls = container.querySelector(".factory-sticky-controls");
    expect(controls?.querySelector(".factory-toolbar .factory-selection")).not.toBeNull();
    expect(controls?.querySelector(".factory-toolbar .factory-status-tabs")).toBeNull();
  });

  it("keeps the View and Filters controls in one group on compact toolbars", () => {
    const compact = css.slice(css.indexOf("@media (max-width: 900px)"));
    expect(compact).toContain(
      ".factory-toolbar { display: grid; grid-template-columns: minmax(0, 1fr) auto auto auto;",
    );
    expect(compact).toContain(
      ".factory-toolbar__view-filters { grid-column: 3 / 5; grid-row: 1; }",
    );
    expect(css).toContain(
      ".factory-toolbar__view-filters { display: flex; align-items: center; flex: 0 0 auto; flex-wrap: nowrap;",
    );
  });

  it("moves the paired controls together to a usable row on narrow screens", () => {
    const narrow = css.slice(css.indexOf("@media (max-width: 380px)"));
    expect(narrow).toContain(
      ".factory-toolbar { grid-template-columns: minmax(0, 1fr) auto; }",
    );
    expect(narrow).toContain(
      ".factory-toolbar__view-filters { grid-column: 1 / -1; grid-row: 2; justify-self: end; }",
    );
  });

  it("places manual refresh progress outside layout flow below the sticky controls", () => {
    const { state, container, renderView } = createFactoryView();
    state.refreshing = true;
    state.loading = true;
    renderView();

    const controls = container.querySelector(".factory-sticky-controls");
    const progress = controls?.querySelector(".factory-refresh-progress");
    expect(progress?.textContent).toContain("Refreshing");
    expect(progress?.closest(".factory-sticky-controls")).toBe(controls);
    expectRule(".factory-refresh-progress", [
      "position: absolute",
      "top: calc(100% + var(--space-2))",
      "pointer-events: none",
    ]);
    expect(css).toContain(
      "@media (prefers-reduced-motion: reduce) { .factory-refresh-progress__spinner { animation: none; } }",
    );
  });

  it("uses an opaque in-flow sticky region above the independent board scroll areas", () => {
    expectRule(".factory-sticky-controls", [
      "position: sticky",
      "top: 0",
      "z-index: 4",
      "flex: 0 0 auto",
      "min-width: 0",
      "border-bottom: 1px solid var(--border)",
      "background: var(--bg-content, var(--bg))",
      "box-shadow: var(--shadow-sm)",
    ]);
    expectRule(".factory-board-host", ["height: 100%", "min-height: 0", "overflow: hidden"]);
    expectRule(".factory", ["height: 100%", "min-height: 0", "overflow: hidden"]);
    expectRule(".factory-main", ["flex: 1", "min-height: 0", "overflow: hidden"]);
    expectRule(".factory-board-viewport", [
      "flex: 1 1 0",
      "min-height: 0",
      "min-width: 0",
      "overflow: hidden",
    ]);
    expectRule(".factory-board", [
      "height: 100%",
      "min-height: 0",
      "min-width: 0",
      "overflow-x: auto",
      "overflow-y: hidden",
    ]);
    expectRule(".factory-column", ["height: 100%", "max-height: 100%", "min-height: 0"]);
    expectRule(".factory-column__header", ["flex: 0 0 auto"]);
    expectRule(".factory-column__cards", [
      "flex: 1 1 0",
      "min-height: 0",
      "overflow-x: hidden",
      "overflow-y: auto",
      "overscroll-behavior-y: contain",
      "scrollbar-gutter: stable",
    ]);
    expect(css).toContain(
      ".factory-sticky-controls { gap: 8px; margin-inline: -12px; padding-inline: 12px; }",
    );
  });

  it("keeps list mode on one independent scroll surface", () => {
    expectRule(".factory-board.factory-board--list", [
      "min-width: 0",
      "overflow: auto",
      "scroll-snap-type: none",
    ]);
    expectRule(".factory-board.factory-board--list.factory-board--page .factory-column", [
      "flex: 0 0 auto",
      "height: auto",
      "max-height: none",
      "overflow: visible",
    ]);
    expectRule(".factory-board.factory-board--list .factory-column__cards", [
      "flex: none",
      "overflow: visible",
      "overscroll-behavior: auto",
      "scrollbar-gutter: auto",
    ]);
    expectRule(".factory-list-header", ["position: sticky", "top: 0"]);
  });

  it("keeps controls and headers outside each column scroll viewport", () => {
    const card = createFactoryCard();
    const { state, container, renderView } = createFactoryView();
    state.cards = [card];
    renderView();

    const controls = container.querySelector(".factory-sticky-controls");
    const board = container.querySelector(".factory-board");
    const column = container.querySelector(".factory-column");
    const header = container.querySelector(".factory-column__header");
    const cards = container.querySelector(".factory-column__cards");

    expect(controls).not.toBeNull();
    expect(board).not.toBeNull();
    expect(column).not.toBeNull();
    expect(header).not.toBeNull();
    expect(cards).not.toBeNull();
    expect(board?.contains(controls!)).toBe(false);
    expect(cards?.contains(header!)).toBe(false);
    expect(header?.parentElement).toBe(column);
    expect(cards?.parentElement).toBe(column);
  });
});
