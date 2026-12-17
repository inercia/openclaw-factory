import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import { openCreateModal } from "./view-card-modal.tsx";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView } from "./view.test-support.ts";

describe("Factory ticket destination", () => {
  it("routes creation to the explicitly selected store", async () => {
    const created = createFactoryCard({ id: "beta-ticket", title: "Isolated ticket" });
    const client = createFactoryTestClient({
      "factory.cards.create": { workspaceId: "beta", card: created },
    });
    const onStoreChange = vi.fn();
    const { state, container, renderView } = createFactoryView({ client, onStoreChange });
    state.workspaceId = "alpha";
    state.stores = [
      { id: "alpha", name: "Store Alpha" },
      { id: "beta", name: "Store Beta" },
    ];
    openCreateModal(state, {});
    renderView();

    const destination = expectDefined(
      container.querySelector<HTMLSelectElement>(".factory-draft__destination-store"),
      "destination store",
    );
    expect(destination.value).toBe("alpha");
    destination.value = "beta";
    destination.dispatchEvent(new Event("change", { bubbles: true }));
    const title = expectDefined(
      container.querySelector<HTMLInputElement>(".factory-draft__title"),
      "title",
    );
    title.value = "Isolated ticket";
    title.dispatchEvent(new InputEvent("input", { bubbles: true }));
    container.querySelector<HTMLFormElement>(".factory-draft")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );

    await waitForFast(() => expect(state.draftOpen).toBe(false));
    expect(client.request).toHaveBeenCalledWith(
      "factory.cards.create",
      expect.objectContaining({ workspaceId: "beta", title: "Isolated ticket" }),
    );
    expect(onStoreChange).toHaveBeenCalledWith("beta");
    expect(state.lastCreatedTicket).toMatchObject({ id: "beta-ticket", workspaceId: "beta" });
  });

  it("preserves the chosen destination after a validation error", async () => {
    const client = createFactoryTestClient(() => {
      throw new Error("The selected store is unavailable");
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.workspaceId = "alpha";
    state.stores = [{ id: "alpha" }, { id: "beta" }];
    openCreateModal(state, {});
    state.draftWorkspaceId = "beta";
    state.draftTitle = "Keep this draft";
    renderView();
    container.querySelector<HTMLFormElement>(".factory-draft")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );

    await waitForFast(() => expect(state.draftSaving).toBe(false));
    expect(state.draftOpen).toBe(true);
    expect(state.draftWorkspaceId).toBe("beta");
    expect(
      container.querySelector<HTMLSelectElement>(".factory-draft__destination-store")?.value,
    ).toBe("beta");
  });

  it("keeps the single-store flow free of a redundant selector", async () => {
    const created = createFactoryCard({ id: "one-ticket", title: "One store" });
    const client = createFactoryTestClient({
      "factory.cards.create": { workspaceId: "alpha", card: created },
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.workspaceId = "alpha";
    state.stores = [{ id: "alpha", name: "Only Store" }];
    openCreateModal(state, {});
    state.draftTitle = "One store";
    renderView();

    expect(container.querySelector(".factory-draft__destination-store")).toBeNull();
    container.querySelector<HTMLFormElement>(".factory-draft")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
    await waitForFast(() => expect(state.draftOpen).toBe(false));
    expect(client.request).toHaveBeenCalledWith(
      "factory.cards.create",
      expect.objectContaining({ workspaceId: "alpha" }),
    );
  });

  it("refuses a board owned by a different store", async () => {
    const client = createFactoryTestClient({
      "factory.cards.create": { workspaceId: "beta", card: createFactoryCard() },
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.workspaceId = "__all_stores__";
    state.stores = [{ id: "alpha" }, { id: "beta" }];
    state.boards = [
      { id: "alpha/shared", total: 0, active: 0, archived: 0, byStatus: {} },
      { id: "beta/shared", total: 0, active: 0, archived: 0, byStatus: {} },
    ];
    state.boardFilter = "alpha/shared";
    openCreateModal(state, {});
    state.draftWorkspaceId = "beta";
    state.draftTitle = "Do not redirect";
    renderView();
    container.querySelector<HTMLFormElement>(".factory-draft")!.dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );

    await waitForFast(() => expect(state.error).toContain("not beta"));
    expect(state.draftOpen).toBe(true);
    expect(client.request).not.toHaveBeenCalled();
  });
});
