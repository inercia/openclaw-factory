import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it } from "vitest";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { createFactoryView } from "./view.test-support.ts";

const NON_OPEN_STATUSES = ["in_progress", "blocked", "deferred", "pinned", "hooked", "closed"] as const;

function column(container: Element, status: string): HTMLElement {
  return expectDefined(
    container.querySelector<HTMLElement>(`section.factory-column--${status}`),
    `column ${status}`,
  );
}

function createButtons(owner: Element): HTMLButtonElement[] {
  return [...owner.querySelectorAll<HTMLButtonElement>('button[aria-label^="New ticket"]')];
}

describe("FactoryView column creation", () => {
  it("renders creation affordances only in the Open column", () => {
    const { state, container, renderView } = createFactoryView({
      canWrite: true,
      canCreate: true,
    });
    state.cards = [
      createFactoryCard({ id: "open-card", title: "Open work", status: "open" }),
      createFactoryCard({ id: "running-card", title: "Running work", status: "in_progress" }),
      createFactoryCard({ id: "closed-card", title: "Closed work", status: "closed" }),
    ];
    renderView();

    const open = column(container, "open");
    expect(createButtons(open)).toHaveLength(2);
    expect(open.querySelector(".factory-column__add--empty")).toBeNull();
    expect(open.querySelector(".factory-column__add:not(.factory-column__add--empty)")).not.toBeNull();

    for (const status of NON_OPEN_STATUSES) {
      const other = column(container, status);
      expect(createButtons(other), status).toHaveLength(0);
      expect(other.querySelector(".factory-column__add"), status).toBeNull();
      // The header still holds the controls that remain after removal.
      expect(
        other.querySelector(".factory-column__control[popovertarget]"),
        status,
      ).not.toBeNull();
    }
  });

  it("shows the empty-state creation button only in an empty Open column", () => {
    const { state, container, renderView } = createFactoryView({
      canWrite: true,
      canCreate: true,
    });
    state.cards = [
      createFactoryCard({ id: "closed-card", title: "Closed work", status: "closed" }),
    ];
    renderView();

    const open = column(container, "open");
    expect(open.querySelector(".factory-column__add--empty")).not.toBeNull();
    expect(createButtons(open)).toHaveLength(2);

    const blocked = column(container, "blocked");
    expect(blocked.querySelector(".factory-column__empty")?.textContent).toContain("No tickets yet");
    expect(createButtons(blocked)).toHaveLength(0);
    expect(blocked.querySelector(".factory-column__add")).toBeNull();
  });

  it("keeps creation out of list groups other than Open", () => {
    const { state, container, renderView } = createFactoryView({
      canWrite: true,
      canCreate: true,
    });
    state.viewMode = "list";
    state.cards = [
      createFactoryCard({ id: "open-card", title: "Open work", status: "open" }),
      createFactoryCard({ id: "closed-card", title: "Closed work", status: "closed" }),
    ];
    renderView();

    const open = column(container, "open");
    expect(createButtons(open)).toHaveLength(1);
    // The list surface never renders the footer add button.
    expect(open.querySelector(".factory-column__add")).toBeNull();

    const closed = column(container, "closed");
    expect(createButtons(closed)).toHaveLength(0);
    expect(closed.querySelector(".factory-column__add")).toBeNull();
  });

  it("keeps a collapsed then re-expanded empty column free of creation", () => {
    const { state, container, renderView } = createFactoryView({
      canWrite: true,
      canCreate: true,
    });
    state.cards = [createFactoryCard({ id: "open-card", status: "open" })];
    state.collapsedStatuses.add("blocked");
    renderView();

    const collapsed = column(container, "blocked");
    expect(collapsed.querySelector(".factory-column__rail")).not.toBeNull();
    expect(createButtons(collapsed)).toHaveLength(0);

    expectDefined(
      collapsed.querySelector<HTMLButtonElement>(".factory-column__rail"),
      "blocked rail",
    ).click();
    renderView();
    const expanded = column(container, "blocked");
    expect(expanded.querySelector(".factory-column__rail")).toBeNull();
    expect(expanded.querySelector(".factory-column__empty")?.textContent).toContain("No tickets yet");
    expect(createButtons(expanded)).toHaveLength(0);
  });

  it("opens the draft as open work from the Open column", () => {
    const { state, container, renderView } = createFactoryView({
      canWrite: true,
      canCreate: true,
    });
    state.cards = [createFactoryCard({ id: "open-card", status: "open" })];
    renderView();

    expectDefined(createButtons(column(container, "open"))[0], "Open create button").click();
    renderView();
    expect(state.draftOpen).toBe(true);
    expect(state.draftStatus).toBe("open");
  });

  it("keeps the existing read-only and disabled-creation guards", () => {
    for (const overrides of [{ canWrite: false, canCreate: true }, { canWrite: true, canCreate: false }]) {
      const { state, container, renderView } = createFactoryView(overrides);
      state.cards = [createFactoryCard({ id: "open-card", status: "open" })];
      renderView();
      expect(createButtons(column(container, "open")), JSON.stringify(overrides)).toHaveLength(0);
      container.remove();
    }
  });
});
