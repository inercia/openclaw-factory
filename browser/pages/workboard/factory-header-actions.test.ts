import { flush as viewFlush } from "solid-js";
import "../../test/dom.setup.ts";
import { expect, it, vi } from "vitest";
import { createFactoryView, createFactoryRenderProps } from "./view.test-support.ts";
import { createFactoryCard, createFactoryTestClient, createGatewaySession } from "../../lib/workboard/test/index-helpers.ts";

it("never renders snapshot freshness messages above the board", () => {
  const view = createFactoryView({ canWrite: true });
  view.state.snapshotSource = "cache";
  view.state.snapshotHealth = "stale";
  view.state.snapshotAgeMs = 95_000;
  view.renderView();

  expect(view.container.querySelector(".factory-snapshot-notice")).toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
  expect(view.container.querySelector(".factory-create")?.hasAttribute("disabled")).toBe(false);

  view.state.lastRefreshError = "Snapshot refresh failed";
  view.renderView();
  expect(view.container.querySelector(".factory-snapshot-notice")).toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();

  view.state.snapshotSource = "live";
  view.state.snapshotHealth = "error";
  view.state.snapshotAgeMs = 0;
  view.renderView();
  expect(view.container.querySelector(".factory-snapshot-notice")).toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

it("prefers scoped session extensions and distinguishes unknown from absent links", async () => {
  const { getCardActionState, cardStartDisabledReason } = await import("./view-card-actions.tsx");
  const view = createFactoryView({ canWrite: true, client: createFactoryTestClient({}), agentsList: { agents: [{ id: "writer" }] } });
  const base = createFactoryRenderProps(view.host, { canWrite: true, client: createFactoryTestClient({}), agentsList: { defaultId: "writer", agents: [{ id: "writer" }] } });
  view.state.mutationReadiness = "ready";
  view.state.workspaceId = "alpha";
  const card = createFactoryCard({ agentId: "writer" });
  expect(cardStartDisabledReason(base, card)).toBeNull();
  expect(cardStartDisabledReason(base, { ...card, agentId: undefined })).toContain("No agent");
  expect(cardStartDisabledReason(base, { ...card, agentId: "missing" })).toContain("unknown");
  expect(cardStartDisabledReason(base, { ...card, status: "closed" })).toContain("closed");
  expect(cardStartDisabledReason({ ...base, canWrite: false }, card)).toContain("Writes");
  const unrelatedFull = createGatewaySession({
    key: "agent:writer:unrelated",
    label: "other · Unrelated ticket",
  });
  expect(getCardActionState({ ...base, sessions: [unrelatedFull] }, card).linkUnknown).toBe(false);
  expect(getCardActionState({ ...base, sessions: [] }, card).linkUnknown).toBe(false);

  const matchingCompact = {
    ...createGatewaySession({ key: "agent:writer:compact" }),
    rowMode: "compact",
    label: `${card.id} · ${card.title}`,
  };
  delete (matchingCompact as { pluginExtensions?: unknown }).pluginExtensions;
  const uncertainProps = { ...base, sessions: [matchingCompact] };
  expect(getCardActionState(uncertainProps, card)).toMatchObject({
    linkUnknown: true,
    sessionCreatable: true,
    sessionTarget: undefined,
  });
  expect(cardStartDisabledReason(uncertainProps, card)).toBeNull();
  expect(getCardActionState({
    ...base,
    sessions: [{ ...matchingCompact, label: "other · Unrelated ticket" }],
  }, card).linkUnknown).toBe(false);

  const invalidLink = {
    ...createGatewaySession({ key: "agent:writer:invalid" }),
    pluginExtensions: [{
      pluginId: "factory",
      namespace: "ticket",
      value: {
        schemaVersion: 99,
        workspaceId: "alpha",
        ticketId: card.id,
      },
    }],
  };
  expect(getCardActionState({ ...base, sessions: [invalidLink] }, card).linkUnknown).toBe(true);
  const staleLegacy = createFactoryCard({ sessionKey: "agent:writer:missing" });
  expect(getCardActionState(base, staleLegacy)).toMatchObject({
    linkedBySession: false,
    sessionCreatable: true,
    sessionTarget: undefined,
  });
  const linked = { ...createGatewaySession({ key: "agent:writer:discovered" }), pluginExtensions: [{ pluginId: "factory", namespace: "ticket", value: { schemaVersion: 1, workspaceId: "alpha", ticketId: card.id, launchSource: "manual", startedAt: "" } }] };
  const props = { ...base, sessions: [linked] };
  expect(getCardActionState(props, { ...card, sessionKey: "agent:writer:legacy" }).sessionTarget).toEqual({ sessionKey: linked.key });
  // A linked active session is visible as a backstop refusal, never sendable.
  expect(cardStartDisabledReason(props, card)).toContain("responding");
  expect(getCardActionState(props, card).showStartControls).toBe(true);
});

it("starts from the header through the shared transport and opens the returned session", async () => {
  const { vi } = await import("vitest");
  const { waitForFast } = await import("../../test/wait-for.ts");
  const card = createFactoryCard({ agentId: "writer" });
  // The link lives on the session, not the card: the launch result is the
  // authoritative key to open (ob-3i5.56).
  const client = createFactoryTestClient({
    "factory.cards.start": {
      card: { ...card, status: "in_progress" },
      sessionKey: "agent:writer:new",
    },
  });
  const onOpenSession = vi.fn();
  const view = createFactoryView({ client, canWrite: true, agentsList: { defaultId: "writer", agents: [{ id: "writer" }] }, onOpenSession });
  Object.assign(view.state, { cards: [card], detailCardId: card.id, mutationReadiness: "ready" });
  // The host only navigates; the composer is where focus belongs afterwards.
  const composer = document.createElement("textarea");
  const composerShell = document.createElement("div");
  composerShell.className = "agent-chat__composer-shell";
  composerShell.append(composer);
  document.body.append(composerShell);
  view.renderView();
  const start = view.container.querySelector<HTMLButtonElement>('.factory-detail__actions [aria-label="Start work"]')!;
  expect(start.disabled).toBe(false);
  start.click();
  await waitForFast(() => expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: "agent:writer:new" }));
  await waitForFast(() => expect(document.activeElement).toBe(composer));
  expect(client.request).toHaveBeenCalledWith("factory.cards.start", { id: card.id });
  composerShell.remove();
});

it("keeps the board and offers the key when auto-open is disabled", async () => {
  const { vi } = await import("vitest");
  const { waitForFast } = await import("../../test/wait-for.ts");
  const card = createFactoryCard({ agentId: "writer" });
  const client = createFactoryTestClient({
    "factory.cards.start": {
      card: { ...card, status: "in_progress" },
      sessionKey: "agent:writer:new",
    },
  });
  const onOpenSession = vi.fn();
  const view = createFactoryView({
    client,
    canWrite: true,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    onOpenSession,
    openAfterStart: false,
  });
  Object.assign(view.state, { cards: [card], detailCardId: card.id, mutationReadiness: "ready" });
  view.renderView();
  const start = view.container.querySelector<HTMLButtonElement>('.factory-detail__actions [aria-label="Start work"]')!;
  start.click();
  await waitForFast(() =>
    expect(view.container.querySelector(".factory-start-notice")?.textContent).toContain(
      "agent:writer:new",
    ),
  );
  expect(onOpenSession).not.toHaveBeenCalled();
  const notice = view.container.querySelector(".factory-start-notice")!;
  expect(notice.textContent).toContain(card.id);
  const open = [...notice.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "Session",
  )!;
  open.click();
  expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: "agent:writer:new" });
  await waitForFast(() =>
    expect(view.container.querySelector(".factory-start-notice")).toBeNull(),
  );
});

it("does not navigate or open anything when a start stage fails", async () => {
  const { vi } = await import("vitest");
  const { waitForFast } = await import("../../test/wait-for.ts");
  const card = createFactoryCard({ agentId: "writer" });
  const client = createFactoryTestClient(() => {
    throw Object.assign(new Error("The prompt could not be sent"), {
      code: "MESSAGE_FAILED",
      stage: "send",
    });
  });
  const onOpenSession = vi.fn();
  const view = createFactoryView({
    client,
    canWrite: true,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    onOpenSession,
  });
  Object.assign(view.state, { cards: [card], detailCardId: card.id, mutationReadiness: "ready" });
  view.renderView();
  view.container
    .querySelector<HTMLButtonElement>('.factory-detail__actions [aria-label="Start work"]')!
    .click();
  await waitForFast(() => expect(view.state.error).toContain("prompt could not be sent"));
  expect(onOpenSession).not.toHaveBeenCalled();
  expect(view.container.querySelector(".factory-start-notice")).toBeNull();
});

it("shows the key instead of navigating when the host cannot open sessions", async () => {
  const card = createFactoryCard({ agentId: "writer" });
  const client = createFactoryTestClient({
    "factory.cards.start": {
      card: { ...card, status: "in_progress" },
      sessionKey: "agent:writer:new",
    },
  });
  const view = createFactoryView({
    client,
    canWrite: true,
    agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    onOpenSession: undefined,
  });
  Object.assign(view.state, { cards: [card], detailCardId: card.id, mutationReadiness: "ready" });
  view.renderView();
  view.container
    .querySelector<HTMLButtonElement>('.factory-detail__actions [aria-label="Start work"]')!
    .click();
  const { waitForFast } = await import("../../test/wait-for.ts");
  await waitForFast(() => expect(view.container.querySelector(".factory-start-notice")).not.toBeNull());
  const notice = view.container.querySelector(".factory-start-notice")!;
  expect(notice.textContent).toContain("agent:writer:new");
  // No "Session" action exists without a host opener; the key stays selectable.
  expect(
    [...notice.querySelectorAll("button")].some(
      (button) => button.textContent?.trim() === "Session",
    ),
  ).toBe(false);
  expect(notice.querySelector("code")?.textContent).toBe("agent:writer:new");
});

it("opens exact sessions and keeps uncertain links available for backend recovery", async () => {
  const { vi } = await import("vitest");
  const { waitForFast } = await import("../../test/wait-for.ts");
  const onOpenSession = vi.fn();
  const card = createFactoryCard({ status: "in_progress", sessionKey: "agent:writer:linked" });
  const client = createFactoryTestClient(() => ({}));
  const view = createFactoryView({ onOpenSession, client });
  Object.assign(view.state, {
    cards: [card],
    detailCardId: card.id,
    mutationReadiness: "ready",
  });
  view.renderView({ sessions: [createGatewaySession({ key: card.sessionKey })] });
  const open = () => view.container.querySelector<HTMLButtonElement>('.factory-detail__actions [aria-label="Session"]')!;
  expect(open().textContent?.trim()).toBe("Session");
  open().click();
  expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: card.sessionKey });
  view.renderView({ sessions: [] });
  open().click();
  await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.discuss", {
    id: card.id,
  }));
  expect(onOpenSession).toHaveBeenCalledTimes(1);
  view.state.cards = [{ ...card, sessionKey: undefined }];
  const compact = {
    ...createGatewaySession(),
    rowMode: "compact",
    label: `${card.id} · ${card.title}`,
  };
  delete (compact as { pluginExtensions?: unknown }).pluginExtensions;
  view.renderView({ sessions: [compact] });
  expect(open().disabled).toBe(false);
  expect(open().title).not.toContain("unknown");
});

it("keeps the detail Session action focused while linked activity settles", () => {
  const sessionKey = "agent:writer:responding";
  const card = createFactoryCard({ status: "in_progress", sessionKey });
  const onOpenSession = vi.fn();
  const view = createFactoryView({ onOpenSession });
  Object.assign(view.state, { cards: [card], detailCardId: card.id });
  view.renderView({
    sessions: [
      createGatewaySession({
        key: sessionKey,
        hasActiveRun: false,
        hasActiveSubagentRun: true,
        status: "done",
      }),
    ],
  });
  const open = view.container.querySelector<HTMLButtonElement>(
    '.factory-detail__actions [aria-label="Session"]',
  )!;
  open.focus();
  expect(open.getAttribute("aria-busy")).toBe("true");
  expect(open.querySelector(".session-run-spinner")).not.toBeNull();
  open.click();
  expect(onOpenSession).toHaveBeenCalledWith({ sessionKey });

  view.renderView({
    sessions: [createGatewaySession({
      key: sessionKey,
      hasActiveRun: false,
      hasActiveSubagentRun: false,
      status: "done",
    })],
  });
  const settled = view.container.querySelector<HTMLButtonElement>(
    '.factory-detail__actions [aria-label="Session"]',
  )!;
  expect(settled).toBe(open);
  expect(document.activeElement).toBe(settled);
  expect(settled.getAttribute("aria-busy")).toBeNull();
  expect(settled.querySelector(".session-run-spinner")).toBeNull();
  expect(settled.querySelector("svg")).not.toBeNull();
});

  it("initially focuses the title while preserving roving keyboard tab navigation", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [createFactoryCard()];
    state.detailCardId = "card-1";
    renderView();
    const heading = container.querySelector("h2[autofocus]");
    expect(heading?.getAttribute("tabindex")).toBe("-1");
    const tabs = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs.some((tab) => tab.hasAttribute("autofocus"))).toBe(false);
    expect(tabs[0].getAttribute("aria-selected")).toBe("true");
    tabs[0].focus();
    tabs[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    viewFlush();
    expect(document.activeElement).toBe(tabs[1]);
    expect(tabs[1].getAttribute("aria-selected")).toBe("true");
    tabs[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    viewFlush();
    expect(document.activeElement).toBe(tabs[0]);
    expect(tabs[0].getAttribute("tabindex")).toBe("0");
  });

