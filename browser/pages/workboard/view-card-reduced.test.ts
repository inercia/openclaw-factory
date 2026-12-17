import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryBoardSummary, FactoryCard } from "../../lib/workboard/types.ts";
import { createFactoryView, openCardMenu } from "./view.test-support.ts";

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 10, 29, 12);

function closedCard(index: number, options: { completedAt?: number; closedAt?: number; updatedAt?: number } = {}): FactoryCard {
  const closedAt = options.closedAt ?? options.completedAt ?? options.updatedAt ?? NOW - (index + 1) * DAY;
  return createFactoryCard({
    id: `closed-${index}`,
    title: `Closed work ${index}`,
    status: "closed",
    priority: "normal",
    createdAt: NOW - 30 * DAY,
    updatedAt: options.updatedAt ?? closedAt,
    ...(options.completedAt === undefined ? {} : { completedAt: options.completedAt }),
    metadata: {
      tickets: {
        status: "closed",
        type: "task",
        boardId: "default",
        ...(options.closedAt === undefined ? {} : { closedAt: options.closedAt }),
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

function boardSummary(closed: number): FactoryBoardSummary {
  return { id: "default", total: closed, active: 0, archived: 0, byStatus: { closed } };
}

function closedColumn(container: Element): HTMLElement {
  return expectDefined(
    container.querySelector<HTMLElement>("section.factory-column--closed"),
    "closed column",
  );
}

describe("FactoryView reduced closed cards", () => {
  it("reduces closed cards to title, closed time and row actions above ten closed tickets", () => {
    const { state, container, renderView } = createFactoryView({ canWrite: true });
    state.cards = Array.from({ length: 11 }, (_, index) => closedCard(index));
    state.boards = [boardSummary(11)];
    renderView();

    const column = closedColumn(container);
    const card = expectDefined(
      column.querySelector<HTMLElement>(".factory-column__item[data-card-id=\"closed-0\"] article"),
      "first closed card",
    );
    expect(card.classList.contains("factory-card--reduced")).toBe(true);
    expect(card.textContent).toContain("Closed work 0");
    expect(card.querySelector(".factory-card__footer")).toBeNull();
    expect(card.querySelector(".factory-card__reference-row")).toBeNull();
    const time = expectDefined(
      card.querySelector<HTMLTimeElement>("time.factory-card__closed-time"),
      "closed time",
    );
    expect(time.title).toContain("Closed:");
    expect(time.getAttribute("datetime")).toBe(new Date(NOW - DAY).toISOString());
    // The action menu stays reachable from the reduced row.
    const menu = openCardMenu(card);
    expect(menu.textContent).not.toBe("");
  });

  it("keeps today's full card at ten closed tickets", () => {
    const { state, container, renderView } = createFactoryView({ canWrite: true });
    state.cards = Array.from({ length: 10 }, (_, index) => closedCard(index));
    state.boards = [boardSummary(10)];
    renderView();

    const column = closedColumn(container);
    const card = expectDefined(
      column.querySelector<HTMLElement>(".factory-column__item[data-card-id=\"closed-0\"] article"),
      "first closed card",
    );
    expect(card.classList.contains("factory-card--reduced")).toBe(false);
    expect(card.querySelector(".factory-card__footer")).not.toBeNull();
    expect(card.querySelector(".factory-card__reference-row")).not.toBeNull();
  });

  it("falls back to the ticket metadata and then the update time for the closed label", () => {
    const { state, container, renderView } = createFactoryView({ canWrite: true });
    state.cards = [
      ...Array.from({ length: 9 }, (_, index) => closedCard(index)),
      closedCard(9, { closedAt: NOW - 3 * DAY, updatedAt: NOW - DAY }),
      closedCard(10, { updatedAt: NOW - 5 * DAY }),
    ];
    state.boards = [boardSummary(11)];
    renderView();

    const timeFor = (id: string) =>
      expectDefined(
        closedColumn(container).querySelector<HTMLTimeElement>(
          `[data-card-id="${id}"] time.factory-card__closed-time`,
        ),
        `closed time of ${id}`,
      );
    expect(timeFor("closed-9").getAttribute("datetime")).toBe(
      new Date(NOW - 3 * DAY).toISOString(),
    );
    expect(timeFor("closed-10").getAttribute("datetime")).toBe(
      new Date(NOW - 5 * DAY).toISOString(),
    );
  });

  it("keeps open cards full while the reduced mode applies to closed status only", () => {
    const { state, container, renderView } = createFactoryView({ canWrite: true });
    state.cards = [
      createFactoryCard({ id: "open-card", title: "Live work", status: "open" }),
      ...Array.from({ length: 11 }, (_, index) => closedCard(index)),
    ];
    state.boards = [boardSummary(11)];
    renderView();

    const open = expectDefined(
      container.querySelector<HTMLElement>(
        ".factory-column--open .factory-column__item[data-card-id=\"open-card\"] article",
      ),
      "open card",
    );
    expect(open.classList.contains("factory-card--reduced")).toBe(false);
    expect(open.querySelector(".factory-card__footer")).not.toBeNull();
  });

  it("keeps list rows unchanged above the closed threshold", () => {
    const { state, container, renderView } = createFactoryView({ canWrite: true });
    state.viewMode = "list";
    state.cards = Array.from({ length: 11 }, (_, index) => closedCard(index));
    state.boards = [boardSummary(11)];
    renderView();

    expect(container.querySelector(".factory-card--reduced")).toBeNull();
    const rows = container.querySelectorAll(".factory-card--list");
    expect(rows.length).toBeGreaterThan(0);
    expect(
      expectDefined(
        container.querySelector<HTMLElement>(
          "[data-card-id=\"closed-0\"] article.factory-card--list",
        ),
        "list row",
      ).querySelector(".factory-card__footer"),
    ).toBeNull();
  });
});
