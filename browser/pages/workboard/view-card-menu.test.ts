import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, render } from "@solidjs/web";
import { flush } from "solid-js";
import { expect, it, onTestFinished, vi } from "vitest";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import {
  createLoadedFactoryState,
  createFactoryRenderProps,
  createFactoryView,
  openCardMenu,
  requireButton,
} from "./view.test-support.ts";
import { FactoryView } from "./view.tsx";

it("keeps one menu and its controls while switching cards in either layout", () => {
  for (const viewMode of ["board", "list"] as const) {
    const { state, container, renderView } = createFactoryView({ canWrite: true });
    state.viewMode = viewMode;
    state.cards = [
      createFactoryCard({ id: "first", title: "First card" }),
      createFactoryCard({ id: "second", title: "Second card" }),
    ];
    renderView();
    const rows = container.querySelectorAll(".factory-card");
    const first = expectDefined(rows[0], "first card");
    const second = expectDefined(rows[1], "second card");
    const eager = expectDefined(
      container.querySelector(".factory-card__action-menu-panel"),
      "eager menu",
    );
    const parent = expectDefined(eager.parentElement, "menu parent");
    expect(parent.classList.contains("factory-main")).toBe(true);
    const controls = [...eager.querySelectorAll("button, select")];
    expect(controls.length).toBeGreaterThan(0);
    const panel = openCardMenu(first);
    expect(panel).toBe(eager);
    expect(panel.parentElement).toBe(parent);
    expect(container.querySelectorAll(".factory-card__action-menu-panel")).toHaveLength(1);
    expect(openCardMenu(second)).toBe(panel);
    expect(panel.parentElement).toBe(parent);
    expect(first.querySelector(".factory-card__action-menu-panel")).toBeNull();
    expect(second.querySelector(".factory-card__action-menu-panel")).toBeNull();
    const currentControls = [...panel.querySelectorAll("button, select")];
    expect(currentControls).toHaveLength(controls.length);
    // The menu's own actions keep their nodes across a card switch. The two
    // submenu lists (destinations, agents) are dynamic per card, so they are
    // compared by label rather than by node identity.
    const submenuItems = (nodes: Element[]) =>
      nodes.filter((node) => node.getAttribute("role") === "menuitemradio");
    const stable = controls.filter((control) => control.getAttribute("role") !== "menuitemradio");
    stable.forEach((control, index) => {
      const same = currentControls.filter(
        (node) => node.getAttribute("role") !== "menuitemradio",
      )[index];
      expect(same).toBe(control);
    });
    expect(submenuItems(currentControls)).toHaveLength(submenuItems(controls).length);
    // The move destinations are a submenu now (ob-3i5.35): the checked item is
    // the second card's status, and the menu still holds one panel.
    const checked = [
      ...panel.querySelectorAll<HTMLElement>('[role="menuitemradio"][aria-checked="true"]'),
    ].map((item) => (item.textContent ?? "").trim());
    // The checked destination is this card's status; the checked agent is its
    // (absent) assignee. Submenu lists are rebuilt per card, so the identity
    // assertion above covers the menu's own controls, not these items.
    expect(checked).toContain("Unassigned");
    requireButton(panel, "Edit ticket").click();
    expect(state.editingCardId).toBe("second");
  }
});

it("retires a filtered card's menu before another card can receive its actions", () => {
  const { state, container, renderView } = createFactoryView({ canWrite: true });
  state.cards = [
    createFactoryCard({ id: "first", title: "First card" }),
    createFactoryCard({ id: "second", title: "Second card" }),
  ];
  renderView();
  const panel = openCardMenu(container);
  const trigger = requireButton(container, "Ticket actions");
  const hide = vi.spyOn(panel, "hidePopover");
  state.query = "Second card";
  renderView();
  expect(hide).toHaveBeenCalled();
  expect(trigger.isConnected).toBe(false);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(panel.isConnected).toBe(true);
  expect(panel.closest(".factory-card")).toBeNull();
  expect(panel.parentElement?.classList.contains("factory-main")).toBe(true);
  expect(state.draftOpen).toBe(false);
  expect(openCardMenu(container)).toBe(panel);
  requireButton(panel, "Edit ticket").click();
  expect(state.editingCardId).toBe("second");
});

it.each(["View details", "Edit ticket"])("keeps the menu inert behind %s", (action) => {
  const { state, container, renderView } = createFactoryView({ canWrite: true });
  state.cards = [createFactoryCard({ id: "first", title: "First card" })];
  renderView();
  const panel = openCardMenu(container);
  const parent = expectDefined(panel.parentElement, "menu parent");
  const hide = vi.spyOn(panel, "hidePopover");
  requireButton(panel, action).click();
  renderView();
  expect(hide).toHaveBeenCalled();
  expect(panel.parentElement).toBe(parent);
  expect(parent.hasAttribute("inert")).toBe(true);
  expect(parent.getAttribute("aria-hidden")).toBe("true");
  const dialog = expectDefined(
    container.querySelector(".factory-detail, .factory-draft"),
    "active card dialog",
  );
  expect(dialog.closest("[inert]")).toBeNull();
});

it("owns separate menus for simultaneous views and removes its panel on disposal", () => {
  const first = createLoadedFactoryState();
  const firstContainer = document.createElement("div");
  document.body.append(firstContainer);
  const second = createFactoryView({ canWrite: true });
  first.state.cards = [createFactoryCard({ id: "same", title: "First view" })];
  second.state.cards = [createFactoryCard({ id: "same", title: "Second view" })];
  const dispose = render(
    () =>
      createComponent(FactoryView, createFactoryRenderProps(first.host, { canWrite: true })),
    firstContainer,
  );
  onTestFinished(() => {
    dispose();
    firstContainer.remove();
  });
  flush();
  second.renderView();
  const firstPanel = openCardMenu(firstContainer);
  const secondPanel = openCardMenu(second.container);
  expect(firstPanel).not.toBe(secondPanel);
  requireButton(secondPanel, "Edit ticket").click();
  expect(second.state.draftOpen).toBe(true);
  expect(first.state.draftOpen).toBe(false);
  dispose();
  expect(firstPanel.isConnected).toBe(false);
  expect(firstContainer.querySelector(".factory-card__action-menu-panel")).toBeNull();
  expect(second.state.editingCardId).toBe("same");
});

it("offers one unassigned entry and one entry per agent in the assign submenu", () => {
  const { state, container, renderView } = createFactoryView({
    canWrite: true,
    agentsList: {
      defaultId: "main",
      agents: [
        { id: "main", name: "Asistente" },
        { id: "programador", name: "Programador" },
      ],
    },
  });
  state.cards = [createFactoryCard({ id: "a1", title: "Unassigned ticket" })];
  renderView();
  const panel = openCardMenu(container);
  const assign = [...panel.querySelectorAll("details")].find((node) =>
    (node.textContent ?? "").includes("Assign agent"),
  );
  expect(assign).toBeDefined();
  const labels = [...assign!.querySelectorAll('[role="menuitemradio"]')].map((item) =>
    (item.textContent ?? "").trim(),
  );
  // "Unassigned" is its own action; the picker must not repeat it as a second
  // entry that would do nothing when clicked (ob-3i5.48).
  expect(labels.filter((label) => label.toLowerCase().includes("unassigned"))).toEqual([
    expect.stringContaining("Unassigned"),
  ]);
  expect(labels).toContain("Programador");
  // The default agent appears once, even though it is also the fallback label.
  expect(labels.filter((label) => label.includes("Asistente"))).toHaveLength(1);
});

it("prepares the shared panel for the card whose trigger was pressed", () => {
  const { state, container, renderView } = createFactoryView({ canWrite: true });
  state.cards = [
    createFactoryCard({ id: "first", title: "First card", status: "open" }),
    createFactoryCard({ id: "second", title: "Second card", status: "in_progress" }),
  ];
  renderView();
  const rows = container.querySelectorAll(".factory-card");
  const trigger = expectDefined(
    rows[1]?.querySelector<HTMLButtonElement>(".factory-card__menu-trigger"),
    "second trigger",
  );
  // The popover opens on click, so the shared panel has to learn which card it
  // belongs to before that: pointerdown, not click (ob-3i5.49).
  trigger.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  flush();
  const panel = expectDefined(
    container.querySelector(".factory-card__action-menu-panel"),
    "menu panel",
  );
  const checked = [
    ...panel.querySelectorAll<HTMLElement>('[role="menuitemradio"][aria-checked="true"]'),
  ].map((item) => (item.textContent ?? "").trim());
  expect(checked.join(" ")).toContain("In progress");
});
