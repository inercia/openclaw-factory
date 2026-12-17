import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import { createFactoryCard, createFactoryTestClient, createGatewaySession } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryView, textButton } from "./view.test-support.ts";
import { startWithRepositoryPrompt } from "./view-repository-start-dialog.tsx";

const agent = { agents: [{ id: "main" }], defaultId: "main" };

function cardWith(mode?: "managed" | "none") {
  return createFactoryCard({
    id: "code-1",
    title: "Implement the feature",
    agentId: "main",
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
        ...(mode ? { worktreeMode: mode } : {}),
      },
    },
  });
}

function renderCard(
  card: FactoryCard,
  options: { canWrite?: boolean; update?: (params: unknown) => unknown; start?: () => unknown } = {},
) {
  const calls: Array<[string, unknown]> = [];
  const assigned = {
    ...card,
    updatedAt: 2,
    metadata: {
      ...card.metadata,
      tickets: {
        ...card.metadata?.tickets!,
        repository: "/srv/openclaw-factory",
        worktreeMode: "managed" as const,
      },
    },
  };
  const started = { ...assigned, status: "in_progress" as const, updatedAt: 3 };
  const client = createFactoryTestClient((method, params) => {
    calls.push([method, params]);
    if (method === "factory.cards.update") return options.update?.(params) ?? { card: assigned };
    if (method === "factory.cards.start") {
      options.start?.();
      return { card: started, sessionKey: "agent:main:code-1" };
    }
    return {};
  });
  const view = createFactoryView({
    client,
    connected: true,
    canWrite: options.canWrite ?? true,
    agentsList: agent,
    workspaceId: "factory",
    requestGateway: vi.fn(async (method) => {
      if (method === "factory.viewer.repositories.list") {
        return {
          repositories: [
            { path: "/srv/openclaw-factory", label: "openclaw-factory", root: "/srv" },
          ],
        };
      }
      return {};
    }),
  });
  view.state.cards = [card];
  view.state.workspaceId = "factory";
  view.renderView();
  flush();
  return { ...view, calls, assigned, client };
}

function startButton(container: Element) {
  return expectDefined(
    container.querySelector<HTMLButtonElement>(".factory-card__start"),
    "Start button",
  );
}

function dialog(container: Element) {
  return expectDefined(container.querySelector<HTMLElement>("[data-test-dialog]"), "repository dialog");
}

describe("manual Start repository dialog", () => {
  it("prompts for managed tickets without a repository and assigns before starting once", async () => {
    const view = renderCard(cardWith("managed"));
    startButton(view.container).click();
    await waitForFast(() => expect(view.state.repositoryStartDialog).not.toBeNull());
    const modal = dialog(view.container);
    expect(modal.textContent).toContain("code-1");
    expect(modal.textContent).not.toContain("No repository (agent default)");

    await waitForFast(() =>
      expect(view.state.repositoryStartDialog?.repository).toBe(""),
    );
    const picker = modal.querySelector<HTMLInputElement>("[role=combobox]")!;
    picker.value = "/srv/openclaw-factory";
    picker.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
    flush();
    textButton(modal, "Assign and start").click();

    await waitForFast(() => expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(true));
    expect(view.calls.filter(([method]) => method === "factory.cards.update")).toEqual([
      [
        "factory.cards.update",
        expect.objectContaining({
          expectedUpdatedAt: 1,
          expectedStatus: "open",
          patch: { repository: "/srv/openclaw-factory", worktreeMode: "managed" },
        }),
      ],
    ]);
    expect(view.calls.filter(([method]) => method === "factory.cards.start")).toHaveLength(1);
    expect(view.state.repositoryStartDialog).toBeNull();
  });

  it("offers the agent default only when repository and mode are both absent", async () => {
    const view = renderCard(cardWith());
    startButton(view.container).click();
    await waitForFast(() => expect(view.state.repositoryStartDialog).not.toBeNull());
    const modal = dialog(view.container);
    expect(modal.textContent).toContain("No repository (agent default)");
    const defaultChoice = [...modal.querySelectorAll<HTMLInputElement>('input[type="radio"]')].at(1)!;
    defaultChoice.click();
    flush();
    textButton(modal, "Assign and start").click();
    await waitForFast(() => expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(true));
    expect(view.calls.find(([method]) => method === "factory.cards.update")?.[1]).toEqual(
      expect.objectContaining({ patch: { worktreeMode: "none" } }),
    );
  });

  it("does not prompt for worktreeMode none", async () => {
    const view = renderCard(cardWith("none"));
    startButton(view.container).click();
    await waitForFast(() => expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(true));
    expect(view.state.repositoryStartDialog).toBeNull();
    expect(view.calls.some(([method]) => method === "factory.cards.update")).toBe(false);
  });

  it("starts a no-checkout ticket directly without opening the repository dialog", async () => {
    const card = cardWith();
    const noCheckout = {
      ...card,
      metadata: {
        ...card.metadata,
        tickets: {
          ...card.metadata?.tickets!,
          integrationChoice: "none" as const,
          workdir: "/srv/operations",
        },
      },
    };
    const view = renderCard(noCheckout);
    startButton(view.container).click();
    await waitForFast(() => expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(true));
    expect(view.state.repositoryStartDialog).toBeNull();
    expect(view.calls.some(([method]) => method === "factory.cards.update")).toBe(false);
  });

  it("resumes a linked ticket without prompting for a repository", async () => {
    const linkedCard = cardWith("managed");
    const session = createGatewaySession({
      key: "agent:main:linked",
      status: "idle",
      hasActiveRun: false,
      pluginExtensions: [
        {
          pluginId: "factory",
          namespace: "ticket",
          value: {
            schemaVersion: 1,
            workspaceId: "factory",
            ticketId: linkedCard.id,
            launchSource: "manual",
            startedAt: "2026-01-01T00:00:00Z",
          },
        },
      ],
    });
    const view = renderCard(linkedCard);
    view.renderView({ sessions: [session] });
    startButton(view.container).click();
    await waitForFast(() => expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(true));
    expect(view.state.repositoryStartDialog).toBeNull();
    expect(view.calls.some(([method]) => method === "factory.cards.update")).toBe(false);
  });

  it("keeps the dialog and creates no session after an assignment conflict", async () => {
    const view = renderCard(cardWith("managed"), {
      update: () => {
        throw new Error("The ticket changed");
      },
    });
    startButton(view.container).click();
    await waitForFast(() => expect(view.state.repositoryStartDialog).not.toBeNull());
    const modal = dialog(view.container);
    const picker = modal.querySelector<HTMLInputElement>("[role=combobox]")!;
    picker.value = "/srv/openclaw-factory";
    picker.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
    flush();
    textButton(modal, "Assign and start").click();
    await waitForFast(() => expect(modal.textContent).toContain("The ticket changed"));
    expect(view.state.repositoryStartDialog).not.toBeNull();
    expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(false);
  });

  it("keeps the assigned repository visible when Start validation fails", async () => {
    const view = renderCard(cardWith("managed"), {
      start: () => {
        throw new Error("The selected repository is not usable");
      },
    });
    startButton(view.container).click();
    await waitForFast(() => expect(view.state.repositoryStartDialog).not.toBeNull());
    const modal = dialog(view.container);
    const picker = modal.querySelector<HTMLInputElement>("[role=combobox]")!;
    picker.value = "/srv/openclaw-factory";
    picker.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true }));
    flush();
    textButton(modal, "Assign and start").click();
    await waitForFast(() => expect(modal.textContent).toContain("The selected repository is not usable"));
    expect(view.state.repositoryStartDialog?.card.metadata?.tickets?.repository).toBe(
      "/srv/openclaw-factory",
    );
    expect(view.calls.filter(([method]) => method === "factory.cards.start")).toHaveLength(1);
  });

  it("cancel writes nothing and a second request focuses the existing dialog", async () => {
    const view = renderCard(cardWith("managed"));
    startButton(view.container).click();
    await waitForFast(() => expect(view.state.repositoryStartDialog).not.toBeNull());
    const current = view.state.repositoryStartDialog;
    const focused = vi.spyOn(HTMLElement.prototype, "focus");
    const opened = startWithRepositoryPrompt(
      { host: view.host, client: view.client, connected: true, canWrite: true, agentsList: agent, sessions: [] } as never,
      view.state.cards[0]!,
      vi.fn(),
      vi.fn(),
    );
    expect(opened).toBe(true);
    expect(view.state.repositoryStartDialog).toBe(current);
    await new Promise((resolve) => queueMicrotask(resolve));
    expect(focused).toHaveBeenCalled();
    focused.mockRestore();
    dialog(view.container).querySelector<HTMLButtonElement>('.factory-modal__actions button')?.click();
    expect(view.state.repositoryStartDialog).toBeNull();
    expect(view.calls.some(([method]) => method === "factory.cards.update")).toBe(false);
    expect(view.calls.some(([method]) => method === "factory.cards.start")).toBe(false);
  });

  it("shows read-only guidance without offering a write", async () => {
    const view = renderCard(cardWith("managed"), { canWrite: false });
    startButton(view.container).click();
    await waitForFast(() => expect(view.state.repositoryStartDialog).not.toBeNull());
    const modal = dialog(view.container);
    expect(modal.textContent).toContain("This board is read-only");
    expect(modal.textContent).toContain("bd update code-1 --set-metadata factory.repo=...");
    expect(modal.querySelector<HTMLButtonElement>('[type="submit"]')).toBeNull();
    expect(view.calls.some(([method]) => method === "factory.cards.update")).toBe(false);
  });
});
