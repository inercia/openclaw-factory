import "../../test/dom.setup.ts";
import { describe, expect, it } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { buttonByLabel, createFactoryView } from "./view.test-support.ts";

const HEAD = "a".repeat(40);
function createPolicy() {
  return {
    status: "initialized" as const,
    revision: "v1:policy",
    policy: {
      integrationMode: "direct_merge" as const,
      targetBranch: "main",
      review: { required: false, reviewer: "either" as const, independent: false },
      cleanup: { afterIntegration: "manual" as const },
      integration: { execution: "manual" as const, trigger: "explicit" as const },
    },
  };
}

type MountOptions = {
  status?: Record<string, unknown> | Error | Promise<unknown>;
  integrateError?: Error;
  integrateResult?: unknown;
};

function mountPanel(options: MountOptions = {}) {
  const card = createFactoryCard({
    status: "ready_to_integrate",
    agentId: "programador",
  });
  const requests: { method: string; params: unknown }[] = [];
  const client = createFactoryTestClient((method, params) => {
    requests.push({ method, params });
    if (method === "factory.cards.deliveryStatus") {
      if (options.status instanceof Error) throw options.status;
      return options.status ?? { headSha: HEAD, blockers: [], diagnostics: [], legacy: false };
    }
    if (method === "factory.cards.integrationPreview") return {};
    if (method === "factory.cards.integrate") {
      if (options.integrateError) throw options.integrateError;
      return options.integrateResult ?? { state: "pending" };
    }
    if (method === "factory.cards.get") return card;
    if (method === "factory.cards.comments") return [];
    return {};
  });
  const { state, container, renderView } = createFactoryView({
    client,
    canWrite: true,
    deliveryCapabilities: {
      requestReview: false,
      reviewDecision: false,
      reviewAgent: false,
      integration: true,
      evidence: true,
    },
  });
  state.mutationReadiness = "ready";
  state.cards = [card];
  state.detailCardId = card.id;
  state.deliveryPolicy = createPolicy();
  renderView();
  return { card, container, requests, state, renderView };
}

describe("agent-first staged integration", () => {
  it.each([
    ["missing source", new Error("The primary implementation session has no verified worktree")],
    ["dirty source", new Error("The source worktree is dirty")],
    ["dirty target", new Error("The target worktree is dirty")],
    ["both dirty", new Error("The source and target worktrees are dirty")],
    ["loading", new Promise(() => {})],
  ])("keeps both Integrate controls enabled when readiness reports %s", async (_name, status) => {
    const { card, container, requests } = mountPanel({ status });
    const controls = await waitForFast(() => {
      const buttons = [...container.querySelectorAll<HTMLButtonElement>(".factory-detail__header-execution button, .factory-delivery-evidence button")]
        .filter((button) => button.textContent?.trim() === "Integrate");
      expect(buttons).toHaveLength(2);
      // Both controls share the dispatch admission: readiness problems are the
      // ticket agent's to resolve, not a reason to hide the prompt.
      expect(buttons[0]!.disabled).toBe(false);
      expect(buttons[1]!.disabled).toBe(false);
      return buttons;
    });
    // The lower evidence-panel action keeps its direct integration behavior.
    controls[1]!.click();
    await waitForFast(() => {
      expect(requests.filter((request) => request.method === "factory.cards.integrate")).toEqual([
        { method: "factory.cards.integrate", params: { id: card.id } },
      ]);
      expect(container.textContent).toContain("Integration request sent");
    });
    expect(requests.some((request) => request.method === "factory.cards.deliverySourceCandidates")).toBe(false);
    expect(container.textContent).not.toContain("Integrate anyway");
    expect(container.querySelector(".factory-delivery-evidence__hint")).toBeNull();
    // No session is linked, so the header offers to create and open one: a
    // conversation must stay possible from a ticket waiting for integration.
    const session = container.querySelector<HTMLButtonElement>('.factory-detail__actions [aria-label="Session"]');
    expect(session?.disabled).toBe(false);
  });

  it("dispatches staged integration from the detail header and reports success", async () => {
    const { card, container, requests } = mountPanel();
    const header = container.querySelector<HTMLButtonElement>(
      '.factory-detail__header-execution button[aria-label="Integrate"]',
    )!;

    header.click();
    await waitForFast(() => {
      expect(requests.filter((request) => request.method === "factory.cards.integrate")).toEqual([
        { method: "factory.cards.integrate", params: { id: card.id } },
      ]);
      expect(container.textContent).toContain("Integration request sent");
    });
  });

  it("surfaces a refused detail-header dispatch and leaves it actionable", async () => {
    const error = new Error("Integration dispatch refused: source worktree is stale");
    const { card, container, requests } = mountPanel({ integrateError: error });
    const header = container.querySelector<HTMLButtonElement>(
      '.factory-detail__header-execution button[aria-label="Integrate"]',
    )!;

    header.click();
    await waitForFast(() => {
      expect(requests.filter((request) => request.method === "factory.cards.integrate")).toEqual([
        { method: "factory.cards.integrate", params: { id: card.id } },
      ]);
      expect(container.querySelector('[role="alert"]')?.textContent).toContain(error.message);
      expect(header.disabled).toBe(false);
    });
  });

  it.each(["header", "evidence"] as const)(
    "surfaces a structured failed %s dispatch and allows retry",
    async (control) => {
      const reason = "Integration dispatch requires a ready integration episode";
      const { card, container, requests } = mountPanel({
        integrateResult: {
          state: "failed",
          phaseDispatch: { state: "failed", code: "WRONG_STATUS", reason },
        },
      });
      const integrate = control === "header"
        ? container.querySelector<HTMLButtonElement>(
          '.factory-detail__header-execution button[aria-label="Integrate"]',
        )!
        : [...container.querySelectorAll<HTMLButtonElement>(".factory-delivery-evidence button")]
          .find((button) => button.textContent?.trim() === "Integrate")!;

      integrate.click();
      await waitForFast(() => {
        const alert = container.querySelector('[role="alert"]');
        expect(alert?.textContent).toContain(reason);
        expect(alert?.textContent).toContain("WRONG_STATUS");
        expect(integrate.disabled).toBe(false);
      });
      expect(requests.filter((request) => request.method === "factory.cards.integrate"))
        .toHaveLength(1);
      expect(container.textContent).not.toContain("Integration request sent");
      expect(card.status).toBe("ready_to_integrate");
    },
  );

  it("keeps the board-card Integrate action as an integration trigger", async () => {
    const { card, container, requests, state, renderView } = mountPanel();
    state.detailCardId = null;
    state.viewMode = "board";
    renderView();
    const integrate = buttonByLabel(container, "Integrate")!;

    integrate.click();
    await waitForFast(() => {
      expect(requests.filter((request) => request.method === "factory.cards.integrate")).toEqual([
        { method: "factory.cards.integrate", params: { id: card.id } },
      ]);
    });
  });

  it.each(["activity", "progress", "details"] as const)(
    "dispatches from %s without changing tabs",
    async (tab) => {
      const { card, container, requests, state, renderView } = mountPanel();
      state.detailTab = tab;
      renderView();
      const header = container.querySelector<HTMLButtonElement>(
        '.factory-detail__header-execution button[aria-label="Integrate"]',
      )!;

      header.click();
      await waitForFast(() => {
        expect(requests.filter((request) => request.method === "factory.cards.integrate")).toEqual([
          { method: "factory.cards.integrate", params: { id: card.id } },
        ]);
        expect(state.detailTab).toBe(tab);
      });
    },
  );
});
