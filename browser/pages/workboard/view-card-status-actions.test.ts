import { createComponent, render } from "@solidjs/web";
import { describe, expect, it, vi } from "vitest";
import "../../test/dom.setup.ts";
import { createFactoryCard, createFactoryTestClient, createGatewaySession } from "../../lib/workboard/test/index-helpers.ts";
import { createFactoryRenderProps, createFactoryView } from "./view.test-support.ts";
import type { RequirementResolutions } from "../../lib/workboard/delivery-requirements.ts";
import { CardStatusActionBar, cardStatusActions } from "./view-card-actions.tsx";

describe("status-driven card actions", () => {
  const setup = () => {
    const client = createFactoryTestClient({});
    const view = createFactoryView({
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    view.state.mutationReadiness = "ready";
    const props = createFactoryRenderProps(view.host, {
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    return { props, view };
  };

  it.each([
    ["open", "start", ["open-session", "defer", "close"]],
    ["blocked", "resume", ["open-session", "defer", "close"]],
    ["deferred", "resume", ["open-session", "close"]],
    ["closed", "reopen", []],
  ] as const)("plans %s from the current status", (status, primary, secondary) => {
    const { props } = setup();
    const card = createFactoryCard({ status, agentId: "writer" });
    const actions = cardStatusActions(props, card);
    expect(actions[0]?.id).toBe(primary);
    expect(actions.filter((action) => !action.primary).map((action) => action.id)).toEqual(secondary);
  });

  it("offers an enabled Session creation when the ticket has no link", () => {
    const { props } = setup();
    const card = createFactoryCard({ status: "open", agentId: "writer" });
    const session = cardStatusActions(props, card).find((action) => action.id === "open-session");
    // Creation reads "Session" too: only the icon distinguishes it.
    expect(session).toMatchObject({
      labelKey: "factory.openSession",
      disabledReason: null,
      primary: false,
    });
    // A readable, empty listing is a genuinely missing link.
    expect(session?.id).toBe("open-session");
  });

  it("keeps Session available for backend resolution of an unreadable roster row", () => {
    const { props } = setup();
    const card = createFactoryCard({ status: "open", agentId: "writer" });
    // A compact row cannot be classified in the browser. The explicit click
    // reaches the backend, which resolves exact lineage before any mutation.
    const compact = {
      ...createGatewaySession({ key: "agent:writer:compact" }),
      rowMode: "compact",
      label: `${card.id} · ${card.title}`,
      pluginExtensions: undefined,
    } as never;
    const unknown = cardStatusActions({ ...props, sessions: [compact] }, card)
      .find((action) => action.id === "open-session");
    expect(unknown?.labelKey).toBe("factory.openSession");
    expect(unknown?.disabledReason).toBeNull();
  });

  it("uses Open session and Stop for a live run, but Resume for a quiet link", () => {
    const { props } = setup();
    const sessionKey = "agent:writer:linked";
    const card = createFactoryCard({ status: "in_progress", agentId: "writer", sessionKey });
    const liveProps = {
      ...props,
      sessions: [createGatewaySession({ key: sessionKey, hasActiveRun: true, status: "running" })],
    };
    expect(cardStatusActions(liveProps, card).map((action) => action.id)).toEqual([
      "open-session", "stop", "defer", "close",
    ]);
    const quietProps = {
      ...props,
      sessions: [createGatewaySession({ key: sessionKey, hasActiveRun: false, status: "idle" })],
    };
    expect(cardStatusActions(quietProps, card).map((action) => action.id)).toEqual([
      "resume", "open-session", "defer", "close",
    ]);
  });

  it.each([
    ["staged", "handoff", true, true],
    ["inline", "integrate", true, true],
    [null, "open-session", true, true],
    ["staged", "handoff", false, true],
    ["staged", "handoff", false, false],
  ] as const)("renders Session with %s delivery and %s primary (live: %s, linked: %s)", (handoff, primary, live, linked) => {
    const { props, view } = setup();
    if (handoff) {
      view.state.deliveryPolicy = {
        status: "initialized",
        policy: {
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: false, reviewer: "human", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "manual", trigger: "explicit", handoff },
        },
      };
    }
    const sessionKey = "agent:writer:linked";
    const card = createFactoryCard({
      status: "in_progress",
      agentId: "writer",
      sessionKey: linked ? sessionKey : undefined,
    });
    const onOpenSession = vi.fn();
    const factory = {
      ...props,
      onOpenSession,
      sessions: linked ? [createGatewaySession({
        key: sessionKey,
        hasActiveRun: live,
        status: live ? "running" : "idle",
      })] : [],
    };
    const actions = cardStatusActions(factory, card);
    expect(actions.find((action) => action.primary)?.id).toBe(primary);
    expect(actions.some((action) => action.id === "stop")).toBe(live);

    const container = document.createElement("div");
    const dispose = render(
      () => createComponent(CardStatusActionBar, { factory, card }),
      container,
    );
    try {
      // Both link states read "Session"; the icon is the only difference.
      const buttons = container.querySelectorAll<HTMLButtonElement>('button[aria-label="Session"]');
      expect(buttons).toHaveLength(1);
      expect(buttons[0].disabled).toBe(false);
      if (linked) {
        buttons[0].click();
        expect(onOpenSession).toHaveBeenCalledExactlyOnceWith({ sessionKey });
      } else {
        // Creation is covered by the session action suite; this bar must not
        // open a session that has no link.
        expect(onOpenSession).not.toHaveBeenCalled();
      }
    } finally {
      dispose();
    }
  });

  it("keeps archive semantics separate and exposes disabled guarded actions read-only", () => {
    const { props } = setup();
    const archived = createFactoryCard({ status: "closed", agentId: "writer", metadata: { archivedAt: "2026-01-01" } });
    expect(cardStatusActions(props, archived).map((action) => action.id)).toEqual(["restore"]);
    const readOnly = { ...props, canWrite: false };
    for (const action of cardStatusActions(readOnly, createFactoryCard({ status: "open", agentId: "writer" }))) {
      expect(action.disabledReason).toContain("Writes");
    }
  });

  it("uses delivery actions instead of Start in delivery statuses", () => {
    const { props, view } = setup();
    view.state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: true, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
      },
    };
    const inProgress = createFactoryCard({ status: "in_progress", agentId: "writer" });
    expect(cardStatusActions(props, inProgress)[0]).toMatchObject({
      id: "handoff",
      targetStatus: "in_review",
    });
    const inReview = createFactoryCard({ status: "in_review", agentId: "writer" });
    expect(cardStatusActions(props, inReview)[0]?.id).toBe("review");
    expect(cardStatusActions(props, inReview).find((action) => action.id === "close"))
      .toMatchObject({ primary: false, targetStatus: "closed" });
    expect(cardStatusActions(props, inReview).some((action) => action.id === "start")).toBe(false);

    const ready = createFactoryCard({
      status: "ready_to_integrate",
      agentId: "writer",
      metadata: {
        delivery: {
          status: "valid",
          checks: [{ id: "check-1", status: "passed" }],
        },
      },
    });
    const readyActions = cardStatusActions({ ...props, deliveryCapabilities: {
      requestReview: true,
      reviewDecision: true,
      reviewAgent: false,
      integration: true,
      evidence: true,
    } }, ready);
    expect(readyActions[0]?.id).toBe("integrate");
    expect(readyActions.find((action) => action.id === "close"))
      .toMatchObject({ primary: false, targetStatus: "closed" });
  });

  it("writes Defer with the status the bar observed", async () => {
    const { waitForFast } = await import("../../test/wait-for.ts");
    const card = createFactoryCard({ status: "open", agentId: "writer" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.children") return { children: [] };
      if (method === "factory.cards.move") return { card: { ...card, status: "deferred" } };
      return undefined;
    });
    const view = createFactoryView({
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    Object.assign(view.state, {
      cards: [card],
      detailCardId: card.id,
      mutationReadiness: "ready",
    });
    view.renderView();
    view.container.querySelector<HTMLButtonElement>(
      '.factory-detail__actions [aria-label="Defer"]',
    )!.click();
    await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.move", {
      id: card.id,
      status: "deferred",
      position: 1000,
      expectedStatus: "open",
    }));
  });

  it("closes from review without requiring delivery readiness", async () => {
    const { waitForFast } = await import("../../test/wait-for.ts");
    const card = createFactoryCard({ status: "in_review", agentId: "writer" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.children") return { children: [] };
      if (method === "factory.cards.move") return { card: { ...card, status: "closed" } };
      return undefined;
    });
    const view = createFactoryView({
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    view.state.mutationReadiness = "ready";
    view.state.deliveryPolicy = { status: "uninitialized" };
    const props = createFactoryRenderProps(view.host, {
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    const container = document.createElement("div");
    const dispose = render(
      () => createComponent(CardStatusActionBar, { factory: props, card }),
      container,
    );
    try {
      const close = [...container.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent?.trim() === "Close")!;
      expect(close.disabled).toBe(false);
      close.click();
      await waitForFast(() => expect(client.request).toHaveBeenCalledWith("factory.cards.move", {
        id: card.id,
        status: "closed",
        position: 1000,
        expectedStatus: "in_review",
      }));
    } finally {
      dispose();
    }
  });

  it("offers one staged integration action regardless of the session link", () => {
    const { props, view } = setup();
    view.state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
      },
    };
    const blockedCapabilities = {
      requestReview: true,
      reviewDecision: true,
      reviewAgent: false,
      integration: false,
      evidence: true,
    };
    const unlinked = createFactoryCard({
      status: "ready_to_integrate",
      agentId: "writer",
      metadata: { delivery: { status: "valid", checks: [{ name: "test", status: "passed" }] } },
    });
    const blocked = { ...props, deliveryCapabilities: blockedCapabilities };
    expect(cardStatusActions(blocked, unlinked).map((action) => action.id)).toEqual([
      "integrate", "close",
    ]);
    const linked = createFactoryCard({
      status: "ready_to_integrate",
      agentId: "writer",
      sessionKey: "agent:writer:linked",
      metadata: { delivery: { status: "valid", checks: [{ name: "test", status: "passed" }] } },
    });
    expect(cardStatusActions(blocked, linked).map((action) => action.id)).toEqual([
      "integrate", "close",
    ]);
    // An integrable card keeps the single primary action.
    const integrable = {
      ...props,
      deliveryCapabilities: {
        ...blockedCapabilities,
        integration: true,
      },
    };
    expect(cardStatusActions(integrable, linked).map((action) => action.id)).toEqual(["integrate", "close"]);
    // Read-only boards keep Integrate visible but disabled.
    const readOnly = cardStatusActions({ ...blocked, canWrite: false }, unlinked);
    expect(readOnly.find((action) => action.id === "integrate")?.disabledReason)
      .toMatch(/writes/i);
  });

  it("keeps the stale reason on the enabled Integrate tooltip", async () => {
    const { waitForFast } = await import("../../test/wait-for.ts");
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") {
        return {
          headSha: "a".repeat(40),
          targetSha: "c".repeat(40),
          staleCheck: {
            sha: "b".repeat(40),
            result: "OK",
            text: "Passed",
            commentId: "check:1",
            createdAt: "2026-11-25",
          },
          blockers: ["check_stale"],
          diagnostics: [],
          legacy: false,
        };
      }
      return undefined;
    });
    const view = createFactoryView({
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    view.state.mutationReadiness = "ready";
    view.state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
      },
    };
    const props = createFactoryRenderProps(view.host, {
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
      deliveryCapabilities: {
        requestReview: true,
        reviewDecision: true,
        reviewAgent: false,
        integration: true,
        evidence: true,
      },
    });
    const card = createFactoryCard({
      status: "ready_to_integrate",
      agentId: "writer",
      metadata: { delivery: { status: "valid", checks: [{ name: "test", status: "passed" }] } },
    });
    const container = document.createElement("div");
    document.body.append(container);
    const dispose = render(
      () => createComponent(CardStatusActionBar, { factory: props, card }),
      container,
    );
    try {
      const button = container.querySelector<HTMLButtonElement>(
        ".factory-delivery-evidence__action > button",
      )!;
      await waitForFast(() =>
        expect(button.title).toContain("CHECK bbbbbbb does not match source aaaaaaa (stale)"));
      // Staged integration hands the stale CHECK to the agent; it does not
      // preflight the dispatch.
      expect(button.disabled).toBe(false);
      // The reason stays on the tooltip instead of becoming visible action text.
      expect(button.textContent).not.toContain("CHECK");
      expect(container.querySelector(".factory-delivery-inline-reason")).toBeNull();
      expect(container.textContent).not.toContain("Check");
    } finally {
      dispose();
      container.remove();
    }
  });

  it("labels closure as Complete when the effective lifecycle needs no integration", () => {
    const { props, view } = setup();
    view.state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
      },
    };
    const card = createFactoryCard({ status: "in_progress", agentId: "writer" });
    const direct: RequirementResolutions = {
      verification: { key: "requireVerification", value: false, origin: "ticket" },
      integration: { key: "requireIntegration", value: false, origin: "ticket" },
    };
    const actions = cardStatusActions(props, card, undefined, direct);
    // No artificial delivery stage...
    expect(actions.some((action) => action.id === "handoff")).toBe(false);
    // ...and the completion action says what it does.
    const complete = actions.find((action) => action.id === "close");
    expect(complete?.labelKey).toBe("factory.completeCard");
    expect(complete?.targetStatus).toBe("closed");

    const delivered = cardStatusActions(props, card, undefined, {
      ...direct,
      integration: { key: "requireIntegration", value: true, origin: "board" },
    });
    expect(delivered.some((action) => action.id === "handoff")).toBe(true);
    expect(delivered.find((action) => action.id === "close")?.labelKey).toBe("factory.closeCard");
  });

  it("falls back to Close until the effective requirements are known", () => {
    const { props, view } = setup();
    view.state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
      },
    };
    const card = createFactoryCard({ status: "open", agentId: "writer" });
    const actions = cardStatusActions(props, card);
    expect(actions.find((action) => action.id === "close")?.labelKey).toBe("factory.closeCard");
  });
});


describe("already-landed delivery actions", () => {
  const head = "a".repeat(40);
  const target = "b".repeat(40);
  const setup = (options: { recorded?: boolean } = {}) => {
    const client = createFactoryTestClient({});
    const view = createFactoryView({
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    view.state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: false, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit", handoff: "staged" },
      },
    };
    const props = createFactoryRenderProps(view.host, {
      canWrite: true,
      client,
      agentsList: { defaultId: "writer", agents: [{ id: "writer" }] },
    });
    const card = createFactoryCard({
      status: "ready_to_integrate",
      agentId: "writer",
      metadata: {
        delivery: {
          status: "valid",
          targetBranch: "main",
          implementationSha: head,
          ...(options.recorded === false
            ? {}
            : {
                integration: {
                  mode: "direct_merge" as const,
                  state: "integrated" as const,
                  targetBranch: "main",
                  sourceSha: head,
                  resultingSha: target,
                },
              }),
        },
      },
    });
    return { props, card };
  };

  it("offers the guarded close instead of Integrate when the source is already in the target", () => {
    const { props, card } = setup();
    const read = {
      headSha: head,
      targetSha: target,
      check: { sha: head, result: "OK" as const },
      blockers: ["nothing_to_integrate"],
      requirements: { integration: true, verification: true, review: false },
      integration: {
        mode: "direct_merge" as const,
        state: "integrated" as const,
        targetBranch: "main",
        sourceSha: head,
      },
    };
    const actions = cardStatusActions(props, card, read, undefined, { status: "ready", read });
    expect(actions[0]).toMatchObject({
      id: "close",
      primary: true,
      targetStatus: "closed",
      disabledReason: null,
    });
    expect(actions.some((action) => action.id === "integrate")).toBe(false);
  });

  it("keeps explicit Close enabled when an already-landed ticket has no CHECK", () => {
    const { props, card } = setup();
    const read = {
      headSha: head,
      targetSha: target,
      blockers: ["nothing_to_integrate"],
      requirements: { integration: true, verification: true, review: false },
      integration: {
        mode: "direct_merge" as const,
        state: "integrated" as const,
        targetBranch: "main",
        sourceSha: head,
      },
    };
    const actions = cardStatusActions(props, card, read, undefined, { status: "ready", read });
    expect(actions[0]?.id).toBe("close");
    expect(actions[0]?.disabledReason).toBeNull();
  });

  it("keeps explicit Close enabled when landed readiness is unreadable", () => {
    const { props, card } = setup();
    const read = {
      headSha: head,
      targetSha: target,
      blockers: ["delivery_unreadable"],
      requirements: { integration: true, verification: true, review: false },
    };
    const actions = cardStatusActions(props, card, read, undefined, {
      status: "error",
      detail: "primary worktree unavailable",
    });
    expect(actions[0]).toMatchObject({
      id: "close",
      targetStatus: "closed",
      disabledReason: null,
    });
  });

  it("keeps Integrate while the source still has work to land", () => {
    const { props, card } = setup({ recorded: false });
    const read = {
      headSha: head,
      targetSha: target,
      check: { sha: head, result: "OK" as const },
      blockers: [],
      requirements: { integration: true, verification: true, review: false },
    };
    const actions = cardStatusActions(props, card, read, undefined, { status: "ready", read });
    expect(actions[0]?.id).toBe("integrate");
  });
});
