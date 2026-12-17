import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView, openCardMenu, requireButton } from "./view.test-support.ts";

const parent = createFactoryCard({ id: "parent", title: "Parent epic", status: "open" });
const epic = createFactoryCard({
  id: "epic",
  title: "Assignable epic",
  status: "open",
  metadata: { tickets: { type: "epic" } },
});

function scopeClient(options: { unreadable?: boolean } = {}) {
  const calls: Array<[string, unknown]> = [];
  const client = createFactoryTestClient((method, params) => {
    calls.push([method, params]);
    if (method === "factory.cards.children") {
      if (options.unreadable) {
        return { children: [], childrenError: { code: "unavailable" } };
      }
      const issueId = (params as { issueId?: string } | undefined)?.issueId;
      return {
        children:
          issueId === "parent"
            ? [
                {
                  id: "child",
                  title: "Child",
                  status: "in_progress",
                  issueType: "task",
                  priority: 2,
                },
              ]
            : [],
      };
    }
    if (method === "factory.cards.move") return { card: null };
    if (method === "factory.cards.delete") return { deleted: true };
    return {};
  });
  return { client, calls };
}

function render(options: { unreadable?: boolean } = {}) {
  const { client, calls } = scopeClient(options);
  const view = createFactoryView({ client, connected: true, canWrite: true });
  view.state.cards = [parent];
  view.renderView();
  flush();
  return { ...view, calls };
}

function assignmentRender(options: { unreadable?: boolean; conflicts?: boolean } = {}) {
  const calls: Array<[string, unknown]> = [];
  const client = createFactoryTestClient((method, params) => {
    calls.push([method, params]);
    if (method === "factory.cards.assignCascadePlan") {
      if (options.unreadable) throw new Error("plan unavailable");
      return {
        plan: {
          epic: { id: "epic", title: epic.title, issueType: "epic", status: "open", assignee: "" },
          assignee: "programador",
          reassignExisting: false,
          entries: [
            {
              id: "child",
              title: "Child task",
              issueType: "task",
              status: "open",
              assignee: options.conflicts ? "other" : "",
              disposition: options.conflicts ? "conflict" : "assign",
            },
          ],
          counts: {
            found: 1,
            assign: options.conflicts ? 0 : 1,
            reassign: 0,
            same: 0,
            conflict: options.conflicts ? 1 : 0,
            blocked: 0,
          },
          caps: {
            maxDepth: 4,
            maxDescendants: 100,
            depthReached: false,
            countReached: false,
            unreadable: [],
            invalidRows: 0,
          },
        },
      };
    }
    if (method === "factory.cards.update") {
      return { card: { ...epic, agentId: "programador", updatedAt: 2 } };
    }
    if (method === "factory.cards.assignCascade") {
      return {
        card: { ...epic, agentId: "programador", updatedAt: 2 },
        cascade: {
          epicId: "epic",
          assignee: "programador",
          assigned: options.conflicts ? [] : ["child"],
          reassigned: [],
          skippedSame: [],
          conflicts: options.conflicts
            ? [{ id: "child", title: "Child task", assignee: "other" }]
            : [],
          blocked: [],
          failed: [],
          caps: {
            maxDepth: 4,
            maxDescendants: 100,
            depthReached: false,
            countReached: false,
            unreadable: [],
            invalidRows: 0,
          },
        },
      };
    }
    if (method === "factory.cards.list") return { cards: [], statuses: ["open"] };
    return {};
  });
  const view = createFactoryView({
    client,
    connected: true,
    canWrite: true,
    agentsList: { defaultId: "programador", agents: [{ id: "programador", name: "Programador" }] },
  });
  view.state.cards = [epic];
  view.renderView();
  flush();
  return { ...view, calls };
}

function cardOf(container: Element) {
  return expectDefined(container.querySelector<HTMLElement>(".factory-card"), ".factory-card");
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

function assignViaMenu(container: Element) {
  const panel = openCardMenu(cardOf(container));
  const summary = expectDefined(
    [...panel.querySelectorAll<HTMLElement>("summary")].find((node) =>
      (node.textContent ?? "").includes("Assign agent"),
    ),
    "assign agent submenu",
  );
  (summary.parentElement as HTMLDetailsElement).open = true;
  requireButton(summary.parentElement!, "Programador").click();
}

function dialogElement(container: Element) {
  return expectDefined(
    container.querySelector<HTMLElement>(".factory-bulk-dialog"),
    ".factory-bulk-dialog",
  );
}

function includeButton(container: Element) {
  return expectDefined(
    Array.from(dialogElement(container).querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => (button.textContent ?? "").trim().startsWith("Include descendants"),
    ),
    "include descendants button",
  );
}

function writeIds(calls: Array<[string, unknown]>, method: string) {
  return calls
    .filter(([called]) => called === method)
    .map(([, params]) => (params as { id: string }).id);
}

describe("scope confirmation", () => {
  it("offers epic-only, descendants, and cancel for agent assignment", async () => {
    const { container, state, calls } = assignmentRender();
    assignViaMenu(container);
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    const dialog = dialogElement(container);
    expect(dialog.textContent).toContain("Only this epic");
    expect(dialog.textContent).toContain("Include descendants (1)");
    expect(dialog.textContent).toContain("Child task");
    expect(dialog.textContent).toContain("1 unassigned");
    expect(writeIds(calls, "factory.cards.update")).toEqual([]);
    expect(writeIds(calls, "factory.cards.assignCascade")).toEqual([]);
    requireButton(dialog, "Cancel").click();
    expect(state.scopeDialog).toBeNull();
  });

  it("assigns only the epic with one guarded update", async () => {
    const { container, state, calls } = assignmentRender();
    assignViaMenu(container);
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    requireButton(dialogElement(container), "Only this epic").click();
    await waitForFast(() => expect(state.scopeDialog).toBeNull());
    expect(writeIds(calls, "factory.cards.update")).toEqual(["epic"]);
    expect(writeIds(calls, "factory.cards.assignCascade")).toEqual([]);
  });

  it("runs the frozen cascade and confirms conflicting reassignments separately", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { container, state, calls } = assignmentRender({ conflicts: true });
    assignViaMenu(container);
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    includeButton(container).click();
    await waitForFast(() => expect(state.scopeDialog).toBeNull());
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(confirm.mock.calls[0]?.[0]).toContain("child — other");
    const cascade = calls.find(([method]) => method === "factory.cards.assignCascade")?.[1] as
      | { reassignExisting?: boolean }
      | undefined;
    expect(cascade?.reassignExisting).toBe(false);
    confirm.mockRestore();
  });

  it("disables descendant assignment when the epic plan is unreadable", async () => {
    const { container, state, calls } = assignmentRender({ unreadable: true });
    assignViaMenu(container);
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    expect(dialogElement(container).textContent).toContain("plan unavailable");
    expect(includeButton(container).disabled).toBe(true);
    expect(requireButton(dialogElement(container), "Only this epic").disabled).toBe(false);
    expect(writeIds(calls, "factory.cards.update")).toEqual([]);
  });

  it("asks before moving a parent and cancel writes nothing", async () => {
    const { container, state, calls } = render();
    moveViaMenu(container, "Closed");
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    expect(writeIds(calls, "factory.cards.move")).toEqual([]);
    expect(dialogElement(container).textContent).toContain("Child");
    requireButton(dialogElement(container), "Cancel").click();
    expect(state.scopeDialog).toBeNull();
    expect(writeIds(calls, "factory.cards.move")).toEqual([]);
  });

  it("moves the confirmed descendants before the root", async () => {
    const { container, state, calls } = render();
    moveViaMenu(container, "Closed");
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    includeButton(container).click();
    await waitForFast(() => expect(state.scopeDialog?.stage).toBe("done"));
    expect(writeIds(calls, "factory.cards.move")).toEqual(["child", "parent"]);
    expect(state.scopeDialog?.report?.moved).toEqual(["child", "parent"]);
  });

  it("deletes descendants leaf-first after the destructive confirmation", async () => {
    const { container, state, calls } = render();
    const panel = openCardMenu(cardOf(container));
    requireButton(panel, "Delete ticket").click();
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    expect(writeIds(calls, "factory.cards.delete")).toEqual([]);
    expect(dialogElement(container).textContent).toContain("permanently deletes");
    includeButton(container).click();
    await waitForFast(() => expect(state.scopeDialog?.stage).toBe("done"));
    expect(writeIds(calls, "factory.cards.move")).toEqual(["child", "parent"]);
    expect(
      calls
        .filter(([method]) => method === "factory.cards.move")
        .map(([, params]) => params),
    ).toEqual([
      expect.objectContaining({
        id: "child",
        status: "in_progress",
        expectedStatus: "in_progress",
      }),
      expect.objectContaining({ id: "parent", status: "open", expectedStatus: "open" }),
    ]);
    expect(writeIds(calls, "factory.cards.delete")).toEqual(["child", "parent"]);
    expect(state.scopeDialog?.report?.deleted).toEqual(["child", "parent"]);
  });

  it("routes a drop on a parent through the same confirmation", async () => {
    const { container, state, calls } = render();
    const closed = expectDefined(
      [...container.querySelectorAll(".factory-column")].find((column) =>
        (column.textContent ?? "").includes("Closed"),
      ),
      "closed column",
    );
    const event = new MouseEvent("drop", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "dataTransfer", {
      value: { getData: () => parent.id, types: ["text/plain"] },
    });
    closed.dispatchEvent(event);
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    expect(writeIds(calls, "factory.cards.move")).toEqual([]);
  });

  it("disables a full cascade when the descendants read is incomplete", async () => {
    const { container, state } = render({ unreadable: true });
    moveViaMenu(container, "In progress");
    // Moving into progress first asks whether to start the acted-on ticket.
    // Move only composes with the descendant scope instead of replacing it.
    await waitForFast(() => expect(state.transitionDialog).not.toBeNull());
    requireButton(dialogElement(container), "Move only").click();
    await waitForFast(() => expect(state.scopeDialog).not.toBeNull());
    expect(includeButton(container).disabled).toBe(true);
  });
});
