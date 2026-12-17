import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";
import { createFactoryCard as makeCard } from "../../lib/workboard/test/index-helpers.ts";
import { viewStorageKey, serializeView } from "../../lib/workboard/view-persistence.ts";
import {
  serializeStore,
  storeStorageKey,
} from "../../lib/workboard/store-selection.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { mountPage } from "./workboard-page.test-support.ts";

const stores = [
  { id: "alpha", name: "Alpha store", description: "Primary store" },
  { id: "beta", name: "Beta store", icon: "kanban" },
] as const;

function storeKey(host: ReturnType<typeof factoryTestHost>["host"]) {
  return storeStorageKey({
    pluginId: host.pluginId,
    profile: host.connection.assistantAgentId,
    surface: host.basePath,
  });
}

function viewKey(host: ReturnType<typeof factoryTestHost>["host"], workspace: string) {
  return viewStorageKey({
    pluginId: host.pluginId,
    profile: host.connection.assistantAgentId,
    workspace,
    surface: host.basePath,
  });
}

/**
 * Two stores whose reads answer from the selected one. Every card id carries
 * its store id, so a leak is visible instead of plausible.
 */
function twoStorePage(options: {
  selected?: string[];
  cardsByStore?: Record<string, unknown[]>;
  columnsByStore?: Record<string, { hideEmpty: boolean; autoCollapseEmpty: boolean }>;
  descriptionsByStore?: Record<string, string>;
  commentsByStore?: Record<string, string>;
} = {}) {
  const host = factoryTestHost().host;
  if (!window.localStorage.getItem(storeKey(host))) {
    window.localStorage.setItem(storeKey(host), serializeStore("alpha"));
  }
  const active = { current: "alpha" };
  const selected = options.selected ?? [];
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "factory.cards.list") {
      const cards =
        options.cardsByStore?.[active.current] ?? [
          makeCard({ id: `${active.current}-1`, title: `${active.current} card` }),
        ];
      return { workspaceId: active.current, cards };
    }
    if (method === "factory.cards.create") {
      const card = makeCard({
        id: `${active.current}-created`,
        title: typeof params?.title === "string" ? params.title : "Created card",
      });
      options.cardsByStore?.[active.current]?.push(card);
      return { card };
    }
    if (method === "factory.cards.get") {
      return {
        issue: {
          description: options.descriptionsByStore?.[active.current],
        },
      };
    }
    if (method === "factory.cards.comments") {
      const text = options.commentsByStore?.[active.current];
      return {
        comments: text
          ? [{ id: "same-comment-id", text, createdAt: "2026-01-01T00:00:00Z" }]
          : [],
      };
    }
    return {};
  });
  const requestTransport = Object.assign({ request }, {
    workspaceId: () => active.current,
  });
  const page = mountPage({
    connected: true,
    options: {
      requestTransport,
      stores: {
        list: async () =>
          stores.map((store) => ({
            ...store,
            ...(options.columnsByStore?.[store.id]
              ? { columns: options.columnsByStore[store.id] }
              : {}),
          })),
        select: (workspaceId: string) => {
          active.current = workspaceId;
          selected.push(workspaceId);
        },
      },
    },
  });
  return { page, active, selected, request };
}

function openLayoutTab(container: Element) {
  const tab = [...container.querySelectorAll<HTMLButtonElement>(
    '.factory-settings-page [role="tab"]',
  )].find((button) => button.textContent?.trim() === "Board layout");
  tab?.click();
}

function openDashboardSettings(container: Element) {
  const item = [...container.querySelectorAll<HTMLButtonElement>(
    ".factory-settings-menu button[role=menuitem]",
  )].find((button) => button.textContent?.trim() === "Dashboard settings");
  item?.click();
}

function picker(page: ReturnType<typeof mountPage>) {
  const element = page.container.querySelector<HTMLElement>(
    ".factory-store-switcher [data-test-select-picker]",
  );
  expect(element, "store picker").not.toBeNull();
  return element as HTMLElement & { onSelect?: (value: string) => void };
}

describe("store switcher", () => {
  it("shows one store, then routes the next read to the chosen one", async () => {
    const { page, active, selected } = twoStorePage();
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(selected).toEqual(["alpha"]);
    expect(page.factory.state.workspaceId).toBe("alpha");
    expect(page.factory.state.cards.map((card) => card.id)).toEqual(["alpha-1"]);

    picker(page).onSelect?.("beta");

    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("beta"));
    await waitForFast(() =>
      expect(page.factory.state.cards.map((card) => card.id)).toEqual(["beta-1"]),
    );
    expect(active.current).toBe("beta");
    expect(page.factory.state.workspaceId).toBe("beta");
    // The previous store's card is gone, not merged into the new board.
    expect(page.factory.state.cards.some((card) => card.id === "alpha-1")).toBe(false);
  });

  it("shows an unavailable store with its actionable error", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("alpha"));
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: {
          request: async () => ({ workspaceId: "alpha", cards: [] }),
        },
        stores: {
          list: async () => [
            { id: "alpha", name: "Alpha store", availability: "available" },
            {
              id: "beta",
              name: "Beta store",
              availability: "unavailable",
              availabilityError: {
                code: "timeout",
                message: "The configured store did not answer in time; repair it or retry.",
              },
            },
          ],
          select: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

    const element = picker(page) as HTMLElement & {
      options: readonly { value: string; description?: string }[];
    };
    expect(element.options.find((option) => option.value === "beta")?.description)
      .toContain("did not answer in time");
  });

  it("keeps an active optimistic update in the store where it began", async () => {
    const { page, selected } = twoStorePage({
      cardsByStore: {
        alpha: [makeCard({ id: "shared-1", title: "Alpha optimistic title", status: "open" })],
        beta: [makeCard({ id: "shared-1", title: "Beta title", status: "blocked" })],
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    page.factory.state.busyCardIds.add("shared-1");

    picker(page).onSelect?.("beta");

    expect(page.factory.state.workspaceId).toBe("alpha");
    expect(page.factory.state.cards[0]?.title).toBe("Alpha optimistic title");
    expect(selected).toEqual(["alpha"]);
    await waitForFast(() =>
      expect(page.factory.state.error).toContain("before switching stores"),
    );

    page.factory.state.busyCardIds.clear();
    picker(page).onSelect?.("beta");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("beta"));
    await waitForFast(() => expect(page.factory.state.cards[0]?.title).toBe("Beta title"));
  });

  it("switches repeatedly without leaking same-id cards between stores", async () => {
    const { page } = twoStorePage({
      cardsByStore: {
        alpha: [makeCard({ id: "same-1", title: "Alpha same id" })],
        beta: [makeCard({ id: "same-1", title: "Beta same id" })],
      },
    });
    await waitForFast(() => expect(page.factory.state.cards[0]?.title).toBe("Alpha same id"));

    for (const [workspace, title] of [
      ["beta", "Beta same id"],
      ["alpha", "Alpha same id"],
      ["beta", "Beta same id"],
    ] as const) {
      picker(page).onSelect?.(workspace);
      await waitForFast(() => expect(page.factory.state.workspaceId).toBe(workspace));
      await waitForFast(() => expect(page.factory.state.cards).toMatchObject([
        { id: "same-1", title },
      ]));
    }
  });

  it("offers an explicit all-stores mode without making it the default", async () => {
    const { page, selected } = twoStorePage();
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(selected).toEqual(["alpha"]);

    picker(page).onSelect?.("__all_stores__");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("__all_stores__"));
    expect(selected).toEqual(["alpha", "__all_stores__"]);
  });

  it("restores the store that was last open", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("beta"));
    const { page, selected } = twoStorePage();
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(selected).toEqual(["beta"]);
    expect(page.factory.state.workspaceId).toBe("beta");
  });

  it("requires a choice when the saved store is gone and several remain", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("removed-store"));
    const { page, selected } = twoStorePage();
    await waitForFast(() => expect(page.container.querySelector(".factory-store-switcher")).not.toBeNull());
    expect(selected).toEqual([]);
    expect(page.factory.state.workspaceId).toBeUndefined();
    expect(page.factory.state.cards).toEqual([]);
    expect(picker(page)).not.toBeNull();
  });

  it("waits for an explicit allowed store after authorization exposes multiple stores", async () => {
    let available: (typeof stores)[number][] = [];
    const request = vi.fn(async () => ({ workspaceId: "beta", cards: [] }));
    const select = vi.fn();
    const list = vi.fn(async () => available);
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: { request },
        stores: { list, select },
      },
    });
    await waitForFast(() => expect(list).toHaveBeenCalledOnce());
    expect(request).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();

    available = [...stores];
    page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await waitForFast(() => expect(picker(page)).not.toBeNull());
    expect(request).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();

    picker(page).onSelect?.("beta");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("beta"));
    await waitForFast(() => expect(request).toHaveBeenCalled());
    expect(select).toHaveBeenCalledExactlyOnceWith("beta");
  });

  it("keeps filters per store", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(
      viewKey(host, "beta"),
      serializeView({ version: 1, query: "only-beta" }),
    );
    const { page } = twoStorePage();
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.query).toBe("");

    picker(page).onSelect?.("beta");
    await waitForFast(() => expect(page.factory.state.query).toBe("only-beta"));

    picker(page).onSelect?.("alpha");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("alpha"));
    await waitForFast(() => expect(page.factory.state.query).toBe(""));
  });

  it("keeps colliding board, card and detail state isolated over repeated switches", async () => {
    const sharedCard = (store: string, status: "open" | "blocked") => makeCard({
      id: "shared-1",
      title: `${store} title`,
      status,
      metadata: {
        tickets: {
          status,
          type: "task",
          boardId: "shared-board",
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 1,
        },
      },
    });
    const { page, request } = twoStorePage({
      cardsByStore: {
        alpha: [sharedCard("alpha", "open")],
        beta: [sharedCard("beta", "blocked")],
      },
      descriptionsByStore: {
        alpha: "alpha-only description",
        beta: "beta-only description",
      },
      commentsByStore: {
        alpha: "alpha-only comment",
        beta: "beta-only comment",
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

    const openCurrentDetail = async (description: string, comment: string) => {
      page.factory.state.detailCardId = "shared-1";
      page.factory.notify();
      await waitForFast(() => expect(page.container.querySelector(".factory-detail")).not.toBeNull());
      await waitForFast(() => expect(page.container.textContent).toContain(description));
      await waitForFast(() => expect(page.container.textContent).toContain(comment));
    };

    expect(page.factory.state.cards.map((card) => card.id)).toEqual(["shared-1"]);
    expect(page.factory.state.cards[0]?.status).toBe("open");
    expect(page.factory.state.cards[0]?.metadata?.tickets?.boardId).toBe("shared-board");
    await openCurrentDetail("alpha-only description", "alpha-only comment");

    picker(page).onSelect?.("beta");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("beta"));
    await waitForFast(() => expect(page.factory.state.cards[0]?.status).toBe("blocked"));
    expect(page.factory.state.detailCardId).toBeNull();
    expect(page.container.textContent).not.toContain("alpha-only description");
    await openCurrentDetail("beta-only description", "beta-only comment");

    picker(page).onSelect?.("alpha");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("alpha"));
    await waitForFast(() => expect(page.factory.state.cards[0]?.status).toBe("open"));
    expect(page.factory.state.detailCardId).toBeNull();
    await openCurrentDetail("alpha-only description", "alpha-only comment");

    expect(request.mock.calls.filter(([method]) => method === "factory.cards.comments"))
      .toHaveLength(2);
  });

  it("says a new store has no boards instead of showing another store's", async () => {
    const { page } = twoStorePage({
      cardsByStore: { alpha: [makeCard({ id: "alpha-1" })], beta: [] },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    picker(page).onSelect?.("beta");
    await waitForFast(() =>
      expect(page.container.textContent ?? "").toContain("This store has no boards yet"),
    );
    expect(page.container.textContent ?? "").not.toContain("alpha-1");
  });

  it("creates the first ticket in the explicitly selected empty store", async () => {
    const { page, request } = twoStorePage({
      cardsByStore: { alpha: [makeCard({ id: "alpha-1" })], beta: [] },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    picker(page).onSelect?.("beta");
    await waitForFast(() =>
      expect(page.container.textContent ?? "").toContain("This store has no boards yet"),
    );

    (page.container.querySelector(".factory-create") as HTMLButtonElement).click();
    const ticket = await waitForFast(() => {
      const entry = [...page.container.querySelectorAll<HTMLButtonElement>(
        '.factory-create-menu [role="menuitem"]',
      )].find((item) => item.textContent?.trim() === "New ticket");
      expect(entry).toBeDefined();
      return entry!;
    });
    ticket.click();
    const title = await waitForFast(() => {
      const input = page.container.querySelector<HTMLInputElement>(".factory-draft__title");
      expect(input).not.toBeNull();
      return input!;
    });
    title.value = "First beta ticket";
    title.dispatchEvent(new InputEvent("input", { bubbles: true }));
    page.container.querySelector<HTMLFormElement>(".factory-draft")!
      .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));

    await waitForFast(() =>
      expect(page.factory.state.cards.map((card) => card.id)).toEqual(["beta-created"]),
    );
    expect(page.factory.state.workspaceId).toBe("beta");
    expect(request).toHaveBeenCalledWith(
      "factory.cards.create",
      expect.objectContaining({ title: "First beta ticket" }),
    );
  });

  it("seeds each board from its store's empty-column setting", async () => {
    const { page } = twoStorePage({
      columnsByStore: {
        alpha: { hideEmpty: false, autoCollapseEmpty: false },
        beta: { hideEmpty: true, autoCollapseEmpty: false },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.emptyColumnMode).toBe("show");

    picker(page).onSelect?.("beta");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("beta"));
    expect(page.factory.state.emptyColumnMode).toBe("hide");
  });

  it("applies a store setting over a saved mode that predates explicit choices", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(
      viewKey(host, "alpha"),
      serializeView({ version: 1, emptyColumnMode: "collapse" }),
    );
    const { page } = twoStorePage({
      columnsByStore: { alpha: { hideEmpty: false, autoCollapseEmpty: false } },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.emptyColumnMode).toBe("show");
  });

  it("keeps an explicit personal mode over the store setting", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(
      viewKey(host, "alpha"),
      serializeView({ version: 1, emptyColumnMode: "collapse", emptyColumnModeExplicit: true }),
    );
    const { page } = twoStorePage({
      columnsByStore: { alpha: { hideEmpty: false, autoCollapseEmpty: false } },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.emptyColumnMode).toBe("collapse");
    expect(page.factory.state.emptyColumnModeTouched).toBe(true);
  });

  it("applies a saved store setting to the mounted board immediately", async () => {
    const save = vi.fn(async () => ({
      name: "Alpha store",
      icon: "layers",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    }));
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async () => ({ workspaceId: "alpha", cards: [] }) },
        stores: {
          list: async () => [
            { id: "alpha", name: "Alpha store", columns: { hideEmpty: false, autoCollapseEmpty: false } },
          ],
          select: vi.fn(),
        },
        store: { save },
        dashboardSettings: {
          read: async () => ({ workspaceId: "alpha", sources: {} }),
          update: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.emptyColumnMode).toBe("show");

    openDashboardSettings(page.container);
    await waitForFast(() =>
      expect(page.container.querySelector(".factory-settings-page")).not.toBeNull());
    openLayoutTab(page.container);
    await waitForFast(() =>
      expect(page.container.querySelector("#factory-setting-empty-columns")).not.toBeNull());
    const select = page.container.querySelector<HTMLSelectElement>(
      "#factory-setting-empty-columns",
    )!;
    select.value = "hide";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const submit = page.container.querySelector<HTMLButtonElement>(
      ".factory-settings-page__actions button[type=submit]",
    )!;
    await waitForFast(() => expect(submit.disabled).toBe(false));
    submit.click();

    await waitForFast(() => expect(save).toHaveBeenCalled());
    await waitForFast(() => expect(page.factory.state.emptyColumnMode).toBe("hide"));
  });

  it("does not let a store save override an explicit personal mode", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(
      viewKey(host, "alpha"),
      serializeView({ version: 1, emptyColumnMode: "collapse", emptyColumnModeExplicit: true }),
    );
    const save = vi.fn(async () => ({
      name: "Alpha store",
      icon: "layers",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    }));
    const page = mountPage({
      connected: true,
      options: {
        canWrite: true,
        requestTransport: { request: async () => ({ workspaceId: "alpha", cards: [] }) },
        stores: {
          list: async () => [
            { id: "alpha", name: "Alpha store", columns: { hideEmpty: false, autoCollapseEmpty: false } },
          ],
          select: vi.fn(),
        },
        store: { save },
        dashboardSettings: {
          read: async () => ({ workspaceId: "alpha", sources: {} }),
          update: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.emptyColumnMode).toBe("collapse");

    openDashboardSettings(page.container);
    await waitForFast(() =>
      expect(page.container.querySelector(".factory-settings-page")).not.toBeNull());
    openLayoutTab(page.container);
    await waitForFast(() =>
      expect(page.container.querySelector("#factory-setting-empty-columns")).not.toBeNull());
    const select = page.container.querySelector<HTMLSelectElement>(
      "#factory-setting-empty-columns",
    )!;
    select.value = "hide";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    const submit = page.container.querySelector<HTMLButtonElement>(
      ".factory-settings-page__actions button[type=submit]",
    )!;
    await waitForFast(() => expect(submit.disabled).toBe(false));
    submit.click();

    await waitForFast(() => expect(save).toHaveBeenCalled());
    await waitForFast(() => expect(page.factory.state.emptyColumnMode).toBe("collapse"));
  });

  it("only offers the switcher when more than one store is available", async () => {
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: { request: async () => ({ workspaceId: "alpha", cards: [] }) },
        stores: { list: async () => [{ id: "alpha", name: "Only store" }], select: () => undefined },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.container.querySelector(".factory-store-switcher")).toBeNull();
  });

  it("reconciles store presentation after one-to-many and two-to-one refreshes", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("alpha"));
    let available = [{ id: "alpha", name: "Alpha store" }];
    const selected: string[] = [];
    const active = { current: "alpha" };
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: {
          request: async () => ({
            workspaceId: active.current,
            cards: [makeCard({ id: `${active.current}-1`, title: `${active.current} card` })],
          }),
        },
        stores: {
          list: async () => available,
          select: (workspaceId) => {
            active.current = workspaceId;
            selected.push(workspaceId);
          },
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.container.querySelector(".factory-store-switcher")).toBeNull();

    available = [available[0]!, { id: "beta", name: "Beta store" }];
    page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await waitForFast(() => expect(picker(page)).not.toBeNull());
    await waitForFast(() => expect(page.factory.state.refreshing).toBe(false));
    expect(page.factory.state.workspaceId).toBe("alpha");

    picker(page).onSelect?.("beta");
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("beta"));
    await waitForFast(() => expect(page.factory.state.loading).toBe(false));
    available = [available[0]!];
    page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("alpha"));
    await waitForFast(() =>
      expect(page.factory.state.cards.map((card) => card.id)).toEqual(["alpha-1"]));
    expect(selected.at(-1)).toBe("alpha");
    expect(page.container.querySelector(".factory-store-switcher")).toBeNull();
    expect(page.container.textContent).not.toContain("beta-1");
  });

  it("clears cards and selection when the active store disappears among several", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("beta"));
    let available = [
      { id: "alpha", name: "Alpha store" },
      { id: "beta", name: "Beta store" },
      { id: "gamma", name: "Gamma store" },
    ];
    const active = { current: "beta" };
    const request = vi.fn(async () => ({
      workspaceId: active.current,
      cards: [makeCard({ id: `${active.current}-1`, title: `${active.current} card` })],
    }));
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: { request },
        stores: {
          list: async () => available,
          select: (workspaceId) => { active.current = workspaceId; },
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.cards.map((card) => card.id)).toEqual(["beta-1"]);

    available = [available[0]!, available[2]!];
    const reads = request.mock.calls.length;
    page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
    await waitForFast(() => expect(page.factory.state.workspaceId).toBeUndefined());
    expect(page.factory.state.cards).toEqual([]);
    expect(request).toHaveBeenCalledTimes(reads);
    expect(picker(page)).not.toBeNull();
  });

  it("treats an active store id rename as removal instead of redirecting to its replacement", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("beta"));
    let available = [
      { id: "alpha", name: "Alpha store" },
      { id: "beta", name: "Beta store" },
      { id: "gamma", name: "Gamma store" },
    ];
    const active = { current: "beta" };
    const request = vi.fn(async () => ({
      workspaceId: active.current,
      cards: [makeCard({ id: `${active.current}-1`, title: `${active.current} card` })],
    }));
    const select = vi.fn((workspaceId: string) => { active.current = workspaceId; });
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: { request },
        stores: {
          list: async () => available,
          select,
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.cards.map((card) => card.id)).toEqual(["beta-1"]);

    available = [
      available[0]!,
      { id: "renamed-beta", name: "Renamed Beta store" },
      available[2]!,
    ];
    const reads = request.mock.calls.length;
    page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();

    await waitForFast(() => expect(page.factory.state.workspaceId).toBeUndefined());
    expect(page.factory.state.cards).toEqual([]);
    expect(request).toHaveBeenCalledTimes(reads);
    expect(select.mock.calls.map(([workspaceId]) => workspaceId)).toEqual(["beta"]);
    expect(page.container.textContent).not.toContain("beta-1");
    expect(page.container.textContent).not.toContain("renamed-beta-1");
  });

  it("revalidates the active store when the connection returns", async () => {
    const host = factoryTestHost().host;
    window.localStorage.setItem(storeKey(host), serializeStore("beta"));
    let available = [
      { id: "alpha", name: "Alpha store" },
      { id: "beta", name: "Beta store" },
    ];
    const active = { current: "beta" };
    const list = vi.fn(async () => available);
    const page = mountPage({
      connected: true,
      options: {
        requestTransport: {
          request: async () => ({
            workspaceId: active.current,
            cards: [makeCard({ id: `${active.current}-1` })],
          }),
        },
        stores: {
          list,
          select: (workspaceId) => { active.current = workspaceId; },
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));

    available = [available[0]!];
    page.fixture.connection.connected = false;
    page.fixture.notify();
    page.fixture.connection.connected = true;
    page.fixture.notify();

    await waitForFast(() => expect(page.factory.state.workspaceId).toBe("alpha"));
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    expect(page.factory.state.cards.map((card) => card.id)).toEqual(["alpha-1"]);
    expect(list).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]).toEqual([true]);
  });
});
