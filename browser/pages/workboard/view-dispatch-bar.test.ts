import "../../test/dom.setup.ts";
import { expect, it } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { buttonByLabel, createFactoryView } from "./view.test-support.ts";

const SESSION_KEY = "agent:writer:dispatch";
const ORDER_ID = "8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f001";

function linkedSession(active: boolean | undefined) {
  return {
    key: SESSION_KEY,
    status: active ? "running" : "idle",
    ...(active === undefined ? {} : { hasActiveRun: active }),
    pluginExtensions: [{
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 1,
        workspaceId: "alpha",
        ticketId: "card-1",
        launchSource: "manual",
        startedAt: "2026-01-01T00:00:00.000Z",
      },
    }],
  };
}

function sentComments(card: ReturnType<typeof createFactoryCard>) {
  const episode = `open@writer:${new Date(card.createdAt).toISOString()}`;
  return [{
    id: "intent",
    text: `PROGRESS: CONTROL: ORDER: id=${ORDER_ID} kind=start phase=open episode=${episode} session=${SESSION_KEY} from=open at=2026-01-01T00:00:00.000Z state=pending`,
    createdAt: "2026-01-01T00:00:00.000Z",
    author: "openclaw-factory-plugin",
  }, {
    id: "sent",
    text: `PROGRESS: CONTROL: ORDER: id=${ORDER_ID} state=sent`,
    createdAt: "2026-01-01T00:00:01.000Z",
    author: "openclaw-factory-plugin",
  }];
}

it.each([
  [false, "Nudge", false],
  [true, "Start work", true],
  [undefined, "Start work", true],
] as const)("renders the dispatch state for active=%s", async (active, label, disabled) => {
  const card = createFactoryCard({ status: "open", agentId: "writer" });
  const client = createFactoryTestClient((method) =>
    method === "factory.cards.comments" ? { comments: sentComments(card) } : {},
  );
  const view = createFactoryView({
    canWrite: true,
    client,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
  });
  view.state.workspaceId = "alpha";
  view.state.cards = [card];
  view.renderView({ sessions: [linkedSession(active)] });

  const primary = await waitForFast(() => {
    const button = buttonByLabel(view.container, label);
    if (!button) throw new Error(`missing ${label}`);
    return button;
  });
  expect(primary.disabled).toBe(disabled);
  if (active !== false) {
    expect(primary.textContent?.trim()).toBe("Start");
    expect(primary.getAttribute("title")).toBe(
      active === undefined
        ? "Session state is unknown; refresh the board before sending"
        : "The agent is still responding",
    );
    expect(primary.getAttribute("aria-description")).toBe(primary.getAttribute("title"));
  }
  if (active === undefined) expect(buttonByLabel(view.container, "Refresh")).not.toBeNull();
});

it("reconciles pending work without issuing another Start", async () => {
  const card = createFactoryCard({ status: "open", agentId: "writer" });
  const pending = sentComments(card)[0]!;
  const client = createFactoryTestClient((method) => {
    if (method === "factory.cards.comments") return { comments: [pending] };
    if (method === "factory.cards.list") return { cards: [card], statuses: ["open"] };
    return {};
  });
  const view = createFactoryView({
    canWrite: true,
    client,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
  });
  view.state.workspaceId = "alpha";
  view.state.cards = [card];
  view.renderView({ sessions: [linkedSession(false)] });

  const reconcile = await waitForFast(() => {
    const button = buttonByLabel(view.container, "Reconcile dispatch");
    if (!button) throw new Error("missing reconcile action");
    return button;
  });
  reconcile.click();
  await waitForFast(() =>
    expect(client.request).toHaveBeenCalledWith("factory.cards.list", { refresh: true }),
  );
  expect(client.request).not.toHaveBeenCalledWith("factory.cards.start", expect.anything());
});

it("holds Sent, waiting after an accepted dispatch", async () => {
  const card = createFactoryCard({ status: "open", agentId: "writer" });
  const client = createFactoryTestClient((method) => {
    if (method === "factory.cards.comments") return { comments: sentComments(card) };
    if (method === "factory.cards.start") return { card, sessionKey: SESSION_KEY };
    return {};
  });
  const view = createFactoryView({
    canWrite: true,
    client,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
  });
  view.state.workspaceId = "alpha";
  view.state.cards = [card];
  view.renderView({ sessions: [linkedSession(false)] });

  const nudge = await waitForFast(() => {
    const button = buttonByLabel(view.container, "Nudge");
    if (!button) throw new Error("missing nudge action");
    return button;
  });
  nudge.click();
  const waiting = await waitForFast(() => {
    const button = buttonByLabel(view.container, "Sent, waiting");
    if (!button) throw new Error("missing sent guard");
    return button;
  });
  expect(waiting.disabled).toBe(true);
});
