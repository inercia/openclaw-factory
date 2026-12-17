import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { expect, it, vi } from "vitest";
import { createFactoryCard as makeCard } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import type { SelectPicker } from "./view.test-support.ts";
import { mountPage } from "./workboard-page.test-support.ts";

/**
 * ticket: the toolbar's assignee control filters this board. It is ticket-local on
 * purpose: the Gateway agent scope is a different application context, so the
 * control must never call host.agents.setScope (ob-9tz).
 */
function mountBoard() {
  const page = mountPage({ boardId: "one" });
  const state = page.factory.state;
  const board = { automation: { boardId: "one" } };
  const writer = makeCard({ id: "w1", title: "Writer ticket", agentId: "writer", metadata: board });
  const other = makeCard({ id: "m1", title: "Other ticket", agentId: "main", metadata: board });
  const free = makeCard({ id: "u1", title: "Free ticket", metadata: board });
  page.cards([writer, other, free]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  return { page, state, cards: [writer, other, free] };
}

function titles(page: ReturnType<typeof mountBoard>["page"]) {
  return [...page.container.querySelectorAll(".factory-card h3")].map((node) =>
    (node.textContent ?? "").trim(),
  );
}

async function assigneePicker(page: ReturnType<typeof mountBoard>["page"]) {
  return waitForFast(() =>
    expectDefined(
      [...page.container.querySelectorAll<SelectPicker>("[data-test-select-picker]")].find(
        (picker) => picker.accessibleLabel === "Agent",
      ),
      "assignee picker",
    ),
  );
}

it("filters the board by assignee without touching the Gateway agent scope", async () => {
  const { page, state } = mountBoard();
  await waitForFast(() => expect(state.loaded).toBe(true));
  // The scope setter is the side effect this control must never reach.
  const setScope = vi.spyOn(page.fixture.host.agents, "setScope");

  expect(titles(page).sort()).toEqual(["Free ticket", "Other ticket", "Writer ticket"]);

  const picker = await assigneePicker(page);
  picker.onSelect("writer");
  await waitForFast(() => expect(state.agentFilter).toBe("writer"));
  await waitForFast(() => expect(titles(page)).toEqual(["Writer ticket"]));

  expect(setScope).not.toHaveBeenCalled();
});

it("offers All and Unassigned, and Unassigned means no explicit assignee", async () => {
  const { page, state } = mountBoard();
  await waitForFast(() => expect(state.loaded).toBe(true));
  const picker = await assigneePicker(page);
  expect(picker.options?.map((option) => option.value)).toEqual([
    "all",
    "default",
    "main",
    "writer",
  ]);

  // Unassigned is the unassigned bucket, not the configured default agent.
  picker.onSelect("default");
  await waitForFast(() => expect(titles(page)).toEqual(["Free ticket"]));

  picker.onSelect("all");
  await waitForFast(() => expect(titles(page)).toHaveLength(3));
  expect(state.agentFilter).toBe("all");
});

it("shows the choice as a removable chip and keeps it across a reload", async () => {
  const { page, state, cards } = mountBoard();
  await waitForFast(() => expect(state.loaded).toBe(true));
  const picker = await assigneePicker(page);
  picker.onSelect("writer");
  await waitForFast(() => expect(state.agentFilter).toBe("writer"));

  const chip = await waitForFast(() =>
    expectDefined(
      [...page.container.querySelectorAll(".factory-filter-chip")].find((node) =>
        (node.textContent ?? "").toLowerCase().includes("writer"),
      ),
      "assignee chip",
    ),
  );

  // A snapshot refresh keeps the filter: it is board state, not a load result.
  page.cards([...cards]);
  page.fixture.notify();
  await waitForFast(() => expect(titles(page)).toEqual(["Writer ticket"]));
  expect(state.agentFilter).toBe("writer");

  chip.querySelector<HTMLButtonElement>(".factory-filter-chip__remove")!.click();
  await waitForFast(() => expect(state.agentFilter).toBe("all"));
  await waitForFast(() => expect(titles(page)).toHaveLength(3));
});
