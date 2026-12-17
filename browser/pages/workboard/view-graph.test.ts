import "../../test/dom.setup.ts";
import { createEffect } from "solid-js";
import { expect, it, vi } from "vitest";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { detailEditors, inlineDiscardOpen } from "./ticket/card-details-state.ts";
import { createFactoryView, buttonByLabel } from "./view.test-support.ts";

vi.mock("./graph-view.tsx", () => ({
  FactoryGraphView(input: {
    graph: { nodes: readonly { id: string }[] };
    onOpenTicket?: (id: string) => void;
  }) {
    const root = document.createElement("div");
    root.className = "mock-factory-graph";
    createEffect(() => input.graph.nodes, (nodes) => {
      root.replaceChildren();
      for (const node of nodes) {
        const button = document.createElement("button");
        button.type = "button";
        button.dataset.graphTicketId = node.id;
        button.className = "factory-graph__ticket-link";
        button.textContent = node.id;
        button.addEventListener("click", () => input.onOpenTicket?.(node.id));
        root.append(button);
      }
    });
    return root;
  },
}));

const viewItem = (container: HTMLElement, label: string) =>
  Array.from(container.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]'))
    .find((button) => button.textContent?.includes(label))!;

it("selects graph mode without resetting the board/list choice or canonical filters", () => {
  const { state, container, renderView } = createFactoryView();
  state.viewMode = "list";
  state.cards = [
    createFactoryCard({ id: "visible", title: "Visible release ticket" }),
    createFactoryCard({ id: "other", title: "Other ticket" }),
  ];
  renderView();

  const trigger = buttonByLabel(container, "View")!;
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(viewItem(container, "Kanban").getAttribute("aria-checked")).toBe("true");
  expect(viewItem(container, "Graph").getAttribute("aria-checked")).toBe("false");

  viewItem(container, "Graph").click();
  renderView();
  expect(state.graphMode).toBe(true);
  expect(state.viewMode).toBe("list");
  expect(container.querySelector(".mock-factory-graph")?.textContent).toContain("visible");

  state.query = "visible";
  state.boardFilter = "openclaw-factory";
  state.agentFilter = "writer";
  state.statusFilter.add("open");
  state.priorityFilter.add("high");
  state.attentionFilter.add("stale");
  state.showArchived = true;
  state.donePeriod = "week";
  renderView();
  expect({
    board: state.boardFilter,
    agent: state.agentFilter,
    statuses: [...state.statusFilter],
    priorities: [...state.priorityFilter],
    attention: [...state.attentionFilter],
    archived: state.showArchived,
    donePeriod: state.donePeriod,
  }).toEqual({
    board: "openclaw-factory",
    agent: "writer",
    statuses: ["open"],
    priorities: ["high"],
    attention: ["stale"],
    archived: true,
    donePeriod: "week",
  });

  expect(viewItem(container, "Graph").getAttribute("aria-checked")).toBe("true");
  expect(viewItem(container, "Kanban").getAttribute("aria-checked")).toBe("false");
  viewItem(container, "Kanban").click();
  renderView();
  expect(state.graphMode).toBe(false);
  expect(state.viewMode).toBe("list");
  expect(state.query).toBe("visible");
  expect(state.boardFilter).toBe("openclaw-factory");
  expect([...state.statusFilter]).toEqual(["open"]);
});

it("disables Kanban display choices in graph mode without changing their values or filters", () => {
  const { state, container, renderView } = createFactoryView();
  state.viewMode = "list";
  state.layout = "compact";
  state.emptyColumnMode = "hide";
  state.emptyColumnModeTouched = true;
  state.cards = [
    createFactoryCard({ id: "high-ticket", title: "High ticket", priority: "high" }),
    createFactoryCard({ id: "low-ticket", title: "Low ticket", priority: "low" }),
  ];
  renderView();

  viewItem(container, "Graph").click();
  renderView();

  const settings = container.querySelector<HTMLElement>(
    '[role="group"][aria-label="Kanban presentation settings"]',
  )!;
  expect(settings.classList.contains("is-disabled")).toBe(true);
  expect(settings.getAttribute("aria-disabled")).toBe("true");
  expect(settings.getAttribute("aria-describedby")).toBeTruthy();
  expect(document.getElementById(settings.getAttribute("aria-describedby")!)?.textContent).toBe(
    "These settings apply to Kanban and list views only.",
  );

  const displayButtons = [
    buttonByLabel(settings, "Columns")!,
    buttonByLabel(settings, "Comfortable")!,
    buttonByLabel(settings, "Show all")!,
  ];
  for (const button of displayButtons) {
    expect(button.disabled).toBe(true);
    expect(button.getAttribute("aria-disabled")).toBe("true");
  }
  displayButtons.forEach((button) => {
    button.click();
    button.dispatchEvent(new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
    }));
  });
  expect(state.viewMode).toBe("list");
  expect(state.layout).toBe("compact");
  expect(state.emptyColumnMode).toBe("hide");
  expect(state.emptyColumnModeTouched).toBe(true);

  const priority = Array.from(container.querySelectorAll<HTMLInputElement>(
    ".factory-filter-option input[type=checkbox]",
  )).find((input) => input.closest("label")?.textContent?.includes("High"))!;
  expect(priority.disabled).toBe(false);
  priority.click();
  renderView();
  expect(state.priorityFilter.has("high")).toBe(true);
  expect(container.querySelector(".mock-factory-graph")?.textContent).toContain("high-ticket");
  expect(container.querySelector(".mock-factory-graph")?.textContent).not.toContain("low-ticket");
  expect(container.querySelector<HTMLInputElement>(".factory-filter-archived input")?.disabled)
    .toBe(false);

  const viewTrigger = buttonByLabel(container, "View")!;
  expect(viewTrigger.disabled).toBe(false);
  viewItem(container, "Kanban").click();
  renderView();
  expect(state.graphMode).toBe(false);
  expect(settings.classList.contains("is-disabled")).toBe(false);
  expect(displayButtons.every((button) => !button.disabled)).toBe(true);
  expect(state.viewMode).toBe("list");
  expect(state.layout).toBe("compact");
  expect(state.emptyColumnMode).toBe("hide");
});

it("supports arrow-key focus, Escape and active presentation semantics", async () => {
  const { container, renderView } = createFactoryView();
  renderView();
  const trigger = buttonByLabel(container, "View")!;
  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  await Promise.resolve();

  expect(document.activeElement).toBe(viewItem(container, "Kanban"));
  const menu = container.querySelector<HTMLElement>(".factory-view-menu")!;
  menu.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  expect(document.activeElement).toBe(viewItem(container, "Graph"));
  menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("keeps the complete view menu at the right end of the toolbar", () => {
  const { container, renderView } = createFactoryView({
    agentsList: {
      defaultId: "main",
      mainKey: "main",
      scope: "per-sender",
      agents: [
        { id: "main", name: "Main" },
        { id: "reviewer", name: "Reviewer" },
      ],
    },
  });
  renderView();

  const tools = container.querySelector(".factory-toolbar__tools")!;
  const agent = tools.querySelector(".factory-agent-filter")!;
  const actions = tools.querySelector(".factory-toolbar__view-filters")!;
  const view = tools.querySelector(".factory-view-control")!;
  const filters = tools.querySelector(".factory-filter-trigger")!;

  expect(agent.nextElementSibling).toBe(actions);
  expect(actions.firstElementChild).toBe(view);
  expect(view.nextElementSibling).toBe(filters);
  expect(actions.children).toHaveLength(2);
  expect(actions.nextElementSibling?.classList.contains("factory-filter-popover")).toBe(true);
  expect(tools.querySelectorAll(".factory-view-trigger")).toHaveLength(1);
  expect(view.querySelector(".factory-view-menu")).not.toBeNull();
});

it("keeps View keyboard navigation aligned with its visual order", async () => {
  const { container, renderView } = createFactoryView();
  renderView();

  const trigger = buttonByLabel(container, "View")!;
  const panel = container.querySelector<HTMLElement>(".factory-view-menu")!;
  const items = [...panel.querySelectorAll<HTMLButtonElement>('[role="menuitemradio"]')];

  trigger.focus();
  trigger.dispatchEvent(new KeyboardEvent("keydown", {
    key: "ArrowDown",
    bubbles: true,
    cancelable: true,
  }));
  await Promise.resolve();
  expect(document.activeElement).toBe(items[0]);

  items[0]!.dispatchEvent(new KeyboardEvent("keydown", {
    key: "ArrowDown",
    bubbles: true,
    cancelable: true,
  }));
  expect(document.activeElement).toBe(items[1]);

  panel.dispatchEvent(new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  }));
  expect(document.activeElement).toBe(trigger);
});

it("uses the detail drawer transition and its unsaved draft guard for graph tickets", async () => {
  const { state, container, renderView } = createFactoryView();
  const card = createFactoryCard({ id: "graph-ticket", title: "Graph ticket" });
  state.cards = [card];
  state.graphMode = true;
  renderView();

  const graphTicket = container.querySelector<HTMLButtonElement>(".mock-factory-graph button")!;
  graphTicket.focus();
  graphTicket.click();
  renderView();
  expect(state.detailCardId).toBe(card.id);

  container.querySelector<HTMLButtonElement>(".factory-detail__close")!.click();
  renderView();
  expect(state.detailCardId).toBeNull();
  await Promise.resolve();
  expect(document.activeElement).toBe(
    container.querySelector('[data-graph-ticket-id="graph-ticket"]'),
  );

  state.detailCardId = null;
  detailEditors.set(state, new Set([{
    pendingSave: false,
    hasUnsavedChanges: true,
  } as never]));
  container.querySelector<HTMLButtonElement>(".mock-factory-graph button")!.click();
  renderView();
  expect(state.detailCardId).toBeNull();
  expect(inlineDiscardOpen.has(state)).toBe(true);
});
