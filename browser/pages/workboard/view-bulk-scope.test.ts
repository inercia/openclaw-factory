import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { describe, expect, it } from "vitest";
import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView, requireButton, type SelectPicker } from "./view.test-support.ts";

const parent = createFactoryCard({ id: "parent", title: "Parent", status: "open", updatedAt: 5 });
const child = createFactoryCard({ id: "child", title: "Child", status: "open", updatedAt: 6 });

function bulkClient() {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const client = createFactoryTestClient((method, params) => {
    calls.push([method, (params ?? {}) as Record<string, unknown>]);
    if (method === "factory.cards.children") {
      const issueId = (params as { issueId?: string } | undefined)?.issueId;
      return {
        children:
          issueId === "parent"
            ? [{ id: "child", title: "Child", status: "open", issueType: "task", priority: 2 }]
            : [],
      };
    }
    if (method === "factory.cards.archive") {
      const id = (params as { id: string }).id;
      return { card: { ...child, id, title: id, status: "deferred" } };
    }
    if (method === "factory.cards.move") return { card: null };
    if (method === "factory.cards.delete") return { deleted: true };
    return {};
  });
  return { client, calls };
}

function render() {
  const { client, calls } = bulkClient();
  const view = createFactoryView({ client, connected: true, canWrite: true });
  view.state.cards = [parent];
  view.state.selectedCardIds = new Set([parent.id]);
  view.renderView();
  flush();
  return { ...view, calls };
}

function dialog(container: Element) {
  return expectDefined(container.querySelector<HTMLElement>(".factory-bulk-dialog"), ".factory-bulk-dialog");
}

function chooseDescendants(container: Element) {
  const radios = [...dialog(container).querySelectorAll<HTMLInputElement>("input[type='radio']")];
  const include = expectDefined(radios[1], "include descendants radio");
  include.click();
  expect(include.checked).toBe(true);
  flush();
}

function submit(container: Element) {
  const button = expectDefined(
    dialog(container).querySelector<HTMLButtonElement>("button[type='submit']"),
    "submit button",
  );
  expect(button.disabled).toBe(false);
  button.click();
}

function archiveIds(calls: Array<[string, Record<string, unknown>]>) {
  return calls.filter(([method]) => method === "factory.cards.archive").map(([, params]) => params.id);
}

describe("bulk scope confirmation", () => {
  it("asks before archiving a selected parent and cancel writes nothing", async () => {
    const { container, state, calls } = render();
    requireButton(container, "Archive").click();
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("confirm"));
    expect(dialog(container).textContent).toContain("Child");
    requireButton(dialog(container), "Cancel").click();
    expect(state.bulkDialog).toBeNull();
    expect(archiveIds(calls)).toEqual([]);
  });

  it("archives the selected card and its descendant once the scope includes it", async () => {
    const { container, state, calls } = render();
    requireButton(container, "Archive").click();
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("confirm"));
    chooseDescendants(container);
    expect(state.bulkDialog?.includeDescendants).toBe(true);
    submit(container);
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("done"));
    expect(archiveIds(calls)).toEqual(["child", "parent"]);
    expect(state.selectedCardIds.size).toBe(0);
    expect(state.bulkResult).toEqual({ completed: 1, skipped: 0, conflicts: 0, total: 1 });
    expect(state.bulkDialog?.report?.archived).toEqual(["child", "parent"]);
  });

  it("moves a parent and its descendants together", async () => {
    const { container, state, calls } = render();
    const picker = expectDefined(
      [...container.querySelectorAll<SelectPicker>(".factory-selection [data-test-select-picker]")].find(
        (item) => item.accessibleLabel === "Move to…",
      ),
      "bulk move picker",
    );
    picker.onSelect("closed");
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("confirm"));
    chooseDescendants(container);
    submit(container);
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("done"));
    expect(
      calls.filter(([method]) => method === "factory.cards.move").map(([, params]) => params.id),
    ).toEqual(["child", "parent"]);
    expect(state.bulkDialog?.report?.moved).toEqual(["child", "parent"]);
  });

  it("deletes descendants leaf-first through the guarded cascade", async () => {
    const { container, state, calls } = render();
    expectDefined(
      container.querySelector<HTMLButtonElement>(".factory-selection__delete"),
      ".factory-selection__delete",
    ).click();
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("confirm"));
    chooseDescendants(container);
    submit(container);
    await waitForFast(() => expect(state.bulkDialog?.stage).toBe("done"));
    expect(
      calls.filter(([method]) => method === "factory.cards.delete").map(([, params]) => params.id),
    ).toEqual(["child", "parent"]);
    expect(state.bulkDialog?.report?.deleted).toEqual(["child", "parent"]);
  });

  it("keeps a bulk delete with no descendants immediate to confirm", async () => {
    const { client } = bulkClient();
    const view = createFactoryView({ client, connected: true, canWrite: true });
    const leaf = createFactoryCard({ id: "leaf", title: "Leaf" });
    view.state.cards = [leaf];
    view.state.selectedCardIds = new Set([leaf.id]);
    view.renderView();
    flush();
    expectDefined(
      view.container.querySelector<HTMLButtonElement>(".factory-selection__delete"),
      ".factory-selection__delete",
    ).click();
    await waitForFast(() => expect(view.state.bulkDialog?.stage).toBe("confirm"));
    expect(view.state.bulkDialog?.includeDescendants).toBe(false);
  });
});
