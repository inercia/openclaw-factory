import "./test/dom.setup.ts";
import { createDeferred } from "openclaw/plugin-sdk/concurrency-runtime";
import { expect, it, onTestFinished, vi } from "vitest";
import { createFactoryCard } from "./lib/workboard/test/index-helpers.ts";
import { mountPage } from "./pages/workboard/workboard-page.test-support.ts";
import { createFactorySessionAccessory } from "./session-accessory.tsx";
import { factoryTestHost } from "./test/host.setup.ts";
import { createViewContext } from "./test/host.ts";

function mountAccessory(
  sessionKey: string,
  payload: unknown = {},
  agentId?: string,
  session?: Record<string, unknown>,
) {
  const fixture = factoryTestHost();
  fixture.connection.connected = true;
  fixture.host.navigation.pageHref = (target) =>
    `/factory?target=${encodeURIComponent(JSON.stringify(target))}`;
  const list = isRecord(payload) && Array.isArray(payload.cards)
    ? payload.cards as ReturnType<typeof createFactoryCard>[]
    : [];
  const workspaceId = isRecord(payload) && typeof payload.workspaceId === "string"
    ? payload.workspaceId
    : "alpha";
  const linkedCard = list[0];
  const qualified = linkedCard?.id.includes("/") ? linkedCard.id.split("/", 2) : null;
  const observedWorkspaceId = session
    ? undefined
    : qualified?.[0] ?? workspaceId;
  const observedTicketId = session
    ? undefined
    : qualified?.[1] ?? linkedCard?.id;
  const observedSession = session ?? (
    observedWorkspaceId && observedTicketId
      ? ticketSession(sessionKey, {
          workspaceId: observedWorkspaceId,
          ticketId: observedTicketId,
          ...(linkedCard?.metadata?.automation?.boardId
            ? { boardId: linkedCard.metadata.automation.boardId }
            : {}),
        })
      : { key: sessionKey, pluginExtensions: [] }
  );
  vi.mocked(fixture.host.sessions.observe).mockImplementation((_query, listener) => {
    listener({
      result: {
        sessions: [observedSession as never],
        hasMore: false,
        totalCount: 1,
      },
      loading: false,
      error: null,
    });
    return { refresh: vi.fn(), dispose: vi.fn() };
  });
  const snapshot = (input: unknown = payload, requestedWorkspaceId?: unknown) => {
    const source = isRecord(input) && Array.isArray(input.cards)
      ? input.cards as ReturnType<typeof createFactoryCard>[]
      : [];
    const nativeWorkspaceId = isRecord(input) && typeof input.workspaceId === "string"
      ? input.workspaceId
      : workspaceId;
    const readWorkspaceId = typeof requestedWorkspaceId === "string"
      ? requestedWorkspaceId
      : nativeWorkspaceId;
    const issues = source.map((card) => ({
      id: card.id.startsWith(`${readWorkspaceId}/`)
        ? card.id.slice(readWorkspaceId.length + 1)
        : card.id,
      title: card.title,
      issueType: card.metadata?.tickets?.type ?? "task",
      status: card.status,
      priority: card.priorityValue ?? 2,
      labels: card.labels,
      ...(card.agentId ? { assignee: card.agentId } : {}),
      ...(card.sessionKey ? { sessionKey: card.sessionKey } : {}),
      dependencyCount: card.metadata?.tickets?.dependencyCount ?? 0,
      dependentCount: card.metadata?.tickets?.dependentCount ?? 0,
      commentCount: card.metadata?.tickets?.commentCount ?? 0,
      createdAt: new Date(card.createdAt || 0).toISOString(),
      updatedAt: new Date(card.updatedAt || 0).toISOString(),
    }));
    return {
      schemaVersion: 1,
      workspaceId: readWorkspaceId,
      generation: 1,
      capturedAt: "2026-12-04T16:00:00.000Z",
      refreshedAt: "2026-12-04T16:00:00.000Z",
      health: "ok",
      boards: [{
        key: source[0]?.metadata?.automation?.boardId ?? "ops",
        epicId: source[0]?.metadata?.automation?.boardId ?? "ops",
        name: "Operations",
        columns: [{ status: issues[0]?.status ?? "open", issues }],
      }],
      unfiled: [],
      diagnostics: [],
    };
  };
  const request = vi.fn(async (method: string, params?: unknown) => {
    if (method === "factory.viewer.workspaces.list") {
      return { workspaces: [{ id: observedWorkspaceId ?? workspaceId }] };
    }
    return method === "factory.viewer.snapshot.read"
      ? snapshot(payload, isRecord(params) ? params.workspaceId : undefined)
      : { tasks: [] };
  });
  fixture.host.request = request as typeof fixture.host.request;
  const container = document.body.appendChild(document.createElement("div"));
  const context = createViewContext(fixture.host, {
    sessionKey,
    ...(agentId ? { agentId } : {}),
    ...(session ? { session } : {}),
  });
  let mounted = createFactorySessionAccessory(request)(container, context);
  const dispose = () => {
    mounted?.dispose?.();
    mounted = undefined;
  };
  onTestFinished(dispose);
  return { ...fixture, request, container, context, mounted, dispose };
}

function ticketSession(sessionKey: string, link: Record<string, unknown>) {
  return {
    key: sessionKey,
    pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: {
      schemaVersion: 1,
      startedAt: "2026-12-03T10:00:00.000Z",
      ...link,
    } }],
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

it("resolves and opens the linked ticket from the real accessory host session contract", async () => {
  const sessionKey = "agent:programador:dashboard:ec0c1c4a-5274-45d5-973a-9749a6955f35";
  const card = createFactoryCard({
    id: "ob-3i5.288.8",
    title: "Verify the repository as a public-release candidate",
    metadata: { automation: { boardId: "openclaw-beads" } },
  });
  delete (card as { sessionKey?: string }).sessionKey;
  const { host, container, request } = mountAccessory(
    sessionKey,
    { cards: [card], workspaceId: "openclaw-beads" },
    "programador",
  );

  await vi.waitFor(() => expect(container.textContent).toContain("ob-3i5.288.8"));
  expect(request).toHaveBeenCalledWith("factory.viewer.snapshot.read", {
    workspaceId: "openclaw-beads",
  });
  const chip = container.querySelector<HTMLAnchorElement>(".factory-session-chip")!;
  expect(chip.href)
    .toContain("ticketId%22%3A%22ob-3i5.288.8");
  chip.click();

  expect(host.navigation.openPage).toHaveBeenCalledWith({
    id: "factory",
    path: ["openclaw-beads"],
    params: {
      workspaceId: "openclaw-beads",
      ticketId: "ob-3i5.288.8",
    },
  });
});

it("shows the linked ticket ID and opens its exact board-scoped viewer route", async () => {
  const sessionKey = "agent:writer:factory-ticket";
  const card = createFactoryCard({
    id: "workspace/ob-3i5.280",
    title: "Show linked ticket ID",
    sessionKey,
    metadata: { automation: { boardId: "workspace/ob-3i5" } },
  });
  const { host, container } = mountAccessory(
    sessionKey,
    { cards: [card], workspaceId: "__all_stores__" },
  );
  await vi.waitFor(() => expect(container.textContent).toContain("ob-3i5.280"));

  const chip = container.querySelector<HTMLAnchorElement>(".factory-session-chip")!;
  expect(chip.querySelector(".factory-session-chip__id")?.textContent).toBe("ob-3i5.280");
  expect(chip.getAttribute("aria-label")).toContain("ob-3i5.280 Show linked ticket ID");
  chip.click();

  expect(host.navigation.openPage).toHaveBeenCalledWith({
    id: "factory",
    path: ["ob-3i5"],
    params: { workspaceId: "workspace", ticketId: "ob-3i5.280" },
  });
});

it("keeps modified-click navigation on the exact ticket href", async () => {
  const sessionKey = "agent:writer:factory-ticket";
  const card = createFactoryCard({ id: "ob-1", sessionKey });
  const { host, container } = mountAccessory(
    sessionKey,
    { cards: [card], workspaceId: "alpha" },
  );
  await vi.waitFor(() => expect(container.querySelector("a")).not.toBeNull());

  const chip = container.querySelector<HTMLAnchorElement>("a")!;
  chip.addEventListener("click", (event) => event.preventDefault());
  chip.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ctrlKey: true }));

  expect(host.navigation.openPage).not.toHaveBeenCalled();
  expect(chip.href).toContain("ticketId%22%3A%22ob-1");
});

it("falls back to the board route when the linked ticket scope cannot be verified", async () => {
  const sessionKey = "agent:writer:factory-ticket";
  const card = createFactoryCard({
    id: "ob-1",
    sessionKey,
    metadata: { automation: { boardId: "ops" } },
  });
  const { host, container } = mountAccessory(
    sessionKey,
    { cards: [card], workspaceId: "__all_stores__" },
    undefined,
    ticketSession(sessionKey, { workspaceId: "different", ticketId: "ob-other" }),
  );
  await vi.waitFor(() => expect(container.querySelector("a")).not.toBeNull());

  container.querySelector<HTMLAnchorElement>("a")!.click();
  expect(host.navigation.openPage).toHaveBeenCalledWith({ id: "factory", path: ["ops"] });
});

it("reveals a reassigned linked card without changing the selected chat agent", async () => {
  const sessionKey = "agent:writer:dashboard:1";
  const card = createFactoryCard({
    agentId: "main",
    sessionKey,
    metadata: { automation: { boardId: "ops" } },
  });
  const payload = { cards: [card], boards: [{ id: "ops" }] };
  const { host, container } = mountAccessory(sessionKey, payload);
  Object.assign(host.agents, { selectedId: "writer", scopeId: "writer" });
  let destination: HTMLElement | undefined;
  vi.mocked(host.navigation.openPage).mockImplementation(({ path }) => {
    const page = mountPage({ boardId: path?.[0] ?? "__all__", connected: true });
    page.cards([card]);
    destination = page.container;
  });
  await vi.waitFor(() => expect(container.textContent).toContain(card.title));
  container.querySelector("a")!.click();
  await vi.waitFor(() =>
    expect(destination?.querySelector(".factory-board")?.textContent).toContain(card.title),
  );
  expect(host.agents).toMatchObject({ scopeId: null, selectedId: "writer" });
});

it.each(["global", "unknown"])("ignores bare %s sessions despite an ambient owner", (key) => {
  const { container, host } = mountAccessory(key, {}, "writer");
  expect(container.querySelector("a")).toBeNull();
  expect(host.navigation.openPage).not.toHaveBeenCalled();
});

it("refreshes only the visible session and ignores stale lookups after navigation", async () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  const initialListeners = new Set(factoryTestHost().listeners);
  const sessionKey = "agent:main:factory-card";
  const card = createFactoryCard({ status: "pinned", sessionKey });
  const revision = { epoch: "test", revision: 1 };
  const fixture = mountAccessory(sessionKey, { cards: [card], revision });
  const { container, context, mounted, dispose, request, listeners } = fixture;
  await vi.advanceTimersByTimeAsync(0);
  expect(container.textContent).toContain(card.title);
  fixture.emit("plugin.factory.changed", { ...revision, revision: 2, cardsRevision: 1 });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledOnce();
  request.mockResolvedValueOnce({
    schemaVersion: 1,
    workspaceId: "alpha",
    generation: 2,
    capturedAt: "2026-12-04T16:00:00.000Z",
    refreshedAt: "2026-12-04T16:00:00.000Z",
    health: "ok",
    boards: [{
      key: "ops",
      epicId: "ops",
      name: "Operations",
      columns: [{
        status: card.status,
        issues: [{
          id: card.id,
          title: "Renamed",
          issueType: "task",
          status: card.status,
          priority: 2,
          labels: [],
          sessionKey,
          dependencyCount: 0,
          dependentCount: 0,
          commentCount: 0,
          createdAt: "2026-12-04T16:00:00.000Z",
          updatedAt: "2026-12-04T16:00:00.000Z",
        }],
      }],
    }],
    unfiled: [],
    diagnostics: [],
  });
  fixture.emit("plugin.factory.changed", { ...revision, revision: 3, cardsRevision: 3 });
  await vi.advanceTimersByTimeAsync(0);
  expect(container.textContent).toContain("Renamed");
  expect(request).toHaveBeenLastCalledWith("factory.viewer.snapshot.read", {
    workspaceId: "alpha",
  });
  const pending = createDeferred<unknown>();
  request.mockReturnValueOnce(pending.promise);
  mounted?.update?.({ ...context, props: { sessionKey: "agent:main:other" } });
  mounted?.update?.({ ...context, presented: false });
  pending.resolve({ cards: [card] });
  await vi.advanceTimersByTimeAsync(0);
  expect(container.querySelector("a")).toBeNull();
  const count = request.mock.calls.length;
  fixture.emit("plugin.factory.changed", { ...revision, revision: 4 });
  await vi.advanceTimersByTimeAsync(0);
  expect(request).toHaveBeenCalledTimes(count);
  dispose();
  expect(container.childElementCount).toBe(0);
  expect(listeners).toEqual(initialListeners);
});
