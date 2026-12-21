import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, render } from "@solidjs/web";
import { flush } from "solid-js";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { waitForFast } from "../../test/wait-for.ts";
import {
  createFactoryRenderProps,
  createFactoryView,
  createLoadedFactoryState,
  openCardMenu,
  requireButton,
  textButton,
} from "./view.test-support.ts";
import { CardMoveControl, moveCardToStatus } from "./view-card-actions.tsx";

const agentsList = { defaultId: "main", agents: [{ id: "main" }] };

function childrenOf(params: unknown, tree: Record<string, unknown[]> = {}) {
  const issueId = (params as { issueId?: string } | undefined)?.issueId ?? "";
  return { children: tree[issueId] ?? [] };
}

function client(options: { tree?: Record<string, unknown[]>; started?: FactoryCard } = {}) {
  const calls: Array<[string, unknown]> = [];
  const started = options.started;
  const testClient = createFactoryTestClient((method, params) => {
    calls.push([method, params]);
    if (method === "factory.cards.children") return childrenOf(params, options.tree);
    if (method === "factory.cards.start") {
      return started
        ? { card: started, sessionKey: started.sessionKey }
        : { card: null, sessionKey: null };
    }
    if (method === "factory.cards.resume") {
      return started
        ? { card: started, sessionKey: started.sessionKey }
        : { card: null, sessionKey: null };
    }
    if (method === "factory.cards.move") return { card: null };
    return {};
  });
  return { client: testClient, calls };
}

function renderBoard(card: FactoryCard, options: { tree?: Record<string, unknown[]>; started?: FactoryCard } = {}) {
  const { client: testClient, calls } = client(options);
  const onOpenSession = vi.fn();
  const overrides = {
    client: testClient,
    connected: true,
    canWrite: true,
    agentsList,
    onOpenSession,
  };
  const view = createFactoryView(overrides);
  view.state.cards = [card];
  view.renderView();
  flush();
  return { ...view, calls, onOpenSession, props: createFactoryRenderProps(view.host, overrides) };
}

function cardOf(container: Element) {
  return expectDefined(container.querySelector<HTMLElement>(".factory-card"), ".factory-card");
}

function dialogElement(container: Element) {
  return expectDefined(
    container.querySelector<HTMLElement>("[data-test-dialog]"),
    "transition dialog",
  );
}

function moveViaMenu(container: Element, status: string) {
  const panel = openCardMenu(cardOf(container));
  const summary = expectDefined(
    [...panel.querySelectorAll<HTMLElement>("summary")].find((node) =>
      (node.textContent ?? "").includes("Move to"),
    ),
    "move submenu",
  );
  (summary.parentElement as HTMLDetailsElement).open = true;
  const target = expectDefined(
    [...panel.querySelectorAll<HTMLButtonElement>("[role='menuitemradio']")].find(
      (button) => (button.textContent ?? "").trim() === status,
    ),
    `move target ${status}`,
  );
  target.click();
}

function methodIds(calls: Array<[string, unknown]>, method: string) {
  return calls
    .filter(([called]) => called === method)
    .map(([, params]) => (params as { id?: string }).id);
}

describe("manual move transition confirmation", () => {
  it("asks before starting an open ticket and cancel writes nothing", async () => {
    const card = createFactoryCard({ id: "a1", title: "Build the board", agentId: "main" });
    const { container, state, calls } = renderBoard(card);

    moveViaMenu(container, "In progress");
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());

    const dialog = dialogElement(container);
    expect(dialog.textContent).toContain("Build the board");
    expect(dialog.textContent).toContain("a1 moves from Open to In progress");
    expect(dialog.textContent).toContain("main");
    expect(dialog.textContent).toContain("Only this ticket is started");
    expect(methodIds(calls, "factory.cards.start")).toEqual([]);
    expect(methodIds(calls, "factory.cards.move")).toEqual([]);

    // Cancel owns the initial focus and writes nothing.
    expect(textButton(dialog, "Cancel").autofocus).toBe(true);
    textButton(dialog, "Cancel").click();
    expect(state.transitionDialog).toBeNull();
    expect(methodIds(calls, "factory.cards.start")).toEqual([]);
    expect(methodIds(calls, "factory.cards.move")).toEqual([]);
  });

  it("runs the Start workflow when the person asks for it", async () => {
    const card = createFactoryCard({ id: "a1", title: "Build the board", agentId: "main" });
    const started = {
      ...card,
      status: "in_progress" as const,
      updatedAt: 2,
      sessionKey: "agent:main:new",
    };
    const { container, state, calls, onOpenSession } = renderBoard(card, { started });

    moveViaMenu(container, "In progress");
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());
    requireButton(dialogElement(container), "Start work").click();

    await waitForFast(() => expect(state.cards[0]?.status).toBe("in_progress"));
    expect(state.transitionDialog).toBeNull();
    expect(methodIds(calls, "factory.cards.start")).toEqual(["a1"]);
    expect(methodIds(calls, "factory.cards.move")).toEqual([]);
    expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: "agent:main:new" });
  });

  it("composes Move only with the existing descendant scope and starts nothing", async () => {
    const parent = createFactoryCard({ id: "parent", title: "Parent epic", status: "blocked" });
    const tree = {
      parent: [{ id: "child", title: "Child", status: "open", issueType: "task", priority: 2 }],
    };
    const { container, state, calls } = renderBoard(parent, { tree });

    moveViaMenu(container, "In progress");
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());
    const dialog = dialogElement(container);
    expect(dialog.textContent).toContain("Descendants are not started");
    expect(dialog.textContent).toContain("No agent assigned");
    expect(textButton(dialog, "Resume work").disabled).toBe(true);

    textButton(dialog, "Move only").click();
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    expect(state.transitionDialog).toBeNull();
    expect(methodIds(calls, "factory.cards.resume")).toEqual([]);
    expect(methodIds(calls, "factory.cards.start")).toEqual([]);

    const scope = expectDefined(
      container.querySelector<HTMLElement>(".factory-bulk-dialog"),
      "scope dialog",
    );
    textButton(scope, "Only this ticket").click();
    await waitForFast(() => expect(state.scopeDialog?.stage).toBe("done"));
    expect(calls.filter(([method]) => method === "factory.cards.move")).toEqual([
      [
        "factory.cards.move",
        expect.objectContaining({ id: "parent", status: "in_progress", expectedStatus: "blocked" }),
      ],
    ]);
    expect(methodIds(calls, "factory.cards.resume")).toEqual([]);
  });

  it("asks the same question from the status control and its arrow keys", async () => {
    const card = createFactoryCard({ id: "a1", title: "Build the board", agentId: "main" });
    const { host, state } = createLoadedFactoryState();
    state.cards = [card];
    const { client: testClient } = client();
    const container = document.createElement("div");
    document.body.append(container);
    const dispose = render(
      () =>
        createComponent(CardMoveControl, {
          factory: createFactoryRenderProps(host, {
            client: testClient,
            connected: true,
            canWrite: true,
            agentsList,
          }),
          card,
          busy: false,
        }),
      container,
    );
    onTestFinished(() => {
      dispose();
      container.remove();
    });
    flush();
    const select = expectDefined(
      container.querySelector<HTMLSelectElement>(".factory-card__move-select"),
      "status selector",
    );
    select.value = "in_progress";
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());

    state.transitionDialog = null;
    select.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
    );
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());
  });

  it("routes a drop into progress through the same confirmation", async () => {
    const card = createFactoryCard({ id: "a1", title: "Build the board", agentId: "main" });
    const { container, state, calls } = renderBoard(card);
    const column = expectDefined(
      [...container.querySelectorAll(".factory-column")].find((node) =>
        (node.textContent ?? "").includes("In progress"),
      ),
      "in progress column",
    );
    const event = new MouseEvent("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { getData: () => card.id, types: ["text/plain"] },
    });
    column.dispatchEvent(event);
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());
    expect(methodIds(calls, "factory.cards.move")).toEqual([]);
  });

  it("keeps unrelated and same-status moves as they were", async () => {
    const card = createFactoryCard({ id: "a1", title: "Build the board", agentId: "main" });
    const { container, state, calls, props } = renderBoard(card);

    // A transition no rule owns still moves immediately, with no confirmation.
    moveViaMenu(container, "Closed");
    await waitForFast(() => expect(methodIds(calls, "factory.cards.move")).toEqual(["a1"]));
    expect(state.transitionDialog).toBeNull();

    // A same-status move is a no-op: no dialog and no write.
    calls.length = 0;
    await moveCardToStatus(props, card, "open");
    expect(state.transitionDialog).toBeNull();
    expect(calls.filter(([method]) => method === "factory.cards.move")).toEqual([]);
  });

  it("keeps a rejected close visible and preserves the actionable failure", async () => {
    const card = createFactoryCard({
      id: "a1",
      title: "Fix closure",
      status: "blocked",
      agentId: "main",
    });
    const refusal = new Error("Cannot close: the ticket still has an open blocker");
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.children") return { children: [] };
      if (method === "factory.cards.move") throw refusal;
      if (method === "factory.cards.list") return { cards: [card], statuses: ["blocked", "closed"] };
      return {};
    });
    const view = createFactoryView({ client, canWrite: true, connected: true, agentsList });
    view.state.cards = [card];
    view.state.detailCardId = card.id;
    view.renderView();

    await moveCardToStatus(
      createFactoryRenderProps(view.host, { client, canWrite: true, connected: true, agentsList }),
      card,
      "closed",
    );

    expect(view.state.cards[0]?.status).toBe("blocked");
    await waitForFast(() =>
      expect(view.container.textContent).toContain("Cannot close: the ticket still has an open blocker"),
    );
    expect(client.request).toHaveBeenCalledWith(
      "factory.cards.move",
      expect.objectContaining({ id: "a1", status: "closed", expectedStatus: "blocked" }),
    );
  });

  it("starts a deferred ticket now when the move is confirmed", async () => {
    const card = createFactoryCard({
      id: "a1",
      title: "Scheduled work",
      status: "deferred",
      agentId: "main",
    });
    const started = {
      ...card,
      status: "in_progress" as const,
      updatedAt: 2,
      sessionKey: "agent:main:new",
    };
    const { container, state, calls } = renderBoard(card, { started });

    moveViaMenu(container, "In progress");
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());
    const dialog = dialogElement(container);
    // Deferred is not blocked and has no link, so the direct choice is Start
    // work; the confirmation explains that it replaces the stored schedule.
    expect(dialog.textContent).toContain("Start work");
    expect(dialog.textContent).toContain("This ticket is deferred");
    requireButton(dialog, "Start work").click();

    await waitForFast(() => expect(state.cards[0]?.status).toBe("in_progress"));
    expect(calls.find(([method]) => method === "factory.cards.start")?.[1]).toEqual({
      id: "a1",
      startNow: true,
    });
  });

  it("treats Escape as Cancel", async () => {
    const card = createFactoryCard({ id: "a1", title: "Build the board", agentId: "main" });
    const { container, state, calls } = renderBoard(card);
    moveViaMenu(container, "In progress");
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());

    dialogElement(container).dispatchEvent(new Event("cancel"));
    expect(state.transitionDialog).toBeNull();
    expect(methodIds(calls, "factory.cards.start")).toEqual([]);
    expect(methodIds(calls, "factory.cards.move")).toEqual([]);
  });
});
