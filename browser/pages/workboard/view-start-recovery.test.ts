import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { createComponent, render } from "@solidjs/web";
import { flush } from "solid-js";
import { afterEach, expect, it, onTestFinished, vi } from "vitest";
import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { StartExecutionButton } from "./view-card-actions.tsx";
import type { FactoryProps } from "./view-helpers.tsx";
import { createFactoryRenderProps, createLoadedFactoryState, textButton } from "./view.test-support.ts";

afterEach(() => vi.restoreAllMocks());

const missingMessage =
  "Ticket card-1 is in progress but no live session is linked to it. Start a new session for it?";
const archivedMessage =
  "The only session linked to ticket card-1 is archived. Start a new session for it?";

/** The transport asks once for recovery, then accepts the confirmed start. */
function recoveryClient(card: FactoryCard, reason: "missing-link" | "archived-link" = "missing-link") {
  const recovered = { ...card, sessionKey: "agent:main:dashboard:recovered" };
  const requests: unknown[] = [];
  const client = createFactoryTestClient((method, params) => {
    if (method !== "factory.cards.start") throw new Error(`Unexpected request: ${method}`);
    requests.push(params);
    if (requests.length > 1) return { card: recovered };
    throw Object.assign(new Error("This ticket is in progress but no live session is linked to it."), {
      code: "LINK_RECOVERY_REQUIRED",
      details: {
        type: "factory_start_recovery",
        ticketId: card.id,
        reason,
        status: "in_progress",
        archivedSessions: reason === "archived-link" ? ["agent:main:old"] : [],
      },
    });
  });
  return { client, requests, recovered };
}

function mountStart(
  card: FactoryCard,
  overrides: Partial<FactoryProps> = {},
) {
  const { host, state } = createLoadedFactoryState();
  state.mutationReadiness = "ready";
  state.cards = [card];
  const factory = createFactoryRenderProps(host, {
    canWrite: true,
    // Start admits only a known assignee; the live view always carries the list.
    agentsList: { defaultId: "main", agents: [{ id: "main" }] },
    ...overrides,
  });
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () =>
      createComponent(StartExecutionButton, {
        factory,
        card,
        engine: null,
        mode: "autonomous",
        detail: true,
      }),
    container,
  );
  onTestFinished(() => {
    dispose();
    container.remove();
  });
  flush();
  const button = expectDefined(
    container.querySelector<HTMLButtonElement>(".factory-card__start--autonomous"),
    "start button",
  );
  return { container, state, button, dispose };
}

function recoveryDialog(container: Element) {
  return waitForFast(() =>
    expectDefined(container.querySelector<HTMLElement>("[data-test-dialog]"), "recovery dialog"),
  );
}

it("confirms session recovery in the Delete completed dialog surface", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client, requests, recovered } = recoveryClient(card);
  const onOpenSession = vi.fn();
  const { container, button } = mountStart(card, { client, onOpenSession });

  button.click();
  const dialog = await recoveryDialog(container);
  // The host dialog contract carries the same label and description every board
  // confirmation exposes; the content root paints the shared panel.
  expect(dialog.getAttribute("aria-label")).toBe("Start a new session");
  expect(dialog.getAttribute("aria-description")).toBe(missingMessage);
  const section = expectDefined(
    dialog.querySelector<HTMLElement>(".factory-recovery-confirm"),
    "recovery section",
  );
  expect(section.querySelector("h2")?.textContent).toBe("Start a new session");
  expect(section.querySelector("p")?.textContent).toBe(missingMessage);
  // Cancel owns the initial focus and the confirm action is the primary button.
  expect(textButton(section, "Cancel").autofocus).toBe(true);
  expect(textButton(section, "Start a new session").classList.contains("primary")).toBe(true);

  textButton(section, "Start a new session").click();
  await waitForFast(() =>
    expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: recovered.sessionKey }),
  );
  // Confirming keeps the recovery handshake: one plain request, then one
  // explicit confirmation. Nothing is retried beyond that.
  expect(requests).toEqual([{ id: card.id }, { id: card.id, confirm: true }]);
  expect(container.querySelector("[data-test-dialog]")).toBeNull();
});

it("returns focus to the Start control once the dialog closes", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client } = recoveryClient(card);
  const { container, button } = mountStart(card, { client });

  button.click();
  await recoveryDialog(container);

  const mountDialog = factoryTestHost().host.components.mountDialog as ReturnType<typeof vi.fn>;
  expect(mountDialog.mock.calls.at(-1)?.[1]).toHaveProperty("returnFocusTarget", button);
});

it("cancels recovery without creating or opening a session", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client, requests } = recoveryClient(card, "archived-link");
  const onOpenSession = vi.fn();
  const { container, button, state } = mountStart(card, { client, onOpenSession });

  button.click();
  const dialog = await recoveryDialog(container);
  // The localized archived-link copy replaces the missing-link copy verbatim.
  expect(dialog.getAttribute("aria-description")).toBe(archivedMessage);

  textButton(dialog, "Cancel").click();
  await waitForFast(() => expect(state.error).toContain("No new session was created"));
  expect(requests).toEqual([{ id: card.id }]);
  expect(onOpenSession).not.toHaveBeenCalled();
  expect(container.querySelector("[data-test-dialog]")).toBeNull();
});

it("treats Escape and dismissal as a decline", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client, requests } = recoveryClient(card);
  const onOpenSession = vi.fn();
  const { container, button, state } = mountStart(card, { client, onOpenSession });

  button.click();
  const dialog = await recoveryDialog(container);
  const cancelEvent = new Event("cancel", { cancelable: true });
  dialog.dispatchEvent(cancelEvent);

  // Accepting the cancel lets the host close the dialog; the decision is no.
  expect(cancelEvent.defaultPrevented).toBe(false);
  await waitForFast(() => expect(state.error).toContain("No new session was created"));
  expect(requests).toEqual([{ id: card.id }]);
  expect(onOpenSession).not.toHaveBeenCalled();
  expect(container.querySelector("[data-test-dialog]")).toBeNull();
});

it("takes Escape itself so the dialog underneath stays open", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client, requests } = recoveryClient(card);
  const onOpenSession = vi.fn();
  const { container, button, state } = mountStart(card, { client, onOpenSession });

  button.click();
  const dialog = await recoveryDialog(container);
  const section = expectDefined(
    dialog.querySelector<HTMLElement>(".factory-recovery-confirm"),
    "recovery section",
  );
  // The card drawer is another dialog: its Escape handler must see nothing.
  let reachedAncestor = false;
  container.addEventListener("keydown", () => {
    reachedAncestor = true;
  });
  const escape = new KeyboardEvent("keydown", {
    key: "Escape",
    bubbles: true,
    cancelable: true,
  });
  section.dispatchEvent(escape);

  expect(escape.defaultPrevented).toBe(true);
  expect(reachedAncestor).toBe(false);
  await waitForFast(() => expect(state.error).toContain("No new session was created"));
  expect(requests).toEqual([{ id: card.id }]);
  expect(onOpenSession).not.toHaveBeenCalled();
  expect(container.querySelector("[data-test-dialog]")).toBeNull();
});

it("settles once when the confirmation is activated twice", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client, requests } = recoveryClient(card);
  const onOpenSession = vi.fn();
  const { container, button } = mountStart(card, { client, onOpenSession });

  button.click();
  const dialog = await recoveryDialog(container);
  const confirm = textButton(dialog, "Start a new session");
  confirm.click();
  confirm.click();

  await waitForFast(() => expect(onOpenSession).toHaveBeenCalledTimes(1));
  expect(requests).toEqual([{ id: card.id }, { id: card.id, confirm: true }]);
});

it("settles a pending decision as declined when the control unmounts", async () => {
  const card = createFactoryCard({ status: "in_progress", agentId: "main" });
  const { client, requests } = recoveryClient(card);
  const onOpenSession = vi.fn();
  const { container, button, state, dispose } = mountStart(card, { client, onOpenSession });

  button.click();
  await recoveryDialog(container);
  dispose();

  await waitForFast(() => expect(state.busyCardIds.size).toBe(0));
  expect(requests).toEqual([{ id: card.id }]);
  expect(onOpenSession).not.toHaveBeenCalled();
});
