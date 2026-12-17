import "../../test/dom.setup.ts";
import { expect, it, vi } from "vitest";
import { createFactoryCard as makeCard } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { viewStorageKey, serializeView } from "../../lib/workboard/view-persistence.ts";
import { mountPage } from "./workboard-page.test-support.ts";

/**
 * ticket: the viewer remembers how it was left (ob-3i5.24). Storage is the real
 * browser one, so the test exercises the key, the write and the read together.
 */
function keyFor(page: ReturnType<typeof mountPage>, workspace: string | null = null) {
  return viewStorageKey({
    pluginId: page.fixture.host.pluginId,
    profile: page.fixture.host.connection.assistantAgentId,
    workspace,
    surface: page.fixture.host.basePath,
  });
}

function seed(page: ReturnType<typeof mountPage>, view: Record<string, unknown>) {
  window.localStorage.setItem(keyFor(page), serializeView({ version: 1, ...view }));
}

function epicCard(id: string, title: string, boardId = "one") {
  return makeCard({
    id,
    title,
    metadata: {
      tickets: {
        status: "open",
        type: "epic",
        boardId,
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

function childCard(
  id: string,
  title: string,
  parentId: string,
  boardId = "one",
  status = "open",
) {
  return makeCard({
    id,
    title,
    status,
    metadata: {
      tickets: {
        status,
        type: "task",
        boardId,
        parentId,
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

function epicToggle(page: ReturnType<typeof mountPage>): HTMLButtonElement {
  const button = page.container.querySelector<HTMLButtonElement>(".factory-card__epic-toggle");
  if (!button) throw new Error("epic toggle not found");
  return button;
}

function cardRow(page: ReturnType<typeof mountPage>, id: string): HTMLElement | null {
  return page.container.querySelector<HTMLElement>(
    `.factory-column__item[data-card-id="${id}"]`,
  );
}

it("restores the saved view on mount instead of the default board", async () => {
  const page = mountPage({ boardId: "one" });
  seed(page, {
    agentFilter: "writer",
    query: "parser",
    statusFilter: ["open", "blocked"],
    layout: "compact",
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
  await waitForFast(() => expect(page.factory.state.agentFilter).toBe("writer"));
  expect(page.factory.state.query).toBe("parser");
  expect([...page.factory.state.statusFilter].sort()).toEqual(["blocked", "open"]);
  expect(page.factory.state.layout).toBe("compact");
});

it("remembers changes for the next visit and ignores unknown references", async () => {
  const page = mountPage({ boardId: "one" });
  page.cards([makeCard({ id: "w1", agentId: "writer" })]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

  page.factory.state.agentFilter = "writer";
  page.factory.state.query = "ticket";
  page.factory.notify();
  await waitForFast(() =>
    expect(window.localStorage.getItem(keyFor(page)) ?? "").toContain('"agentFilter":"writer"'),
  );

  // A saved board that no longer exists must fall back, not filter everything out.
  const stale = mountPage({ boardId: "one" });
  seed(stale, { boardFilter: "deleted-board", agentFilter: "gone-agent", query: "kept" });
  stale.fixture.connection.connected = true;
  stale.fixture.notify();
  await waitForFast(() => expect(stale.factory.state.loaded).toBe(true));
  expect(stale.factory.state.boardFilter).not.toBe("deleted-board");
  expect(stale.factory.state.agentFilter).toBe("all");
  expect(stale.factory.state.query).toBe("kept");
});

it("falls back to defaults when the saved state is unusable", async () => {
  const page = mountPage({ boardId: "one" });
  window.localStorage.setItem(keyFor(page), "{broken json");
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
  expect(page.factory.state.agentFilter).toBe("all");
  expect(page.factory.state.query).toBe("");
  expect(page.factory.state.statusFilter.size).toBe(0);
});

it("survives a storage that refuses to write", async () => {
  const page = mountPage({ boardId: "one" });
  const setItem = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
    throw new Error("quota");
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
  page.factory.state.query = "still works";
  page.factory.notify();
  await waitForFast(() => expect(page.factory.state.query).toBe("still works"));
  setItem.mockRestore();
});

it("restores the explicit column choices with the rest of the view", async () => {
  const page = mountPage({ boardId: "one" });
  seed(page, { collapsedColumns: ["closed"], expandedColumns: ["blocked"] });
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
  await waitForFast(() => expect(page.factory.state.collapsedStatuses.has("closed")).toBe(true));
  expect(page.factory.state.expandedEmptyStatuses.has("blocked")).toBe(true);
});

it("saves a manual collapse so the next visit keeps it", async () => {
  const page = mountPage({ boardId: "one" });
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

  page.factory.state.collapsedStatuses.add("closed");
  page.factory.state.expandedEmptyStatuses.add("blocked");
  page.factory.notify();
  await waitForFast(() =>
    expect(window.localStorage.getItem(keyFor(page)) ?? "").toContain('"collapsedColumns":["closed"]'),
  );
  expect(window.localStorage.getItem(keyFor(page)) ?? "").toContain('"expandedColumns":["blocked"]');
});

it("restores a collapsed epic with only same-column children hidden", async () => {
  const page = mountPage({ boardId: "one" });
  page.cards([
    epicCard("epic", "Epic ticket"),
    childCard("child", "Child ticket", "epic"),
    childCard("cross-column", "Blocked ticket", "epic", "one", "blocked"),
  ]);
  seed(page, { collapsedEpics: { one: ["epic"] } });
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
  await waitForFast(() => expect(page.factory.state.collapsedEpicIds.has("epic")).toBe(true));
  expect(page.container.textContent).toContain("Epic ticket");
  expect(cardRow(page, "child")).toBeNull();
  expect(cardRow(page, "cross-column")).not.toBeNull();
  expect(epicToggle(page).getAttribute("aria-expanded")).toBe("false");
});

it("keeps an epic collapse after leaving and reopening the board", async () => {
  const cards = [epicCard("epic", "Epic ticket"), childCard("child", "Child ticket", "epic")];
  const page = mountPage({ boardId: "one" });
  page.cards(cards);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

  epicToggle(page).click();
  await waitForFast(() => expect(page.factory.state.collapsedEpicIds.has("epic")).toBe(true));
  await waitForFast(() => expect(cardRow(page, "child")).toBeNull());
  expect(window.localStorage.getItem(keyFor(page)) ?? "").toContain('"collapsedEpics"');
  page.dispose();

  const reopened = mountPage({ boardId: "one" });
  reopened.cards(cards);
  reopened.fixture.connection.connected = true;
  reopened.fixture.notify();
  await waitForFast(() => expect(reopened.factory.state.loaded).toBe(true));
  await waitForFast(() => expect(reopened.factory.state.collapsedEpicIds.has("epic")).toBe(true));
  expect(reopened.container.textContent).toContain("Epic ticket");
  expect(cardRow(reopened, "child")).toBeNull();

  epicToggle(reopened).click();
  await waitForFast(() => expect(reopened.factory.state.collapsedEpicIds.size).toBe(0));
  await waitForFast(() =>
    expect(window.localStorage.getItem(keyFor(reopened)) ?? "").not.toContain('"collapsedEpics"'),
  );
});

it("keeps each board's epic collapse state apart", async () => {
  const page = mountPage({ boardId: "one" });
  page.cards([
    epicCard("epic-one", "Epic on one", "one"),
    childCard("child-one", "Child on one", "epic-one", "one"),
    epicCard("epic-two", "Epic on two", "two"),
    childCard("child-two", "Child on two", "epic-two", "two"),
  ]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

  epicToggle(page).click();
  await waitForFast(() => expect(page.factory.state.collapsedEpicIds.has("epic-one")).toBe(true));

  page.navigate("two");
  await waitForFast(() => expect(page.factory.state.boardFilter).toBe("two"));
  await waitForFast(() => expect(cardRow(page, "child-two")).not.toBeNull());
  expect(page.factory.state.collapsedEpicIds.size).toBe(0);

  epicToggle(page).click();
  await waitForFast(() => expect(page.factory.state.collapsedEpicIds.has("epic-two")).toBe(true));

  page.navigate("one");
  await waitForFast(() => expect(page.factory.state.boardFilter).toBe("one"));
  await waitForFast(() => expect(page.factory.state.collapsedEpicIds.has("epic-one")).toBe(true));
  await waitForFast(() => expect(cardRow(page, "child-one")).toBeNull());
});

