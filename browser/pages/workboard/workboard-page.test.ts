import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import type {
  ControlUiAgentPickerProps,
  ControlUiComponents,
} from "openclaw/plugin-sdk/control-ui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createGatewaySession,
  createFactoryCard,
} from "../../lib/workboard/test/index-helpers.ts";
import { afterFactoryUpdate } from "../../test/settle.ts";
import { openCardMenu } from "./view.test-support.ts";
import {
  mountPage,
  observeSessions,
  openBoardEditor,
  openSessionTab,
  openSessionButton,
  visibleToast,
  sessionPicker,
} from "./workboard-page.test-support.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

it("loads, refreshes, and searches cards through the plugin's authenticated host", async () => {
  const page = mountPage({ connected: true });
  await afterFactoryUpdate(() => expect(page.container.textContent).toContain("Initial card"));
  page.focus();
  expect(document.activeElement).toBe(page.container.querySelector(".factory-search-trigger"));
  page.cards([createFactoryCard({ title: "Updated card" })]);
  page.fixture.emit("plugin.factory.changed", { epoch: "current", revision: 1 });
  await afterFactoryUpdate(() => expect(page.container.textContent).toContain("Updated card"));
  expect(page.container.textContent).not.toContain("Initial card");
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(".factory-search-trigger"),
    "search trigger",
  ).click();
  const input = await afterFactoryUpdate(() => {
    const current = expectDefined(
      page.container.querySelector<HTMLInputElement>("#factory-search-input"),
      "search input",
    );
    expect(document.activeElement).toBe(current);
    return current;
  });
  page.focus();
  expect(document.activeElement).toBe(input);
  input.value = "Updated";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  await afterFactoryUpdate(() => {
    expect(page.factory.state.query).toBe("Updated");
    expect(page.container.querySelector(".factory-filter-chip")?.textContent).toContain(
      "Updated",
    );
  });
  expect(page.container.querySelector("#factory-search-input")).toBe(input);
  expect(document.activeElement).toBe(input);
  input.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  await afterFactoryUpdate(() =>
    expect(document.activeElement).toBe(
      expectDefined(
        page.container.querySelector<HTMLButtonElement>(".factory-search-trigger"),
        "restored search trigger",
      ),
    ),
  );
  expect(page.factory.state.query).toBe("");
});

it("keeps scope writer recoverable after the roster shrinks to one agent", async () => {
  const scope = "writer";
  const page = mountPage();
  page.cards([
    createFactoryCard({ id: "main-card", title: "Main agent task", agentId: "main" }),
    createFactoryCard({ id: "writer-card", title: "Writer agent task", agentId: "writer" }),
  ]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterFactoryUpdate(() =>
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(2),
  );
  page.fixture.host.agents.setScope(scope);
  page.agents([{ id: "main" }]);
  await page.fixture.host.agents.refresh();
  await afterFactoryUpdate(() =>
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(1),
  );
  expect(page.container.textContent).toContain("Writer agent task");
  const picker = expectDefined(
    page.container.querySelector<HTMLElement & ControlUiAgentPickerProps>(
      ".factory-agent-filter [data-test-agent-picker]",
    ),
    "desktop scope picker",
  );
  expect(picker.value).toBe(scope);
  expect(picker.options).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ value: scope, label: scope }),
      expect.objectContaining({ value: "", label: "All agents" }),
    ]),
  );
  picker.onSelect("");
  await afterFactoryUpdate(() =>
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(2),
  );
  expect(page.container.textContent).toContain("Main agent task");
  expect(page.container.textContent).toContain("Writer agent task");
  expect(page.fixture.host.agents.scopeId).toBeNull();
  expect(page.container.querySelector(".factory-scope")).toBeNull();
});

it("clears filters without changing the global agent context", async () => {
  const page = mountPage();
  page.agents([
    { id: "main", name: "Molty" },
    { id: "writer", name: "Writer" },
  ]);
  page.cards([
    createFactoryCard({
      id: "main-high",
      title: "Molty high task",
      agentId: "main",
      priority: "high",
    }),
    createFactoryCard({
      id: "writer-urgent",
      title: "Writer urgent task",
      agentId: "writer",
      priority: "urgent",
    }),
    createFactoryCard({
      id: "writer-low",
      title: "Writer low task",
      agentId: "writer",
      priority: "low",
    }),
  ]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterFactoryUpdate(() =>
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(3),
  );
  for (const priority of ["High", "Urgent"]) {
    expectDefined(
      page.container.querySelector<HTMLInputElement>(
        `.factory-filter-section__options[aria-label="Priority"] label[title="${priority}"] input`,
      ),
      `${priority} priority filter`,
    ).click();
    await afterFactoryUpdate(() =>
      expect(page.factory.state.priorityFilter.size).toBe(priority === "High" ? 1 : 2),
    );
  }
  const picker = expectDefined(
    page.container.querySelector<HTMLElement & ControlUiAgentPickerProps>(
      ".factory-agent-filter [data-test-agent-picker]",
    ),
    "global agent filter",
  );
  picker.onSelect("main");
  await afterFactoryUpdate(() => {
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(1);
    expect(page.container.querySelector('button[aria-label="Filters, 1 active"]')).not.toBeNull();
    expect(
      page.container.querySelector(
        '.factory-filter-chip--mobile button[aria-label="Remove filter: Agent: Molty"]',
      ),
    ).not.toBeNull();
  });
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(".factory-filter-clear"),
    "clear filters",
  ).click();
  expect(page.fixture.host.agents.setScope).toHaveBeenLastCalledWith("main");
  await afterFactoryUpdate(() => {
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(1);
    expect(page.container.querySelector(".factory-board")?.textContent).toContain(
      "Molty high task",
    );
    expect(page.container.querySelector(".factory-board")?.textContent).not.toContain(
      "Writer urgent task",
    );
    expect(page.container.querySelector(".factory-board")?.textContent).not.toContain(
      "Writer low task",
    );
    expect(page.container.querySelector('button[aria-label="Filters, 1 active"]')).toBeNull();
    expect(
      page.container.querySelector(
        '.factory-filter-chip--mobile button[aria-label="Remove filter: Agent: Molty"]',
      ),
    ).not.toBeNull();
  });
  expect(page.factory.state.priorityFilter.size).toBe(0);
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(
      'button[aria-label="Remove filter: Agent: Molty"]',
    ),
    "remove mobile agent scope",
  ).click();
  expect(page.fixture.host.agents.setScope).toHaveBeenLastCalledWith(null);
  await afterFactoryUpdate(() => {
    expect(page.container.querySelectorAll(".factory-card")).toHaveLength(3);
    expect(page.container.querySelector(".factory-filter-chip--mobile")).toBeNull();
  });
});

it("suspends the session summary when its page is hidden and resumes on return", async () => {
  const page = mountPage();
  const session = createGatewaySession({ key: "agent:main:retained", agentId: "main" });
  observeSessions(page, { sessions: [session], hasMore: false });
  Object.assign(page.fixture.host.sessions, { rows: [session] });
  const card = createFactoryCard({ sessionKey: session.key });
  page.cards([card]);
  page.factory.state.detailCardId = card.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await openSessionTab(page);
  const summaries = () => [
    ...page.container.querySelectorAll<HTMLElement & { presented: boolean }>(
      "[data-test-session-summary]",
    ),
  ];
  await afterFactoryUpdate(() =>
    expect(summaries().some((summary) => summary.presented)).toBe(true),
  );
  page.present(false);
  await afterFactoryUpdate(() =>
    expect(summaries().some((summary) => summary.presented)).toBe(false),
  );
  page.fixture.emit("session.message", { sessionKey: session.key, agentId: "main" });
  await Promise.resolve();
  expect(summaries().some((summary) => summary.presented)).toBe(false);
  page.present(true);
  await afterFactoryUpdate(() =>
    expect(summaries().some((summary) => summary.presented)).toBe(true),
  );
});

it("resolves an open subagent:factory-default-writer card independently of the filtered session roster", async () => {
  const link = "subagent:factory-default-writer";
  const key = "agent:writer:subagent:factory-default-writer";
  const page = mountPage();
  const session = createGatewaySession({ key, agentId: "writer" });
  const primaryRows = [createGatewaySession({ key: "global", agentId: "main", kind: "global" })];
  const observe = observeSessions(page, { sessions: [session], hasMore: false });
  Object.assign(page.fixture.host.sessions, { rows: primaryRows });
  const card = createFactoryCard({ agentId: "main", sessionKey: link });
  page.cards([card]);
  page.factory.state.detailCardId = card.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await openSessionTab(page);
  await afterFactoryUpdate(() =>
    expect(page.fixture.host.components.mountSessionSummary).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ session: { sessionKey: key, agentId: "writer" } }),
    ),
  );
  expect(observe).toHaveBeenCalledWith(
    expect.objectContaining({
      search: link,
      archived: "all",
      limit: 2,
      includeGlobal: false,
      includeUnknown: false,
    }),
    expect.any(Function),
  );
  expect(page.fixture.host.sessions.rows).toEqual(primaryRows);
  expect(page.fixture.host.sessions.refresh).not.toHaveBeenCalled();
  expectDefined(openSessionButton(page.container), "open resolved session").click();
  expect(page.fixture.host.sessions.open).toHaveBeenCalledWith({
    sessionKey: key,
    agentId: "writer",
  });
});

it("keeps a bare unknown link unresolved despite an ambient roster owner", async () => {
  const key = "unknown";
  const page = mountPage();
  const ambient = createGatewaySession({ key, kind: key, agentId: "main" });
  const exact = createGatewaySession({ key: "agent:writer:existing", agentId: "writer" });
  Object.assign(page.fixture.host.sessions, { rows: [ambient, exact] });
  const observe = observeSessions(page, { sessions: [ambient], hasMore: false });
  const card = createFactoryCard({ agentId: "writer", sessionKey: key });
  page.cards([card]);
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await afterFactoryUpdate(() =>
    expect(page.container.querySelector(".factory-card")?.textContent).toContain("Unknown"),
  );
  const menu = openCardMenu(page.container.querySelector(".factory-card")!);
  expect(openSessionButton(page.container)).toBeUndefined();
  expect(page.container.querySelector('button[aria-label="Stop session"]')).toBeNull();
  expectDefined(
    menu.querySelector<HTMLButtonElement>('button[aria-label="View details"]'),
    "open unresolved card details",
  ).click();
  await afterFactoryUpdate(() =>
    expect(
      page.container
        .querySelector(".factory-detail .factory-session-badge")
        ?.textContent?.trim(),
    ).toBe("Ambiguous"),
  );
  expect(
    page.container.querySelector(".factory-detail__session-row")?.getAttribute("title"),
  ).toBe("Edit the card to select an exact session");
  expect(observe).not.toHaveBeenCalled();
  expect(page.fixture.host.components.mountSessionSummary).not.toHaveBeenCalled();
  expect(openSessionButton(page.container)).toBeUndefined();
  expectDefined(
    page.container.querySelector<HTMLButtonElement>(
      '.factory-detail button[aria-label="Edit ticket"]',
    ),
    "recover the unresolved link",
  ).click();
  await afterFactoryUpdate(() => expect(sessionPicker(page.container)).toBeDefined());
  const select = expectDefined(sessionPicker(page.container), "session link editor");
  expect(select.value).toBe(key);
  expect(select.options.map((option) => option.value)).toContain(exact.key);
});

it.each([
  {
    name: "deletion-filtered",
    owners: ["writer"],
    hasMore: false,
    totalCount: 2,
    label: "Unknown",
  },
  {
    name: "ambiguous",
    owners: ["writer", "other"],
    hasMore: false,
    totalCount: 2,
    label: "Ambiguous",
  },
  { name: "empty", owners: [], hasMore: false, totalCount: 0, label: "Unavailable" },
])(
  "keeps an $name linked-session query unresolved",
  async ({ owners, hasMore, totalCount, label }) => {
    const page = mountPage();
    const localKey = "subagent:factory-default-unresolved";
    const observe = observeSessions(page, {
      sessions: owners.map((owner) => createGatewaySession({ key: `agent:${owner}:${localKey}` })),
      hasMore,
      totalCount,
    });
    Object.assign(page.fixture.host.sessions, {
      rows: [createGatewaySession({ key: "agent:main:unrelated" })],
    });
    const card = createFactoryCard({ sessionKey: localKey });
    page.cards([card]);
    page.factory.state.detailCardId = card.id;
    page.fixture.connection.connected = true;
    page.fixture.notify();

    await afterFactoryUpdate(() => {
      expect(observe).toHaveBeenCalledOnce();
      expect(
        page.container
          .querySelector(".factory-detail .factory-session-badge")
          ?.textContent?.trim(),
      ).toBe(label);
    });
    expect(page.fixture.host.components.mountSessionSummary).not.toHaveBeenCalled();

    page.container.querySelector<HTMLButtonElement>('button[aria-label="Edit ticket"]')!.click();
    await afterFactoryUpdate(() => expect(sessionPicker(page.container)).toBeDefined());
    const select = expectDefined(sessionPicker(page.container), "session picker");
    expect(select.value).toBe(localKey);
    for (const owner of owners) {
      expect(select.options.map((option) => option.value)).toContain(`agent:${owner}:${localKey}`);
    }
  },
);

it("releases the prior session query when another card takes the drawer", async () => {
  const page = mountPage();
  const firstKey = "subagent:factory-default-first";
  const secondKey = "subagent:factory-default-second";
  const first = createFactoryCard({ id: "first", sessionKey: firstKey });
  const second = createFactoryCard({ id: "second", sessionKey: secondKey });
  const releaseFirst = vi.fn();
  const observe = observeSessions(page, {
    sessions: [createGatewaySession({ key: `agent:writer:${secondKey}` })],
    hasMore: false,
  }).mockImplementationOnce((_query, listener) => {
    listener({ result: null, loading: true, error: null });
    return { refresh: vi.fn(async () => undefined), dispose: releaseFirst };
  });
  page.cards([first, second]);
  page.factory.state.detailCardId = first.id;
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterFactoryUpdate(() => expect(observe).toHaveBeenCalledOnce());

  page.factory.state.detailCardId = second.id;
  page.factory.notify();
  await openSessionTab(page);
  await afterFactoryUpdate(() =>
    expect(page.fixture.host.components.mountSessionSummary).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({ session: { sessionKey: `agent:writer:${secondKey}` } }),
    ),
  );
  expect(page.fixture.host.components.mountSessionSummary).not.toHaveBeenCalledWith(
    expect.any(HTMLElement),
    expect.objectContaining({ session: { sessionKey: `agent:main:${firstKey}` } }),
  );
  expect(observe).toHaveBeenCalledTimes(2);
  expect(releaseFirst).toHaveBeenCalledOnce();
});

it("keeps failed metadata visible through card refreshes and recovers it with page Refresh", async () => {
  const page = mountPage();
  page.agents([{ id: "main", name: "Configured operator" }]);
  page.cards([createFactoryCard({ title: "Initial card", agentId: "main" })]);
  const metadata = createDeferred<unknown>();
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  let metadataAvailable = false;
  page.request.mockImplementation((method) =>
    method === "agents.list" && !metadataAvailable ? metadata.promise : request(method),
  );
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterFactoryUpdate(() => expect(page.container.textContent).toContain("Initial card"));
  metadata.reject(new Error("Agent metadata temporarily unavailable"));
  await afterFactoryUpdate(() =>
    expect(visibleToast(page.container)?.textContent).toContain(
      "Agent metadata temporarily unavailable",
    ),
  );

  page.cards([createFactoryCard({ title: "Updated card", agentId: "main" })]);
  page.fixture.emit("plugin.factory.changed", { epoch: "current", revision: 1 });
  await afterFactoryUpdate(() => expect(page.container.textContent).toContain("Updated card"));
  expect(visibleToast(page.container)?.textContent).toContain(
    "Agent metadata temporarily unavailable",
  );
  expect(
    page.container.querySelector('.factory-card [role="img"][aria-label="Configured operator"]'),
  ).toBeNull();
  expect(page.request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(1);

  metadataAvailable = true;
  page.container.querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!.click();
  await afterFactoryUpdate(() =>
    expect(
      page.container.querySelector(
        '.factory-card [role="img"][aria-label="Configured operator"]',
      ),
    ).not.toBeNull(),
  );
  expect(visibleToast(page.container)?.textContent ?? "").not.toContain(
    "Agent metadata temporarily unavailable",
  );
  expect(page.container.textContent).toContain("Updated card");
  expect(page.request.mock.calls.filter(([method]) => method === "agents.list")).toHaveLength(2);
});

it("shows independent metadata and linked-session failures together", async () => {
  const page = mountPage();
  const card = createFactoryCard({ sessionKey: "agent:main:unavailable-session" });
  page.cards([card]);
  page.factory.state.detailCardId = card.id;
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation((method, params) =>
    method === "agents.list"
      ? Promise.reject(new Error("Agent metadata temporarily unavailable"))
      : request(method, params),
  );
  vi.mocked(page.fixture.host.sessions.observe).mockImplementation((_query, listener) => {
    listener({ result: null, loading: false, error: "Linked session temporarily unavailable" });
    return { refresh: vi.fn(async () => undefined), dispose: vi.fn() };
  });
  page.fixture.connection.connected = true;
  page.fixture.notify();

  await afterFactoryUpdate(() => {
    const message = visibleToast(page.container)?.querySelector('[role="alert"]')?.textContent;
    expect(message).toContain("Agent metadata temporarily unavailable");
    expect(message).toContain("Linked session temporarily unavailable");
  });
});

it.each(["cards", "sessions"] as const)(
  "keeps one error in the %s board editor and prioritizes its save failure",
  async (kind) => {
    const page = mountPage({ boardId: "planning" });
    const failedSave = createDeferred<unknown>();
    const retriedSave = createDeferred<unknown>();
    const successfulSave = createDeferred<unknown>();
    let saves = 0;
    const request = expectDefined(page.request.getMockImplementation(), "request implementation");
    page.request.mockImplementation(async (method, params) => {
      if (method === "agents.list") {
        throw new Error("Agent metadata temporarily unavailable");
      }
      if (method === "factory.cards.list") {
        return {
          cards: [],
          boards: [
            {
              id: "planning",
              kind,
              total: 0,
              active: 0,
              archived: 0,
              byStatus: {},
              ...(kind === "sessions"
                ? {
                    sessions: {
                      columns: [
                        { id: "working", label: "Working", description: "Active work" },
                        {
                          id: "done",
                          label: "Done",
                          description: "Completed work",
                          fallback: true,
                        },
                      ],
                    },
                  }
                : {}),
            },
          ],
        };
      }
      if (method === "factory.boards.upsert") {
        return [failedSave, retriedSave, successfulSave][saves++]!.promise;
      }
      return request(method, params);
    });
    page.fixture.connection.connected = true;
    page.fixture.notify();
    const form = await openBoardEditor(page);
    const errorMessage = () => {
      if (kind === "sessions") {
        expect.soft(visibleToast(page.container)).toBeNull();
        expect(form.querySelectorAll('[role="alert"]')).toHaveLength(1);
        return form.querySelector('[role="alert"]')?.textContent;
      }
      expect(form.querySelector('[role="alert"]')).toBeNull();
      return visibleToast(page.container)?.querySelector('[role="alert"]')?.textContent;
    };
    await afterFactoryUpdate(() => {
      expect(errorMessage()).toBe("Agent metadata temporarily unavailable");
    });
    const name = expectDefined(
      form.querySelector<HTMLInputElement>(".factory-board-draft__name input"),
      "board name",
    );
    name.value = "Release planning";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(saves).toBe(1);
    await afterFactoryUpdate(() => {
      expect(name.disabled).toBe(true);
      expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    });
    failedSave.reject(new Error("Board update denied"));
    await afterFactoryUpdate(() => {
      expect(errorMessage()).toBe("Board update denied");
    });
    expect(name.value).toBe("Release planning");
    if (kind === "cards") {
      expectDefined(
        visibleToast(page.container)?.querySelector<HTMLButtonElement>("button"),
        "dismiss save error",
      ).click();
    }
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await afterFactoryUpdate(() => {
      expect(saves).toBe(2);
      expect(name.disabled).toBe(true);
      expect(errorMessage()).toBe("Agent metadata temporarily unavailable");
    });
    expect(name.value).toBe("Release planning");
    retriedSave.reject(new Error("Board update denied"));
    await afterFactoryUpdate(() => {
      expect(errorMessage()).toBe("Board update denied");
    });
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    successfulSave.resolve({ board: { id: "planning", name: "Release planning" } });
    await afterFactoryUpdate(() =>
      expect(page.container.querySelector(".factory-board-draft")).toBeNull(),
    );
  },
);

it.each(["canWrite", "connected"] as const)(
  "preserves a board draft without saving when %s is revoked",
  async (capability) => {
    const page = mountPage({ boardId: "planning" });
    const request = expectDefined(page.request.getMockImplementation(), "request implementation");
    page.request.mockImplementation(async (method, params) =>
      method === "factory.cards.list"
        ? {
            cards: [],
            boards: [
              { id: "planning", name: "Planning", total: 0, active: 0, archived: 0, byStatus: {} },
            ],
          }
        : request(method, params),
    );
    page.fixture.connection.connected = true;
    page.fixture.notify();
    const form = await openBoardEditor(page);
    const name = expectDefined(form.querySelector<HTMLInputElement>("input"), "board name");
    name.value = "Release planning";
    name.dispatchEvent(new Event("input", { bubbles: true }));
    page.fixture.connection[capability] = false;
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    expect(
      page.request.mock.calls.filter(([method]) => method === "factory.boards.upsert"),
    ).toHaveLength(0);
    page.fixture.notify();
    await afterFactoryUpdate(() =>
      expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true),
    );
    expect(name.value).toBe("Release planning");
    page.fixture.connection[capability] = true;
    page.fixture.notify();
    await afterFactoryUpdate(() =>
      expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false),
    );
    form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await afterFactoryUpdate(() => {
      expect(page.request).toHaveBeenCalledWith("factory.boards.upsert", {
        id: "planning",
        name: "Release planning",
      });
      expect(page.container.querySelector(".factory-board-draft")).toBeNull();
    });
  },
);

it("requires a canonical refresh after reconnect before mutations resume", async () => {
  const page = mountPage({ connected: true });
  await afterFactoryUpdate(() => expect(page.factory.state.loaded).toBe(true));
  page.fixture.connection.connected = false;
  page.fixture.notify();
  expect(page.factory.state.mutationReadiness).toBe("canonical_reload_required");
  page.cards([createFactoryCard({ title: "Reconnected card" })]);
  page.fixture.connection.connected = true;
  page.fixture.notify();
  await afterFactoryUpdate(() =>
    expect(page.container.textContent).toContain("Reconnected card"),
  );
  expect(page.factory.state.mutationReadiness).toBe("ready");
});

it("releases listeners and stops refreshes when its mount is disposed", async () => {
  const page = mountPage({ connected: true });
  await afterFactoryUpdate(() => expect(page.factory.state.loaded).toBe(true));
  page.dispose();
  const count = page.request.mock.calls.length;
  page.fixture.emit("plugin.factory.changed", { epoch: "current", revision: 9 });
  page.fixture.notify();
  await Promise.resolve();
  expect(page.request).toHaveBeenCalledTimes(count);
  expect(page.fixture.listeners.size).toBe(page.hostListeners);
  expect(page.fixture.events.get("plugin.factory.changed")?.size).toBe(0);
  expect(page.container.childElementCount).toBe(0);
});

describe("selection reconciliation", () => {
  it.each(["scope", "board"] as const)(
    "preserves a submitted edit through %s changes and failed-save recovery",
    async (change) => {
      const page = mountPage();
      const card = createFactoryCard({
        title: "Original task",
        notes: "Original notes",
        agentId: "writer",
        metadata: { automation: { boardId: "ops" } },
      });
      page.cards([card]);
      page.fixture.host.agents.setScope("writer");
      page.fixture.connection.connected = true;
      page.fixture.notify();
      await afterFactoryUpdate(() => expect(page.factory.state.loaded).toBe(true));
      const menu = openCardMenu(page.container.querySelector(".factory-card")!);
      expectDefined(
        menu.querySelector<HTMLButtonElement>('button[aria-label="View details"]'),
        "open task details",
      ).click();
      await afterFactoryUpdate(() =>
        expect(page.container.querySelector(".factory-detail")).not.toBeNull(),
      );
      expectDefined(
        page.container.querySelector<HTMLButtonElement>(
          '.factory-detail button[aria-label="Edit ticket"]',
        ),
        "edit the selected task",
      ).click();
      await afterFactoryUpdate(() =>
        expect(page.container.querySelector(".factory-draft")).not.toBeNull(),
      );
      const form = () =>
        expectDefined(
          page.container.querySelector<HTMLFormElement>(".factory-draft"),
          "card editor",
        );
      const title = expectDefined(
        form().querySelector<HTMLInputElement>(".factory-draft__title"),
        "draft title",
      );
      const notes = expectDefined(
        form().querySelector<HTMLTextAreaElement>(".factory-draft__notes"),
        "draft notes",
      );
      title.value = "Submitted task";
      title.dispatchEvent(new InputEvent("input", { bubbles: true }));
      notes.value = "Keep these unsaved notes";
      notes.dispatchEvent(new InputEvent("input", { bubbles: true }));
      const pending = createDeferred<unknown>();
      let updateResult = pending.promise;
      const request = expectDefined(page.request.getMockImplementation(), "host request");
      page.request.mockImplementation((method) =>
        method === "factory.cards.update" ? updateResult : request(method),
      );
      form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await afterFactoryUpdate(() =>
        expect(page.request).toHaveBeenCalledWith("factory.cards.update", {
          id: card.id,
          expectedUpdatedAt: card.updatedAt,
          patch: { title: title.value, notes: notes.value },
        }),
      );
      if (change === "scope") {
        page.fixture.host.agents.setScope("main");
      } else {
        page.navigate("product");
      }
      await Promise.resolve();
      const pendingTitle =
        page.container.querySelector<HTMLInputElement>(".factory-draft__title")?.value;
      const pendingNotes =
        page.container.querySelector<HTMLTextAreaElement>(".factory-draft__notes")?.value;
      const pendingBusy = form().getAttribute("aria-busy");
      const enabledControls = [
        ...form().querySelectorAll(
          "input:enabled, textarea:enabled, select:enabled, button:enabled",
        ),
      ];
      pending.reject(new Error("Save unavailable; retry this edit."));
      await afterFactoryUpdate(() => {
        expect(page.factory.state.draftSaving).toBe(false);
        expect(visibleToast(page.container)?.querySelector('[role="alert"]')?.textContent).toBe(
          "Save unavailable; retry this edit.",
        );
      });

      expect(pendingTitle).toBe("Submitted task");
      expect(pendingNotes).toBe("Keep these unsaved notes");
      expect(pendingBusy).toBe("true");
      expect(enabledControls).toHaveLength(0);
      const toast = expectDefined(visibleToast(page.container), "retry guidance");
      expect(toast.closest('[inert], [aria-hidden="true"]')).toBeNull();
      expect(toast.closest("[data-test-dialog]")).toBe(form().closest("[data-test-dialog]"));
      expect(form().querySelector<HTMLInputElement>(".factory-draft__title")?.value).toBe(
        "Submitted task",
      );
      expect(form().querySelector<HTMLTextAreaElement>(".factory-draft__notes")?.value).toBe(
        "Keep these unsaved notes",
      );
      const saved = { ...card, title: title.value, notes: notes.value, updatedAt: 2 };
      updateResult = Promise.resolve({ card: saved });
      form().dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
      await afterFactoryUpdate(() => expect(page.factory.state.draftOpen).toBe(false));
      expect(
        page.request.mock.calls.filter(([method]) => method === "factory.cards.update"),
      ).toHaveLength(2);
      expect(page.factory.state.cards.find((entry) => entry.id === card.id)).toMatchObject(saved);
      expect(page.container.querySelector(".factory-draft, .factory-detail")).toBeNull();
      const main = expectDefined(
        page.container.querySelector(".factory-main"),
        "filtered board content",
      );
      expect(main.textContent).not.toContain(saved.title);
    },
  );

  it("keeps a default-agent card's detail and draft when selecting its scope without metadata", async () => {
    const page = mountPage();
    const card = createFactoryCard({ title: "Default-agent card" });
    page.cards([card]);
    page.fixture.connection.assistantAgentId = "research";
    vi.mocked(page.fixture.host.agents.refresh).mockRejectedValue(
      new Error("Agent metadata unavailable"),
    );
    page.fixture.connection.connected = true;
    page.fixture.notify();
    await afterFactoryUpdate(() =>
      expect(page.container.querySelector(".factory-card")?.textContent).toContain(card.title),
    );
    openCardMenu(page.container.querySelector(".factory-card")!)
      .querySelector<HTMLButtonElement>('button[aria-label="View details"]')!
      .click();
    await afterFactoryUpdate(() =>
      expect(page.container.querySelector(".factory-detail")).not.toBeNull(),
    );
    const selector = ".factory-detail__note";
    const input = page.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    input.value = "Keep this draft";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(page.fixture.host.agents.defaultId).toBeNull();
    page.fixture.host.agents.setScope("research");
    await Promise.resolve();

    expect(
      page.container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)?.value,
    ).toBe("Keep this draft");
    expect(page.container.querySelector(".factory-board")?.textContent).toContain(card.title);
    expect(page.fixture.host.agents.scopeId).toBe("research");
  });

  it("keeps only overlays inside scope main", async () => {
    const page = mountPage();
    page.factory.state.cards = [createFactoryCard({ id: "writer-card", agentId: "writer" })];
    page.fixture.host.agents.setScope("writer");
    await Promise.resolve();
    Object.assign(page.factory.state, {
      detailCardId: "writer-card",
      detailCommentBody: "Draft comment",
      draftOpen: true,
      editingCardId: "writer-card",
    });
    page.fixture.host.agents.setScope("main");
    await Promise.resolve();
    expect(page.factory.state.detailCardId).toBe(null);
    expect(page.factory.state.detailCommentBody).toBe("");
    expect(page.factory.state.draftOpen).toBe(false);
  });

  it("preserves a new-card draft across board navigation", async () => {
    const page = mountPage({ boardId: "ops" });
    Object.assign(page.factory.state, { draftOpen: true, draftTitle: "New operations task" });
    page.navigate("product");
    await Promise.resolve();
    expect(page.factory.state.draftOpen).toBe(true);
    expect(page.factory.state.draftTitle).toBe("New operations task");
  });
});

it("titles the unfiltered page as all boards and a selected board by name", async () => {
  const page = mountPage({ connected: true });
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation(async (method, params) =>
    method === "factory.cards.list"
      ? {
          cards: [],
          boards: [
            { id: "planning", name: "Planning", total: 0, active: 0, archived: 0, byStatus: {} },
          ],
        }
      : request(method, params),
  );
  page.fixture.notify();
  const title = () => page.container.querySelector(".factory-page-title")?.textContent?.trim();
  await afterFactoryUpdate(() => expect(title()).toBe("All boards"));
  page.navigate("planning");
  await afterFactoryUpdate(() => expect(title()).toBe("Planning"));
});

it("saves explicit appearance clearing without sending legacy null values", async () => {
  const page = mountPage({ boardId: "planning" });
  const request = expectDefined(page.request.getMockImplementation(), "request implementation");
  page.request.mockImplementation(async (method, params) =>
    method === "factory.cards.list"
      ? {
          cards: [],
          boards: [
            {
              id: "planning",
              name: "Planning",
              icon: "rocket",
              color: "blue",
              total: 0,
              active: 0,
              archived: 0,
              byStatus: {},
            },
          ],
        }
      : request(method, params),
  );
  page.fixture.connection.connected = true;
  page.fixture.notify();
  const form = await openBoardEditor(page);
  const picker = expectDefined(
    form.querySelector<HTMLElement & Parameters<ControlUiComponents["mountAppearancePicker"]>[1]>(
      "[data-test-appearance-picker]",
    ),
    "board appearance picker",
  );
  picker.onChange({ icon: null, color: null });
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  await afterFactoryUpdate(() =>
    expect(page.request).toHaveBeenCalledWith("factory.boards.upsert", {
      id: "planning",
      clearAppearance: ["icon", "color"],
    }),
  );
});

it("captures the board opener before the host dialog can defer mounting", async () => {
  const page = mountPage({ connected: true });
  const trigger = await afterFactoryUpdate(() =>
    expectDefined(
      page.container.querySelector<HTMLButtonElement>(".factory-create"),
      "creation trigger",
    ),
  );
  trigger.click();
  const board = await afterFactoryUpdate(() =>
    expectDefined(
      [...page.container.querySelectorAll<HTMLButtonElement>('.factory-create-menu [role="menuitem"]')].find(
        (item) => (item.textContent ?? "").includes("New board"),
      ),
      "new board entry",
    ),
  );
  board.click();
  await afterFactoryUpdate(() => {
    const props = vi.mocked(page.fixture.host.components.mountDialog).mock.lastCall?.[1];
    expect(props?.label).toBe("New board");
    // The entry is gone once the menu closes, so focus returns to the trigger.
    expect(props?.returnFocusTarget).toBe(trigger);
  });
});
