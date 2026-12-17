import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { describe, expect, it, vi } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
  createGatewaySession,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView } from "./view.test-support.ts";

describe("detail workspace properties", () => {
  it("writes repository and checkout choice through guarded card updates", async () => {
    const card = createFactoryCard({
      metadata: {
        tickets: {
          type: "task",
          repository: "/srv/original",
          worktreeMode: "managed",
        },
      },
    });
    const client = createFactoryTestClient((method, params) => {
      if (method !== "factory.cards.update") throw new Error(`Unexpected request: ${method}`);
      const patch = (params as { patch: Record<string, unknown> }).patch;
      return {
        card: {
          ...card,
          updatedAt: card.updatedAt + 1,
          metadata: {
            ...card.metadata,
            tickets: { ...card.metadata?.tickets, ...patch },
          },
        },
      };
    });
    const requestGateway = vi.fn(async () => ({
      repositories: [
        { path: "/srv/original", label: "original", root: "/srv/original" },
        { path: "/srv/next", label: "next", root: "/srv/next" },
      ],
    }));
    const { state, container, renderView } = createFactoryView({ client, requestGateway });
    state.cards = [card];
    state.detailCardId = card.id;
    state.detailTab = "details";
    state.workspaceId = "openclaw-beads";
    renderView();

    const repository = expectDefined(
      container.querySelector<HTMLInputElement>(".factory-repository-picker__input"),
      "repository input",
    );
    const save = expectDefined(
      container.querySelector<HTMLButtonElement>(".factory-detail__workspace-save"),
      "repository save",
    );
    expect(repository.closest(".factory-repository-picker")?.nextElementSibling).toBe(save);
    expect(save.disabled).toBe(true);
    repository.value = "/srv/next";
    repository.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await waitForFast(() => expect(save.disabled).toBe(false));
    save.click();
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.update", {
        id: card.id,
        expectedUpdatedAt: card.updatedAt,
        expectedStatus: card.status,
        expectedAssignee: "",
        patch: { repository: "/srv/next" },
      }),
    );
    await waitForFast(() => expect(state.busyCardIds.size).toBe(0));

    renderView();
    const mode = expectDefined(
      container.querySelector<HTMLInputElement>('.factory-worktree-mode-control input[role="switch"]'),
      "checkout mode",
    );
    mode.checked = false;
    mode.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.update", {
        id: card.id,
        expectedUpdatedAt: 2,
        expectedStatus: card.status,
        expectedAssignee: "",
        patch: { worktreeMode: "none" },
      }),
    );
  });

  it("keeps repository refresh, Enter submission and saving state usable", async () => {
    const card = createFactoryCard({
      metadata: { tickets: { type: "task", repository: "/srv/original" } },
    });
    let finishUpdate: (() => void) | undefined;
    const client = createFactoryTestClient((method) => {
      if (method !== "factory.cards.update") throw new Error(`Unexpected request: ${method}`);
      return new Promise((resolve) => {
        finishUpdate = () => resolve({
          card: {
            ...card,
            updatedAt: card.updatedAt + 1,
            metadata: { tickets: { type: "task", repository: "/srv/next" } },
          },
        });
      });
    });
    const requestGateway = vi.fn(async () => ({ repositories: [] }));
    const { state, container, renderView } = createFactoryView({ client, requestGateway });
    state.cards = [card];
    state.detailCardId = card.id;
    state.detailTab = "details";
    state.workspaceId = "openclaw-beads";
    renderView();

    await waitForFast(() =>
      expect(requestGateway).toHaveBeenCalledWith("factory.viewer.repositories.list", {
        workspaceId: "openclaw-beads",
      }),
    );
    const refresh = expectDefined(
      container.querySelector<HTMLButtonElement>(".factory-repository-picker__refresh"),
      "repository refresh",
    );
    await waitForFast(() => expect(refresh.disabled).toBe(false));
    refresh.click();
    await waitForFast(() =>
      expect(requestGateway).toHaveBeenCalledWith("factory.viewer.repositories.list", {
        workspaceId: "openclaw-beads",
        refresh: true,
      }),
    );

    const repository = expectDefined(
      container.querySelector<HTMLInputElement>(".factory-repository-picker__input"),
      "repository input",
    );
    const apply = expectDefined(
      container.querySelector<HTMLButtonElement>(".factory-detail__workspace-save"),
      "repository Apply",
    );
    repository.value = "/srv/next";
    repository.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await waitForFast(() => expect(apply.disabled).toBe(false));
    repository.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.update", expect.objectContaining({
        patch: { repository: "/srv/next" },
      })),
    );
    expect(repository.disabled).toBe(true);
    expect(refresh.disabled).toBe(true);
    expect(apply.disabled).toBe(true);

    expectDefined(finishUpdate, "repository update completion")();
    await waitForFast(() => expect(state.busyCardIds.size).toBe(0));
  });

  it("shows unset values and the legacy working directory fallback", () => {
    const card = createFactoryCard({
      metadata: { tickets: { type: "task", workdir: "/srv/legacy" } },
    });
    const { state, container, renderView } = createFactoryView({
      client: createFactoryTestClient({}),
      requestGateway: vi.fn(async () => ({ repositories: [] })),
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.detailTab = "details";
    state.workspaceId = "openclaw-beads";
    renderView();
    expect(container.querySelector<HTMLInputElement>(".factory-repository-picker__input")?.value).toBe("");
    const mode = container.querySelector<HTMLInputElement>('.factory-worktree-mode-control input[role="switch"]');
    expect(mode?.checked).toBe(false);
    expect(mode?.indeterminate).toBe(true);
    expect(container.querySelector(".factory-worktree-mode-control")?.textContent).toContain("Unset");
    expect(container.querySelector<HTMLInputElement>('input[aria-label="Working directory"]')?.value).toBe(
      "/srv/legacy",
    );
  });

  it("shows no-checkout as the workspace mode", () => {
    const card = createFactoryCard({
      metadata: {
        tickets: {
          type: "task",
          integrationChoice: "none",
          workdir: "/srv/operations",
        },
      },
    });
    const { state, container, renderView } = createFactoryView({
      client: createFactoryTestClient({}),
      requestGateway: vi.fn(async () => ({ repositories: [] })),
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.detailTab = "details";
    renderView();
    expect(container.querySelector(".factory-detail__workspace-row")?.textContent).not.toContain(
      "Repository missing",
    );
    const modeRow = [...container.querySelectorAll<HTMLElement>(
      ".factory-detail__workspace-row",
    )].find((row) => row.textContent?.includes("Checkout mode"));
    expect(modeRow?.textContent).toContain("No checkout");
    expect(container.querySelector(".factory-no-checkout-chip")?.getAttribute("title")).toContain(
      "/srv/operations",
    );
  });

  it.each([
    { label: "read-only", canWrite: false, live: false },
    { label: "live session", canWrite: true, live: true },
  ])("locks workspace properties on a $label board", ({ canWrite, live }) => {
    const card = createFactoryCard({
      sessionKey: live ? "agent:main:live-workspace" : undefined,
      metadata: {
        tickets: {
          type: "task",
          repository: "/srv/project",
          worktreeMode: "managed",
        },
      },
    });
    const sessions = live
      ? [createGatewaySession({ key: "agent:main:live-workspace", hasActiveRun: true })]
      : [];
    const { state, container, renderView } = createFactoryView({
      canWrite,
      client: createFactoryTestClient({}),
      sessions,
      requestGateway: vi.fn(async () => ({ repositories: [] })),
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.detailTab = "details";
    state.workspaceId = "openclaw-beads";
    renderView();
    const properties = expectDefined(
      container.querySelector<HTMLElement>("#factory-detail-panel-details"),
      "details panel",
    );
    const repository = container.querySelector<HTMLInputElement>(
      ".factory-repository-picker__input",
    );
    if (repository) expect(repository.value).toBe("/srv/project");
    else expect(properties.textContent).toContain("/srv/project");
    expect(properties.textContent).toContain("Managed worktree");
    if (live) {
      expect(container.querySelector<HTMLInputElement>(".factory-repository-picker__input")?.disabled).toBe(true);
      expect(container.querySelector<HTMLInputElement>('.factory-worktree-mode-control input[role="switch"]')?.disabled).toBe(true);
      expect(properties.textContent).toContain("This ticket has a live session");
    } else {
      expect(container.querySelector(".factory-repository-picker__input")).toBeNull();
      expect(container.querySelector(".factory-worktree-mode-control")).toBeNull();
    }
  });
});
