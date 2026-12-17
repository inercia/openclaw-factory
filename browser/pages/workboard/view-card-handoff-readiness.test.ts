import { createComponent, render } from "@solidjs/web";
import { describe, expect, it } from "vitest";
import "../../test/dom.setup.ts";
import { createFactoryCard, createFactoryTestClient } from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { createFactoryRenderProps, createFactoryView } from "./view.test-support.ts";
import { CardStatusActionBar } from "./view-card-actions.tsx";

const HEAD = "a".repeat(40);

function policy(reviewRequired: boolean) {
  return {
    status: "initialized" as const,
    revision: "v1:policy",
    policy: {
      integrationMode: "direct_merge" as const,
      targetBranch: "main",
      review: { required: reviewRequired, reviewer: "human" as const, independent: false },
      cleanup: { afterIntegration: "manual" as const },
      integration: { execution: "manual" as const, trigger: "explicit" as const, handoff: "staged" as const },
    },
  };
}

const sourceUnverified = {
  ready: false,
  blocked: true,
  ticketStatus: "in_progress",
  blockers: ["source_unverified"],
  blockerDetails: [
    {
      code: "source_unverified",
      severity: "action_required" as const,
      message:
        "No verified source worktree is linked to this ticket's primary session (source_unverified).",
      actions: [
        {
          id: "recover_source",
          effect: "navigate" as const,
          label: "Recover source",
          description: "Shows only worktrees on this ticket's branch.",
          enabled: true,
          target: "source" as const,
        },
        {
          id: "open_session",
          effect: "prompt" as const,
          label: "Continue in session",
          description: "Resumes the retained primary session.",
          enabled: true,
          target: "session" as const,
        },
      ],
    },
  ],
  diagnostics: [],
  legacy: false,
  readinessRevision: "blocked|source_unverified",
};

type Options = {
  status?: unknown | Error | Promise<unknown> | ((call: number) => unknown);
  moveError?: Error;
  reviewRequired?: boolean;
  metadata?: Record<string, unknown>;
};

function mount(options: Options = {}) {
  const card = createFactoryCard({
    status: "in_progress",
    agentId: "programador",
    ...(options.metadata ? { metadata: options.metadata as never } : {}),
  });
  const requests: { method: string; params: unknown }[] = [];
  let statusCalls = 0;
  const client = createFactoryTestClient((method, params) => {
    requests.push({ method, params });
    if (method === "factory.cards.deliveryStatus") {
      statusCalls += 1;
      const value = options.status;
      const next = typeof value === "function"
        ? (value as (call: number) => unknown)(statusCalls)
        : value;
      if (next instanceof Error) throw next;
      if (next instanceof Promise) return next;
      return next ?? { ...sourceUnverified };
    }
    if (method === "factory.cards.deliveryRequirements") {
      const tickets = (options.metadata?.tickets ?? {}) as Record<string, boolean | undefined>;
      return {
        policy: "initialized",
        overrides: {
          ...(tickets.requireVerification !== undefined
            ? { requireVerification: tickets.requireVerification }
            : {}),
          ...(tickets.requireIntegration !== undefined
            ? { requireIntegration: tickets.requireIntegration }
            : {}),
        },
        board: {},
        requirements: {
          verification: true,
          integration: true,
          review: options.reviewRequired ?? false,
          mode: "direct_merge",
        },
      };
    }
    if (method === "factory.cards.children") return { children: [] };
    if (method === "factory.cards.move") {
      if (options.moveError) throw options.moveError;
      return { card: { ...card, status: "ready_to_integrate" } };
    }
    if (method === "factory.cards.deliveryRecover") {
      return {
        action: "open_session",
        outcome: "accepted",
        effect: "prompt",
        feedback: { tone: "info", title: "Recovery request sent", message: "sent" },
      };
    }
    return undefined;
  });
  const view = createFactoryView({
    canWrite: true,
    client,
    agentsList: { defaultId: "programador", agents: [{ id: "programador" }] },
  });
  view.state.mutationReadiness = "ready";
  view.state.cards = [card];
  view.state.deliveryPolicy = policy(options.reviewRequired ?? false);
  const props = createFactoryRenderProps(view.host, {
    canWrite: true,
    client,
    agentsList: { defaultId: "programador", agents: [{ id: "programador" }] },
  });
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () => createComponent(CardStatusActionBar, { factory: props, card }),
    container,
  );
  return {
    card,
    container,
    requests,
    statusCalls: () => statusCalls,
    dispose: () => {
      dispose();
      container.remove();
    },
  };
}

function buttonByLabel(container: HTMLElement, label: string) {
  return container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
}

function isUnavailable(button: HTMLButtonElement) {
  return button.disabled || button.getAttribute("aria-disabled") === "true";
}

describe("handoff readiness before the click", () => {
  it.each([320, 960])("leaves no warning-icon gap at %ipx drawer width", async (width) => {
    const mounted = mount();
    mounted.container.style.width = `${width}px`;
    try {
      await waitForFast(() => expect(buttonByLabel(mounted.container, "Integrate")).not.toBeNull());
      expect(mounted.container.querySelector(".factory-delivery-warning__trigger")).toBeNull();
      expect(buttonByLabel(mounted.container, "Integrate")!.parentElement
        ?.querySelector(":scope > .factory-delivery-warning")).toBeNull();
    } finally {
      mounted.dispose();
    }
  });

  it("greys a source_unverified handoff and offers the blocker's recovery actions", async () => {
    const mounted = mount();
    try {
      await waitForFast(() => {
        const button = buttonByLabel(mounted.container, "Integrate");
        expect(button).not.toBeNull();
        expect(isUnavailable(button!)).toBe(true);
        expect(button!.title).toContain("No verified source worktree");
        return button!;
      });

      const integrate = buttonByLabel(mounted.container, "Integrate")!;
      expect(integrate.parentElement?.querySelector(":scope > .factory-delivery-warning")).toBeNull();
      expect(integrate.getAttribute("aria-description")).toContain("No verified source worktree");
      integrate.focus();
      expect(document.activeElement).toBe(integrate);
      const blockedRequests = mounted.requests.length;
      integrate.click();
      await Promise.resolve();
      expect(mounted.requests).toHaveLength(blockedRequests);

      // Recover source has no destination on this board: explained, not fake.
      const recover = buttonByLabel(mounted.container, "Recover source");
      expect(recover).not.toBeNull();
      expect(recover!.textContent?.trim()).toBe("Recover");
      expect(recover!.disabled).toBe(true);
      expect(recover!.title).toContain("source picker");

      const session = buttonByLabel(mounted.container, "Continue in session");
      expect(session).not.toBeNull();
      expect(session!.textContent?.trim()).toBe("Continue");
      expect(session!.disabled).toBe(false);
      expect(mounted.container.querySelector(".factory-delivery-recovery")).not.toBeNull();

      const reads = mounted.statusCalls();
      session!.click();
      await waitForFast(() => {
        expect(
          mounted.requests.some(
            (request) =>
              request.method === "factory.cards.deliveryRecover" &&
              (request.params as { action?: string }).action === "open_session" &&
              (request.params as { blockerCode?: string }).blockerCode === "source_unverified",
          ),
        ).toBe(true);
        expect(mounted.container.textContent).toContain("Request sent to the ticket session");
        // Accepted is not resolved: readiness is read again.
        expect(mounted.statusCalls()).toBeGreaterThan(reads);
      });
    } finally {
      mounted.dispose();
    }
  });

  it("names the move result in the label", async () => {
    const reviewed = mount({ reviewRequired: true });
    try {
      await waitForFast(() => {
        const submit = buttonByLabel(reviewed.container, "Submit for review");
        expect(submit).not.toBeNull();
        expect(submit!.textContent?.trim()).toBe("Submit");
        return submit;
      });
      expect(isUnavailable(buttonByLabel(reviewed.container, "Submit for review")!)).toBe(true);
    } finally {
      reviewed.dispose();
    }
    const direct = mount();
    try {
      await waitForFast(() =>
        expect(buttonByLabel(direct.container, "Integrate")).not.toBeNull());
    } finally {
      direct.dispose();
    }
  });

  it("disables the handoff while readiness is loading", async () => {
    const mounted = mount({ status: new Promise(() => {}) });
    try {
      const handoff = await waitForFast(() => {
        const button = buttonByLabel(mounted.container, "Integrate");
        expect(button).not.toBeNull();
        expect(isUnavailable(button!)).toBe(true);
        return button!;
      });
      expect(handoff.title).toContain("Checking delivery readiness");
    } finally {
      mounted.dispose();
    }
  });

  it("disables an unreadable handoff and retries the read", async () => {
    const mounted = mount({
      status: (call: number) =>
        call === 1 ? new Error("Delivery status is unavailable") : { ...sourceUnverified },
    });
    try {
      const retry = await waitForFast(() => {
        const button = buttonByLabel(mounted.container, "Retry readiness");
        expect(button).not.toBeNull();
        expect(button!.textContent?.trim()).toBe("Retry");
        return button!;
      });
      const handoff = buttonByLabel(mounted.container, "Integrate")!;
      expect(isUnavailable(handoff)).toBe(true);
      expect(handoff.title).toContain("could not be read");
      retry.click();
      await waitForFast(() => expect(mounted.statusCalls()).toBeGreaterThan(1));
    } finally {
      mounted.dispose();
    }
  });

  it("turns a backend refusal after preflight into a visible toast", async () => {
    const mounted = mount({
      status: {
        ...sourceUnverified,
        headSha: HEAD,
        ready: true,
        blocked: false,
        blockers: [],
        blockerDetails: [],
      },
      moveError: new Error("DELIVERY_BLOCKED: source_unverified: no verified worktree"),
    });
    try {
      const handoff = await waitForFast(() => {
        const button = buttonByLabel(mounted.container, "Integrate");
        expect(button).not.toBeNull();
        expect(isUnavailable(button!)).toBe(false);
        return button!;
      });
      const reads = mounted.statusCalls();
      handoff.click();
      await waitForFast(() => {
        expect(mounted.container.textContent).toContain("Handoff was refused");
        expect(mounted.requests.some((request) => request.method === "factory.cards.move")).toBe(true);
        expect(mounted.statusCalls()).toBeGreaterThan(reads);
      });
    } finally {
      mounted.dispose();
    }
  });

  it("completes directly when both requirements are off, without a readiness read", async () => {
    const mounted = mount({
      metadata: {
        tickets: { requireVerification: false, requireIntegration: false },
      },
    });
    try {
      const complete = await waitForFast(() => {
        const button = buttonByLabel(mounted.container, "Complete");
        expect(button).not.toBeNull();
        return button!;
      });
      expect(complete.disabled).toBe(false);
      expect(buttonByLabel(mounted.container, "Integrate")).toBeNull();
      expect(
        mounted.requests.some((request) => request.method === "factory.cards.deliveryStatus"),
      ).toBe(false);
    } finally {
      mounted.dispose();
    }
  });
});
