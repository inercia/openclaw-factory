import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFactoryEpicCollapsed } from "../../lib/workboard/collapse.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard, FactoryStatus } from "../../lib/workboard/types.ts";
import { createFactoryView, requireButton } from "./view.test-support.ts";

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
  title: string,
  options: { parentId?: string; status?: FactoryStatus } = {},
): FactoryCard {
  return createFactoryCard({
    id,
    title,
    status: options.status ?? "open",
    metadata: factoryMeta({ type: "epic", ...options }),
  });
}

function child(
  id: string,
  title: string,
  parentId: string,
  options: { status?: FactoryStatus } = {},
): FactoryCard {
  return createFactoryCard({
    id,
    title,
    status: options.status ?? "open",
    metadata: factoryMeta({ parentId }),
  });
}

function row(container: Element, id: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`.factory-column__item[data-card-id="${id}"]`);
}

function columnCount(container: Element, status: FactoryStatus): string | undefined {
  return (
    container.querySelector(`.factory-column--${status} .factory-column__count`)?.textContent ??
    undefined
  );
}

const collapseLabel = (title: string) => `Collapse child tickets of ${title}`;
const expandLabel = (title: string) => `Expand child tickets of ${title}`;

describe("epic child ticket toggle", () => {
  it("hides and restores descendants while keeping the epic and its counts", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      child("child", "Child", "outer"),
      child("grandchild", "Grandchild", "child", { status: "closed" }),
    ];
    renderView();

    const toggle = requireButton(container, collapseLabel("Outer epic"));
    expect(toggle.tagName).toBe("BUTTON");
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("draggable")).toBe("false");
    expect(toggle.querySelector("path")?.getAttribute("d")).toBe("M5 12h14");
    // A native button activates on Enter/Space unless the card swallows the key.
    for (const key of ["Enter", " "]) {
      const press = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      toggle.dispatchEvent(press);
      expect(press.defaultPrevented).toBe(false);
    }
    expect(row(container, "child")).not.toBeNull();
    expect(row(container, "grandchild")).not.toBeNull();

    toggle.focus();
    toggle.click();
    renderView();

    expect(state.collapsedEpicIds.has("outer")).toBe(true);
    expect(row(container, "outer")).not.toBeNull();
    expect(row(container, "child")).toBeNull();
    // A descendant in another status column remains visible in its own column.
    expect(row(container, "grandchild")).not.toBeNull();
    expect(columnCount(container, "open")).toBe("1");
    expect(columnCount(container, "closed")).toBe("1");

    const expanded = requireButton(container, expandLabel("Outer epic"));
    expect(expanded).toBe(toggle);
    expect(expanded.getAttribute("aria-expanded")).toBe("false");
    expect(expanded.querySelector("path")?.getAttribute("d")).toBe("M5 12h14M12 5v14");
    expect(document.activeElement).toBe(expanded);
    expect(state.detailCardId).toBeNull();
    expect(state.selectedCardIds.size).toBe(0);

    expanded.click();
    renderView();
    expect(row(container, "child")).not.toBeNull();
    expect(row(container, "grandchild")).not.toBeNull();
    expect(requireButton(container, collapseLabel("Outer epic")).getAttribute("aria-expanded"))
      .toBe("true");
  });

  it("keeps live cross-column children visible in All work", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      child("same", "Open child", "outer"),
      child("blocked", "Blocked child", "outer", { status: "blocked" }),
      child("progress", "Progress child", "outer", { status: "in_progress" }),
      child("review", "Review child", "outer", { status: "in_review" }),
    ];
    renderView();

    requireButton(container, collapseLabel("Outer epic")).click();
    renderView();

    expect(row(container, "same")).toBeNull();
    for (const id of ["blocked", "progress", "review"]) {
      expect(row(container, id), id).not.toBeNull();
    }
    expect(columnCount(container, "open")).toBe("1");
    expect(columnCount(container, "blocked")).toBe("1");
    expect(columnCount(container, "in_progress")).toBe("1");
    expect(columnCount(container, "in_review")).toBe("1");
    for (const id of ["outer", "same", "blocked", "progress", "review"]) {
      expect(container.querySelectorAll(`[data-card-id="${id}"]`), id).toHaveLength(
        id === "same" ? 0 : 1,
      );
    }
  });

  it("applies nested collapse independently at each column boundary", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      epic("inner", "Inner epic", { parentId: "outer", status: "blocked" }),
      child("open-leaf", "Open leaf", "inner"),
      child("blocked-leaf", "Blocked leaf", "inner", { status: "blocked" }),
    ];
    renderView();

    requireButton(container, collapseLabel("Outer epic")).click();
    renderView();
    expect(row(container, "inner")).not.toBeNull();
    expect(row(container, "open-leaf")).toBeNull();
    expect(row(container, "blocked-leaf")).not.toBeNull();

    requireButton(container, collapseLabel("Inner epic")).click();
    renderView();
    expect(row(container, "blocked-leaf")).toBeNull();

    requireButton(container, expandLabel("Outer epic")).click();
    renderView();
    expect(row(container, "open-leaf")).not.toBeNull();
    expect(row(container, "blocked-leaf")).toBeNull();
  });

  it("keeps a collapsed epic from hiding children through a direct status filter", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      child("same", "Open child", "outer"),
      child("blocked", "Blocked child", "outer", { status: "blocked" }),
    ];
    setFactoryEpicCollapsed(state, "outer", true);
    state.statusFilter = new Set(["blocked"]);
    renderView();

    expect(row(container, "outer")).toBeNull();
    expect(row(container, "blocked")).not.toBeNull();
    expect(container.querySelector(".factory-card__epic-toggle")).toBeNull();

    state.statusFilter.clear();
    renderView();
    expect(row(container, "outer")).not.toBeNull();
    expect(row(container, "same")).toBeNull();
    expect(row(container, "blocked")).not.toBeNull();
  });

  it("preserves cross-column visibility through the mobile status picker", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      child("same", "Open child", "outer"),
      child("blocked", "Blocked child", "outer", { status: "blocked" }),
    ];
    setFactoryEpicCollapsed(state, "outer", true);
    renderView();

    const blocked = expectDefined(
      [...container.querySelectorAll<HTMLButtonElement>(".factory-status-option")].find(
        (button) => button.textContent?.includes("Blocked"),
      ),
      "mobile Blocked status option",
    );
    blocked.click();
    renderView();

    expect(state.statusFilter).toEqual(new Set(["blocked"]));
    expect(row(container, "blocked")).not.toBeNull();
    const allWork = expectDefined(
      [...container.querySelectorAll<HTMLButtonElement>(".factory-status-option")].find(
        (button) => button.textContent?.includes("All work"),
      ),
      "mobile All work status option",
    );
    allWork.click();
    renderView();

    expect(state.statusFilter.size).toBe(0);
    expect(row(container, "same")).toBeNull();
    expect(row(container, "blocked")).not.toBeNull();
  });

  it("preserves a nested epic's collapse state when an ancestor expands", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      epic("inner", "Inner epic", { parentId: "outer" }),
      child("leaf", "Leaf", "inner"),
    ];
    renderView();

    requireButton(container, collapseLabel("Inner epic")).click();
    renderView();
    expect(row(container, "leaf")).toBeNull();

    requireButton(container, collapseLabel("Outer epic")).click();
    renderView();
    expect(row(container, "inner")).toBeNull();

    requireButton(container, expandLabel("Outer epic")).click();
    renderView();
    const inner = requireButton(container, expandLabel("Inner epic"));
    expect(inner.getAttribute("aria-expanded")).toBe("false");
    expect(row(container, "inner")).not.toBeNull();
    // The nested epic stays collapsed until its own toggle is used.
    expect(row(container, "leaf")).toBeNull();

    inner.click();
    renderView();
    expect(row(container, "leaf")).not.toBeNull();
  });

  it("leaves children visible when their epic is filtered out", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [epic("outer", "Outer epic"), child("child", "Visible child", "outer")];
    setFactoryEpicCollapsed(state, "outer", true);
    state.query = "Visible child";
    renderView();

    expect(container.querySelector(".factory-card--epic")).toBeNull();
    expect(row(container, "child")).not.toBeNull();
    expect(container.querySelector(".factory-card__epic-toggle")).toBeNull();
  });

  it("omits the toggle for non-epics and epics without loaded descendants", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      createFactoryCard({ id: "task", title: "Task", metadata: factoryMeta() }),
      createFactoryCard({ id: "parent", title: "Parent task", metadata: factoryMeta() }),
      child("child", "Child", "parent"),
      epic("empty", "Empty epic"),
    ];
    renderView();

    expect(container.querySelector(".factory-card__epic-toggle")).toBeNull();
    const parent = expectDefined(
      row(container, "parent")?.querySelector(".factory-card"),
      "parent card",
    );
    expect(parent.classList.contains("factory-card--epic")).toBe(false);
  });

  it("works read-only and never selects on activation", () => {
    const { state, container, renderView } = createFactoryView({ canWrite: false });
    state.cards = [epic("outer", "Outer epic"), child("child", "Child", "outer")];
    state.selectedCardIds = new Set(["child"]);
    renderView();

    const toggle = requireButton(container, collapseLabel("Outer epic"));
    expect(toggle.disabled).toBe(false);
    toggle.click();
    renderView();

    expect(row(container, "child")).toBeNull();
    // Hidden rows leave selection actions with the row they hide.
    expect(state.selectedCardIds.size).toBe(0);
    expect(state.detailCardId).toBeNull();
  });

  it("works from the list surface", () => {
    const { state, container, renderView } = createFactoryView();
    state.viewMode = "list";
    state.cards = [epic("outer", "Outer epic"), child("child", "Child", "outer")];
    renderView();

    const toggle = requireButton(container, collapseLabel("Outer epic"));
    expect(toggle.classList.contains("factory-card__epic-toggle--list")).toBe(true);
    toggle.click();
    renderView();
    expect(row(container, "child")).toBeNull();
    expect(requireButton(container, expandLabel("Outer epic")).getAttribute("aria-expanded"))
      .toBe("false");
  });

  it("starts a reduced completed column with its finished epics collapsed", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      ...Array.from({ length: 10 }, (_, index) =>
        createFactoryCard({
          id: `done-${index}`,
          title: `Done ${index}`,
          status: "closed",
          metadata: factoryMeta(),
        }),
      ),
      epic("done-epic", "Done epic", { status: "closed" }),
      child("done-child", "Done child", "done-epic", { status: "closed" }),
      child("done-leaf", "Done leaf", "done-child", { status: "closed" }),
      child("done-live-child", "Still live child", "done-epic", { status: "blocked" }),
      // Live work never inherits the completed default.
      epic("live-epic", "Live epic"),
      child("live-child", "Live child", "live-epic"),
    ];
    renderView();

    expect(row(container, "done-epic")).not.toBeNull();
    expect(row(container, "done-child")).toBeNull();
    expect(row(container, "done-leaf")).toBeNull();
    expect(row(container, "done-live-child")).not.toBeNull();
    expect(row(container, "live-epic")).not.toBeNull();
    expect(row(container, "live-child")).not.toBeNull();
    expect(state.expandedEpicIds.size).toBe(0);
    const toggle = requireButton(container, expandLabel("Done epic"));
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    toggle.click();
    renderView();

    expect(row(container, "done-child")).not.toBeNull();
    expect(row(container, "done-leaf")).not.toBeNull();
    expect(row(container, "done-live-child")).not.toBeNull();
    expect(state.expandedEpicIds.has("done-epic")).toBe(true);
    expect(requireButton(container, collapseLabel("Done epic")).getAttribute("aria-expanded"))
      .toBe("true");
  });

  it("keeps finished epics expanded at ten closed tickets", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      ...Array.from({ length: 7 }, (_, index) =>
        createFactoryCard({
          id: `done-${index}`,
          title: `Done ${index}`,
          status: "closed",
          metadata: factoryMeta(),
        }),
      ),
      epic("done-epic", "Done epic", { status: "closed" }),
      child("done-child", "Done child", "done-epic", { status: "closed" }),
      child("done-leaf", "Done leaf", "done-child", { status: "closed" }),
    ];
    renderView();

    expect(row(container, "done-child")).not.toBeNull();
    expect(row(container, "done-leaf")).not.toBeNull();
    expect(requireButton(container, collapseLabel("Done epic")).getAttribute("aria-expanded"))
      .toBe("true");
  });

  it("counts visible and collapsed cards independently in a mixed column", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("outer", "Outer epic"),
      child("hidden", "Hidden child", "outer"),
      createFactoryCard({ id: "visible", title: "Visible task", metadata: factoryMeta() }),
    ];
    setFactoryEpicCollapsed(state, "outer", true);
    renderView();

    expect(columnCount(container, "open")).toBe("2");
    expect(row(container, "visible")).not.toBeNull();
    expect(row(container, "hidden")).toBeNull();
    expect(
      container.querySelector('.factory-column--open [role="status"]')?.textContent,
    ).toContain("Child tickets are hidden (1)");
  });
});

describe("epic child ticket toggle on a virtualised column", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("removes hidden rows before virtualisation and shrinks the spacer", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) =>
      setTimeout(() => callback(0), 0),
    );
    vi.stubGlobal("cancelAnimationFrame", () => undefined);

    const { state, container, renderView } = createFactoryView();
    state.cards = [
      epic("epic-0", "Outer epic"),
      ...Array.from({ length: 29 }, (_, index) =>
        child(`child-${index}`, `Child ${index}`, "epic-0"),
      ),
    ];
    renderView();
    const column = expectDefined(
      container.querySelector<HTMLElement>(".factory-column--open"),
      "open column",
    );
    const viewport = expectDefined(
      column.querySelector<HTMLElement>(".factory-column__cards"),
      "column viewport",
    );
    Object.defineProperties(viewport, {
      clientHeight: { configurable: true, value: 600 },
      clientWidth: { configurable: true, value: 320 },
    });
    viewport.scrollTop = 1800;
    viewport.dispatchEvent(new Event("scroll"));
    renderView();
    await new Promise((resolve) => setTimeout(resolve, 20));
    renderView();

    expect(row(container, "child-10")).not.toBeNull();
    expect(column.querySelectorAll(".factory-column__item").length).toBeLessThan(20);
    expect(columnCount(container, "open")).toBe("30");
    const spacer = expectDefined(
      column.querySelector<HTMLElement>(".factory-column__window"),
      "column spacer",
    );
    expect(spacer.classList.contains("factory-column__window--active")).toBe(true);
    expect(spacer.style.height).not.toBe("");

    const toggle = requireButton(container, collapseLabel("Outer epic"));
    toggle.click();
    renderView();
    await new Promise((resolve) => setTimeout(resolve, 20));
    renderView();

    expect(row(container, "child-10")).toBeNull();
    expect(row(container, "epic-0")).not.toBeNull();
    expect(column.querySelectorAll(".factory-column__item").length).toBe(1);
    expect(columnCount(container, "open")).toBe("1");
    // One row no longer needs the measured window; the scroll offset is untouched.
    expect(spacer.classList.contains("factory-column__window--active")).toBe(false);
    expect(spacer.style.height).toBe("");
    expect(viewport.scrollTop).toBe(1800);
  });
});
