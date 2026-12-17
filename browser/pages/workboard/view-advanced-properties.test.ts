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

function advancedPanel(container: HTMLElement): HTMLElement {
  return expectDefined(
    container.querySelector<HTMLElement>("#factory-detail-panel-details"),
    "advanced panel",
  );
}

function openAdvancedCard(options: {
  canWrite?: boolean;
  live?: boolean;
  client?: ReturnType<typeof createFactoryTestClient>;
}) {
  const sessionKey = options.live ? "agent:main:advanced-live" : undefined;
  const card = createFactoryCard({
    ...(sessionKey ? { sessionKey } : {}),
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        repository: "/srv/project",
        workdir: "/srv/legacy-workdir",
        worktreeMode: "managed",
        worktreeBaseRef: "main",
        worktreeName: "ticket",
        manualOnly: true,
        worktree: "/srv/legacy-worktree",
        worktreeBranch: "ticket/legacy",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  const sessions = options.live
    ? [
        createGatewaySession({
          key: sessionKey,
          hasActiveRun: true,
          worktree: { repoRoot: "/srv/managed-worktree", branch: "ticket/card-1" },
        }),
      ]
    : [];
  const view = createFactoryView({
    canWrite: options.canWrite !== false,
    client: options.client ?? createFactoryTestClient({}),
    sessions,
    requestGateway: vi.fn(async (method: string) => {
      if (method === "factory.viewer.repositories.list") {
        return { repositories: [{ path: "/srv/project", label: "project", root: "/srv/project" }] };
      }
      return { ok: true };
    }),
  });
  view.state.cards = [card];
  view.state.detailCardId = card.id;
  view.state.detailTab = "details";
  view.state.workspaceId = "openclaw-beads";
  view.renderView();
  return { ...view, card };
}

describe("advanced ticket properties", () => {
  it.each([
    { label: "Working directory", field: "workdir", value: "/srv/legacy-workdir" },
    { label: "Checkout base ref", field: "worktreeBaseRef", value: "main" },
    { label: "Checkout name prefix", field: "worktreeName", value: "ticket" },
  ])("keeps the $label Apply action inline and submits on Enter", async ({ label, field, value }) => {
    let finishUpdate: (() => void) | undefined;
    const client = createFactoryTestClient((method) => {
      if (method !== "factory.cards.update") throw new Error(`Unexpected request: ${method}`);
      return new Promise((resolve) => {
        finishUpdate = () => resolve({ card: view.card });
      });
    });
    const view = openAdvancedCard({ client });
    const panel = advancedPanel(view.container);
    const input = expectDefined(
      panel.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`),
      `${field} input`,
    );
    const apply = expectDefined(
      input.parentElement?.querySelector<HTMLButtonElement>(".factory-detail__advanced-save"),
      `${field} Apply`,
    );
    expect(input.nextElementSibling).toBe(apply);
    expect(apply.disabled).toBe(true);

    input.value = `${value}-next`;
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await waitForFast(() => expect(apply.disabled).toBe(false));
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.update", expect.objectContaining({
        patch: { [field]: `${value}-next` },
      })),
    );
    await waitForFast(() =>
      expect(
        advancedPanel(view.container).querySelector<HTMLInputElement>(
          `input[aria-label="${label}"]`,
        )?.disabled,
      ).toBe(true),
    );
    await waitForFast(() =>
      expect(
        advancedPanel(view.container)
          .querySelector<HTMLInputElement>(`input[aria-label="${label}"]`)
          ?.parentElement?.querySelector<HTMLButtonElement>(".factory-detail__advanced-save")
          ?.disabled,
      ).toBe(true),
    );

    expectDefined(finishUpdate, `${field} update completion`)();
    await waitForFast(() => expect(view.state.busyCardIds.size).toBe(0));
  });

  it("keeps advanced workspace metadata out of the overview tab", () => {
    const view = openAdvancedCard({ live: false });
    view.state.detailTab = "overview";
    view.renderView();
    const overview = expectDefined(
      view.container.querySelector<HTMLElement>("#factory-detail-panel-overview"),
      "overview panel",
    );
    expect(overview.textContent).not.toContain("Automation and workspace");
    expect(overview.textContent).not.toContain("Checkout mode");
    expect(overview.textContent).not.toContain("Managed worktree");
    expect(overview.querySelector('.factory-repository-picker__input')).toBeNull();
  });

  it("shows, edits and clears advanced metadata through guarded updates", async () => {
    let current = createFactoryCard();
    const client = createFactoryTestClient((method, params) => {
      if (method !== "factory.cards.update") return undefined;
      const patch = (params as { patch: Record<string, unknown> }).patch;
      current = {
        ...current,
        updatedAt: current.updatedAt + 1,
        metadata: {
          ...current.metadata,
          tickets: {
            ...current.metadata?.tickets,
            ...patch,
          } as NonNullable<typeof current.metadata>["tickets"],
        },
      };
      return { card: current };
    });
    const view = openAdvancedCard({ client });
    current = view.card;
    const panel = advancedPanel(view.container);
    expect(panel.textContent).toContain("Automation and workspace");
    expect(panel.querySelector<HTMLInputElement>('.factory-repository-picker__input')?.value).toBe("/srv/project");
    expect(panel.querySelector<HTMLInputElement>('input[aria-label="Checkout base ref"]')?.value).toBe("main");
    expect(panel.querySelector<HTMLInputElement>('input[aria-label="Checkout name prefix"]')?.value).toBe("ticket");
    expect(panel.textContent).toContain("Legacy worktree");
    expect(panel.textContent).toContain("/srv/legacy-worktree");

    const baseRef = expectDefined(
      panel.querySelector<HTMLInputElement>('input[aria-label="Checkout base ref"]'),
      "base ref",
    );
    baseRef.value = "";
    baseRef.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const apply = expectDefined(
      baseRef.closest(".factory-detail__advanced-row")?.querySelector<HTMLButtonElement>("button"),
      "apply",
    );
    await waitForFast(() => expect(apply.disabled).toBe(false));
    apply.click();
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.update", {
        id: view.card.id,
        expectedUpdatedAt: view.card.updatedAt,
        expectedStatus: view.card.status,
        expectedAssignee: "",
        patch: { worktreeBaseRef: "" },
      }),
    );

    await waitForFast(() => expect(view.state.busyCardIds.size).toBe(0));
    view.renderView();
    const manualOnly = expectDefined(
      advancedPanel(view.container).querySelector<HTMLInputElement>(
        'input[aria-label="Do not start automatically"]',
      ),
      "manual-only switch",
    );
    manualOnly.checked = false;
    manualOnly.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.update", expect.objectContaining({
        patch: { manualOnly: false },
      })),
    );
  });

  it("keeps read-only boards display-only", () => {
    const view = openAdvancedCard({ canWrite: false });
    const panel = advancedPanel(view.container);
    expect(panel.textContent).toContain("/srv/project");
    expect(panel.textContent).toContain("Managed worktree");
    expect(panel.textContent).toContain("Yes");
    expect(panel.querySelector("input")).toBeNull();
  });

  it("disables next-session fields while showing the linked managed worktree", () => {
    const view = openAdvancedCard({ live: true });
    const panel = advancedPanel(view.container);
    for (const input of panel.querySelectorAll<HTMLInputElement>("input")) {
      expect(input.disabled).toBe(true);
    }
    expect(panel.textContent).toContain("/srv/managed-worktree");
    expect(panel.textContent).toContain("ticket/card-1");
    expect(panel.textContent).toContain("These changes apply only after that session ends");
  });
});
