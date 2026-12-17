import "../../test/dom.setup.ts";
import { createComponent, render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { SchedulerControl } from "./view-scheduler.tsx";
import { createSchedulerNotificationFeed } from "./scheduler-notification-feed.ts";
import { createLoadedFactoryState, createFactoryRenderProps } from "./view.test-support.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { loadMessages } from "../../i18n/locales.ts";

beforeEach(() => sessionStorage.clear());

const status = (overrides: Record<string, unknown> = {}) => ({
  state: "idle",
  capacity: 2,
  tracked: 0,
  pending: 0,
  availableSlots: 2,
  heldByOtherInstances: 0,
  reservations: 0,
  launches: 0,
  failures: 0,
  ...overrides,
});

function forControlUiThemes(assertion: () => void) {
  const original = document.documentElement.getAttribute("data-theme");
  try {
    for (const theme of ["tide-light", "tide-dark"]) {
      document.documentElement.setAttribute("data-theme", theme);
      flush();
      assertion();
    }
  } finally {
    if (original === null) document.documentElement.removeAttribute("data-theme");
    else document.documentElement.setAttribute("data-theme", original);
  }
}

function mount(options: {
  workspaceId?: string;
  scheduler?: {
    enabled: boolean;
    capacity: number;
    pollIntervalMs: number;
    noCheckout?: { maxConcurrent: number };
  };
  cards?: Parameters<typeof createFactoryCard>[0][];
  initialStatus?: Record<string, unknown>;
  failStatus?: string | (() => string | null);
  automation?: "installed" | "missing" | "error" | (() => unknown);
  startGate?: Promise<void>;
  startResponse?: Record<string, unknown>;
  phaseDispatchFailure?: string;
  pauseGate?: Promise<void>;
  presented?: boolean;
  canWrite?: boolean;
  /** Answer of the fresh focus check; absent answers with no automation. */
  freshAutomation?: unknown | (() => unknown);
  /** Make the fresh focus check fail with this message. */
  freshFailure?: string;
  /** Per status call: override the automation projection, fail, or gate the answer. */
  statusPlan?: Array<{
    automation?: unknown;
    failure?: string;
    gate?: Promise<void>;
  } | null>;
}) {
  const { host, state } = createLoadedFactoryState();
  state.workspaceId = options.workspaceId ?? "workspace";
  state.boardFilter = "__all__";
  state.cards = (options.cards ?? [
    { id: "fixture", title: "Fixture work", status: "open", agentId: "writer" },
  ]).map((card) => createFactoryCard(card));
  state.readyIds = state.cards.filter((card) => card.status === "open").map((card) => card.id);
  const notifications = createSchedulerNotificationFeed(undefined, false);
  const [presented, setPresentedSignal] = createSignal(options.presented ?? true);
  let statusCallCount = 0;
  let freshCallCount = 0;
  let service: Record<string, unknown> = status(options.initialStatus);
  const automationStatus = (): Record<string, unknown> | undefined => {
    if (options.automation === "missing") return undefined;
    if (options.automation === "error") {
      return { state: "error", id: "sched", enabled: true, reason: "automation status failed" };
    }
    const payload = typeof options.automation === "function" ? options.automation() : undefined;
    if (payload instanceof Error) throw payload;
    if (payload && typeof payload === "object" && "automation" in payload) {
      const projected = (payload as { automation: Record<string, unknown> }).automation;
      return projected;
    }
    const jobs = payload && typeof payload === "object" && "jobs" in payload
      ? (payload as { jobs: Array<Record<string, unknown>> }).jobs
      : [{ id: "sched", declarationKey: "factory:scheduler", enabled: true }];
    const job = jobs[0];
    if (!job) return undefined;
    if (job.enabled === false) {
      return { state: "paused-by-operator", id: job.id, enabled: false };
    }
    if (job.lastRunStatus === "error") {
      return {
        state: "error",
        id: job.id,
        enabled: true,
        reason: "the latest scheduler automation run failed",
      };
    }
    return { state: "declared", id: job.id, enabled: true };
  };
  const requestGateway = vi.fn(async (method: string, params?: unknown) => {
    const fields = (params ?? {}) as Record<string, unknown>;
    if (method === "factory.scheduler.status") {
      const callIndex = statusCallCount++;
      const planned = options.statusPlan?.[callIndex];
      await planned?.gate;
      if (planned?.failure) throw new Error(planned.failure);
      const failure =
        typeof options.failStatus === "function" ? options.failStatus() : options.failStatus;
      if (!planned && failure) throw new Error(failure);
      const automation = planned ? planned.automation : automationStatus();
      return {
        schemaVersion: 1,
        workspaceId: "workspace",
        scheduler: { ...service, ...(automation ? { automation } : {}) },
      };
    }
    if (method === "factory.scheduler.automation.check") {
      freshCallCount += 1;
      if (options.freshFailure) throw new Error(options.freshFailure);
      return {
        schemaVersion: 1,
        workspaceId: "workspace",
        automation: typeof options.freshAutomation === "function"
          ? options.freshAutomation()
          : options.freshAutomation,
      };
    }
    if (method === "cron.list") {
      if (typeof options.automation === "function") {
        const result = options.automation();
        if (result instanceof Error) throw result;
        return result;
      }
      if (options.automation === "error") throw new Error("cron.list unavailable");
      if (options.automation === "missing") return { jobs: [] };
      return { jobs: [{ id: "sched", declarationKey: "factory:scheduler", enabled: true }] };
    }
    if (method === "factory.scheduler.start") {
      await options.startGate;
      service = status({
        state: "blocked",
        reason: "backend launch is refused",
        workspaceId: fields.workspaceId,
        boardFilter: fields.boardFilter,
        ...options.startResponse,
      });
      return { schemaVersion: 1, workspaceId: "workspace", scheduler: service };
    }
    if (method === "factory.scheduler.pause") {
      await options.pauseGate;
      service = status({ state: "paused", reason: "paused", workspaceId: fields.workspaceId });
      return { schemaVersion: 1, workspaceId: "workspace", scheduler: service };
    }
    if (method === "sessions.list") return { sessions: [] };
    if (method === "sessions.create") return { sessionKey: "agent:writer:fixture" };
    if (method === "factory.write.ticket.phaseDispatch") {
      if (options.phaseDispatchFailure) throw new Error(options.phaseDispatchFailure);
      return {
        state: "accepted", sessionKey: "agent:writer:fixture", resolution: "created",
      };
    }
    if (method === "factory.viewer.worktrees.source") return { cwd: "/srv/project" };
    if (method === "factory.viewer.worktrees.inspect") return { ok: true };
    return { ok: true };
  });
  const container = document.createElement("div");
  document.body.append(container);
  const factoryProps = createFactoryRenderProps(host, {
    requestGateway,
    canWrite: options.canWrite,
  });
  // A presentation edge is reactive in the page; reproduce it without a render pass.
  Object.defineProperty(factoryProps, "presented", {
    configurable: true,
    enumerable: true,
    get: () => presented(),
  });
  const disposeRender = render(
    () =>
      createComponent(SchedulerControl, {
        factory: factoryProps,
        ...(options.scheduler ? { scheduler: options.scheduler } : {}),
        notifications,
      }),
    container,
  );
  let disposed = false;
  const unmount = () => {
    if (disposed) return;
    disposed = true;
    disposeRender();
    container.remove();
  };
  onTestFinished(unmount);
  const trigger = () => container.querySelector<HTMLButtonElement>(".factory-scheduler > button")!;
  const tooltip = () => container.querySelector<HTMLElement>('.factory-scheduler > [role="tooltip"]')!;
  const menu = () => container.querySelector<HTMLElement>('#factory-run-menu[role="menu"]')!;
  const items = () => [...menu().querySelectorAll<HTMLElement>('[role^="menuitem"]')];
  const next = () => menu().querySelector<HTMLButtonElement>('[role="menuitem"]')!;
  const automatic = () =>
    menu().querySelector<HTMLButtonElement>('[role="menuitemcheckbox"]')!;
  const stateNow = () => container.querySelector(".factory-scheduler")?.getAttribute("data-state");
  return {
    container,
    state,
    notifications,
    requestGateway,
    trigger,
    tooltip,
    menu,
    items,
    next,
    automatic,
    stateNow,
    freshCalls: () => freshCallCount,
    unmount,
    setPresented(value: boolean) {
      setPresentedSignal(value);
    },
    setService(next: Record<string, unknown>) {
      service = status(next);
    },
  };
}

it("disables Run for all stores", async () => {
  const page = mount({
    workspaceId: "__all_stores__",
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 5_000 },
  });
  expect(page.trigger().disabled).toBe(true);
  await Promise.resolve();
  expect(page.requestGateway).not.toHaveBeenCalledWith(
    "factory.scheduler.status",
    expect.anything(),
  );
});

it("shows a readable scope, never the all-boards sentinel, in the trigger tooltip", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", boardFilter: "__all__", reason: "launch requested" },
  });
  await waitForFast(() => expect(ui.tooltip().textContent).toContain("Pause scheduling · All boards"));
  expect(ui.tooltip().textContent).not.toContain("__all__");
  expect(ui.trigger().hasAttribute("title")).toBe(false);
});

it("shows skipped reasons and the configured no-checkout cap", async () => {
  const ui = mount({
    scheduler: {
      enabled: true,
      capacity: 2,
      pollIntervalMs: 60_000,
      noCheckout: { maxConcurrent: 1 },
    },
    initialStatus: {
      state: "playing",
      boardFilter: "__all__",
      skipped: [{ id: "fixture", reason: "no-checkout capacity reached" }],
    },
  });
  await waitForFast(() => expect(ui.tooltip().textContent).toContain("No-checkout capacity: 1"));
  expect(ui.tooltip().textContent).toContain(
    "Skipped Fixture work: no-checkout capacity reached",
  );
});

it("opens a menu with Next then Automatic without dispatching", async () => {
  const ui = mount({ scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 } });
  expect(ui.trigger().getAttribute("aria-haspopup")).toBe("menu");
  expect(ui.trigger().getAttribute("aria-expanded")).toBe("false");
  expect(ui.trigger().getAttribute("aria-describedby")).toBe(ui.tooltip().id);
  expect(ui.trigger().textContent).toContain("Scheduler");
  expect(ui.trigger().querySelector(".factory-scheduler-projection")).toBeNull();
  expect(ui.tooltip().getAttribute("role")).toBe("tooltip");
  expect(ui.tooltip().getAttribute("popover")).toBe("manual");
  const showTooltip = vi.spyOn(ui.tooltip(), "showPopover").mockImplementation(() => {});
  ui.trigger().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(showTooltip).toHaveBeenCalledOnce();
  expect(ui.trigger().getAttribute("aria-expanded")).toBe("false");
  ui.trigger().click();
  flush();
  expect(ui.items().map((item) => item.textContent)).toEqual(["Next", "Automatic"]);
  expect(ui.menu().querySelector(".factory-scheduler-projection")).toBeNull();
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  expect(ui.next().hasAttribute("disabled")).toBe(false);
  expect(ui.automatic().querySelector("rect")).toBeNull();
  expect(ui.automatic().querySelector('path[fill="currentColor"]')).not.toBeNull();
  expect(ui.requestGateway.mock.calls.some(([method]) => method === "factory.write.ticket.phaseDispatch")).toBe(false);
  expect(ui.notifications.items()).toEqual([]);
});

it("hides the scheduler tooltip while the menu is open", () => {
  const ui = mount({ scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 } });
  const showTooltip = vi.spyOn(ui.tooltip(), "showPopover");
  const hideTooltip = vi.spyOn(ui.tooltip(), "hidePopover");
  let popoverOpen = false;
  vi.spyOn(ui.menu(), "matches").mockImplementation(
    (selector) => selector === ":popover-open" && popoverOpen,
  );

  ui.trigger().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(showTooltip).toHaveBeenCalledOnce();

  ui.trigger().click();
  expect(hideTooltip).toHaveBeenCalled();
  popoverOpen = true;
  ui.menu().dispatchEvent(Object.assign(new Event("toggle"), { newState: "open" }));
  expect(ui.trigger().getAttribute("aria-expanded")).toBe("true");

  showTooltip.mockClear();
  ui.trigger().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(showTooltip).not.toHaveBeenCalled();

  popoverOpen = false;
  ui.menu().dispatchEvent(Object.assign(new Event("toggle"), { newState: "closed" }));
  expect(ui.trigger().getAttribute("aria-expanded")).toBe("false");
  ui.trigger().dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  ui.trigger().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  expect(showTooltip).toHaveBeenCalledOnce();
});

it("hides reconciler diagnostics when no decisions need attention", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    initialStatus: {
      reconciler: { mode: "off", maxTransitionsPerPass: 3, applied: 0 },
      delivery: { plans: [], dispatches: 0, reconcilerPlans: [] },
    },
  });
  await waitForFast(() => expect(ui.menu().querySelector('[role="menuitem"]')).not.toBeNull());
  expect(ui.menu().querySelector('[aria-label="Delivery reconciler"]')).toBeNull();
  expect(ui.menu().textContent).not.toContain("Reconciler:");
  expect(ui.menu().textContent).not.toContain("No current review decisions.");
  expect(ui.items().map((item) => item.textContent)).toEqual(["Next", "Automatic"]);
});

it("shows source decisions and bulk-confirms only pre-activation approvals", async () => {
  const ui = mount({
    canWrite: true,
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    cards: [{ id: "ob-1", title: "Operator decision", status: "in_review", agentId: "writer" }],
    initialStatus: {
      reconciler: { mode: "apply", maxTransitionsPerPass: 3, applied: 1 },
      delivery: {
        plans: [], dispatches: 0,
        reconcilerPlans: [{
          ticketId: "ob-1", episode: "episode:1", action: "wait",
          decision: {
            action: "wait",
            code: "approval_pending_confirmation",
            reason: "the accepted human_override approval predates reconciler activation and has not been confirmed",
            effectiveReview: {
              result: "OK", source: "human_override",
              review: { sha: "a".repeat(40), commentId: "human:ok" },
            },
          },
        }, {
          ticketId: "ob-2", episode: "episode:2", action: "wait",
          decision: {
            action: "wait", code: "review_human_pending",
            reason: "agent approved the current SHA; waiting for the configured human review",
          },
        }],
      },
    },
  });
  await waitForFast(() => expect(ui.menu().textContent).toContain("Reconciler: apply"));
  expect(ui.menu().textContent).toContain("1 applied · cap 3");
  expect(ui.menu().textContent).toContain("OK · human override");
  expect(ui.menu().textContent).toContain("Human pending");
  const confirm = [...ui.menu().querySelectorAll<HTMLButtonElement>("button")]
    .find((button) => button.textContent?.includes("Confirm 1 pending approval"))!;
  confirm.click();
  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.write.delivery.reconciler.confirm",
    { workspaceId: "workspace", entries: [{
      issueId: "ob-1", commentId: "human:ok", sha: "a".repeat(40),
    }] },
  ));
});

it("baselines historical receipts then presents each new automatic launch once", async () => {
  const historical = {
    id: "workspace:old:agent:writer:old",
    sequence: 3,
    workspaceId: "workspace",
    ticketId: "old",
    title: "Old work",
    reason: "P1; leaf at depth 1",
    sessionKey: "agent:writer:old",
    schedulerToken: "automation:factory:scheduler",
    acceptedAt: new Date().toISOString(),
  };
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { launchReceiptCursor: 3, launchReceipts: [historical] },
  });
  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.scheduler.status", { workspaceId: "workspace" },
  ));
  flush();
  expect(ui.notifications.items()).toEqual([]);

  ui.setService({
    launchReceiptCursor: 4,
    launchReceipts: [historical, {
      ...historical,
      id: "workspace:auto:agent:writer:new",
      sequence: 4,
      ticketId: "auto",
      title: "Automatic work",
      sessionKey: "agent:writer:new",
    }],
  });
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(ui.notifications.items()).toEqual([{
    id: "auto",
    key: "workspace:auto:agent:writer:new",
    title: "Automatic work",
    reason: "P1; leaf at depth 1",
    sessionKey: "agent:writer:new",
    eventAt: Date.parse(historical.acceptedAt),
    retention: "ephemeral",
  }]));

  // A stale status cannot regress the cursor or replay the same launch.
  ui.setService({ launchReceiptCursor: 3, launchReceipts: [historical] });
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(ui.requestGateway.mock.calls.filter(([method]) =>
    method === "factory.scheduler.status").length).toBeGreaterThan(2));
  expect(ui.notifications.items()).toHaveLength(1);
});

it("starts and pauses Automatic through the Gateway-owned service", async () => {
  const ui = mount({ scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 } });
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  expect(ui.next().hasAttribute("disabled")).toBe(false);

  ui.automatic().click();
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.start", {
    workspaceId: "workspace",
    boardFilter: "__all__",
  });
  expect(ui.stateNow()).toBe("playing");
  expect(ui.next().hasAttribute("disabled")).toBe(true);
  forControlUiThemes(() => {
    expect(ui.automatic().textContent).toBe("Stop");
    expect(ui.automatic().querySelector("rect")).not.toBeNull();
    expect(ui.automatic().querySelector('path[fill="currentColor"]')).toBeNull();
  });
  // The service reports blocked (the host refuses backend launches): the reason
  // stays visible instead of the control claiming work was started.
  await waitForFast(() =>
    expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toContain(
      "Reconciling scheduler state",
    ),
  );

  ui.automatic().click();
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("false"));
  expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.pause", {
    workspaceId: "workspace",
  });
  expect(ui.next().hasAttribute("disabled")).toBe(false);
  forControlUiThemes(() => {
    expect(ui.automatic().textContent).toBe("Automatic");
    expect(ui.automatic().querySelector("rect")).toBeNull();
    expect(ui.automatic().querySelector('path[fill="currentColor"]')).not.toBeNull();
  });

  ui.automatic().click();
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  expect(ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.start")).toHaveLength(2);
});

it("keeps the displayed control state stable while scheduler updates are pending", async () => {
  let finishStart = () => {};
  let finishPause = () => {};
  const startGate = new Promise<void>((resolve) => {
    finishStart = resolve;
  });
  const pauseGate = new Promise<void>((resolve) => {
    finishPause = resolve;
  });
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    startGate,
    pauseGate,
  });
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));

  ui.automatic().click();
  flush();
  expect(ui.automatic().hasAttribute("disabled")).toBe(true);
  expect(ui.automatic().textContent).toBe("Automatic");
  expect(ui.automatic().querySelector("rect")).toBeNull();
  finishStart();
  await waitForFast(() => expect(ui.automatic().textContent).toBe("Stop"));
  expect(ui.next().hasAttribute("disabled")).toBe(true);
  expect(ui.automatic().querySelector("rect")).not.toBeNull();

  ui.automatic().click();
  flush();
  expect(ui.automatic().hasAttribute("disabled")).toBe(true);
  expect(ui.automatic().textContent).toBe("Stop");
  expect(ui.automatic().querySelector("rect")).not.toBeNull();
  finishPause();
  await waitForFast(() => expect(ui.automatic().textContent).toBe("Automatic"));
  expect(ui.next().hasAttribute("disabled")).toBe(false);
  expect(ui.automatic().querySelector("rect")).toBeNull();
});

it("reads the authoritative state on mount, including another tab's play", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", boardFilter: "other", reason: "launch requested" },
  });
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  expect(ui.stateNow()).toBe("playing");
  expect(ui.next().hasAttribute("disabled")).toBe(true);
  expect(ui.automatic().textContent).toBe("Stop");
  expect(ui.automatic().querySelector("rect")).not.toBeNull();
  expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.status", {
    workspaceId: "workspace",
  });
});

it.each(["no-ready", "all-blocked"])(
  "shows the same red stop icon in the toolbar and menu after %s",
  async (event) => {
    const ui = mount({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
      initialStatus: {
        state: "playing",
        startedAt: "2026-12-01T09:59:00.000Z",
        lastScan: {
          at: "2026-12-01T10:00:00.000Z",
          source: "service",
          started: 0,
          integrating: 0,
          failed: 0,
          pending: 0,
          event,
        },
      },
    });
    await waitForFast(() =>
      expect(ui.trigger().classList.contains("factory-scheduler__stop--no-work")).toBe(true),
    );
    forControlUiThemes(() => {
      expect(ui.trigger().querySelector("rect")).not.toBeNull();
      expect(ui.automatic().classList.contains("factory-scheduler__stop--no-work")).toBe(true);
      expect(ui.automatic().querySelector("rect")).not.toBeNull();
    });
    expect(ui.trigger().getAttribute("aria-label")).toBe("Pause scheduling");
    expect(ui.tooltip().textContent).toContain(event === "no-ready" ? "No tickets ready" : "All candidates blocked");
    expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toContain(
      event === "no-ready" ? "No tickets ready" : "All candidates blocked",
    );
    expect(ui.automatic().getAttribute("title")).toContain("Pause scheduling");

    ui.automatic().click();
    await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("false"));
    expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.pause", {
      workspaceId: "workspace",
    });
    expect(ui.trigger().classList.contains("factory-scheduler__stop--no-work")).toBe(false);
  },
);

it.each([
  ["stale scans", { startedAt: "2026-12-01T10:01:00.000Z", event: "no-ready" }],
  ["full slots", { startedAt: "2026-12-01T09:59:00.000Z", event: "no-slots" }],
  ["scan errors", { startedAt: "2026-12-01T09:59:00.000Z", event: "error" }],
  ["missing events", { startedAt: "2026-12-01T09:59:00.000Z", event: undefined }],
  ["pending work", { startedAt: "2026-12-01T09:59:00.000Z", event: "no-ready", pending: 1 }],
] as const)("keeps a normal stop icon for %s", async (_label, scenario) => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: {
      state: "playing",
      startedAt: scenario.startedAt,
      pending: "pending" in scenario ? scenario.pending : 0,
      lastScan: {
        at: "2026-12-01T10:00:00.000Z",
        source: "service",
        started: 0,
        integrating: 0,
        failed: 0,
        pending: 0,
        ...(scenario.event ? { event: scenario.event } : {}),
      },
    },
  });
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  expect(ui.trigger().classList.contains("factory-scheduler__stop--no-work")).toBe(false);
  expect(ui.automatic().classList.contains("factory-scheduler__stop--no-work")).toBe(false);
});

it("polls automation health on the existing five-second visible-tab interval", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({ scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 } });
  await vi.advanceTimersByTimeAsync(0);
  const statusCalls = () =>
    ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.status").length;
  expect(statusCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(statusCalls()).toBe(2);
  expect(ui.container.querySelectorAll(".factory-run")).toHaveLength(1);
});

it("checks automation health when the page becomes focused and debounces repeated wake events", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({ scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 } });
  await vi.advanceTimersByTimeAsync(0);
  const statusCalls = () =>
    ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.status").length;
  expect(statusCalls()).toBe(1);

  document.dispatchEvent(new Event("visibilitychange"));
  window.dispatchEvent(new Event("online"));
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(99);
  expect(statusCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(statusCalls()).toBe(2);
});

it("does not read while the board is not presented, then reads once on return", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    presented: false,
    freshAutomation: { state: "declared", id: "sched", enabled: true, health: "healthy" },
  });
  await vi.advanceTimersByTimeAsync(0);
  const statusCalls = () =>
    ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.status").length;
  expect(statusCalls()).toBe(0);

  // Neither the interval nor a window focus reads a board the host is not showing.
  await vi.advanceTimersByTimeAsync(5_000);
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  expect(statusCalls()).toBe(0);

  ui.setPresented(true);
  flush();
  await vi.advanceTimersByTimeAsync(99);
  expect(statusCalls()).toBe(0);
  await vi.advanceTimersByTimeAsync(1);
  expect(statusCalls()).toBe(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.freshCalls()).toBe(1);
});

it("checks fresh automation health on open and focus while keeping the interval cached", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    freshAutomation: { state: "declared", id: "sched", enabled: true, health: "healthy" },
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  // Opening the dashboard is a health boundary.
  expect(ui.freshCalls()).toBe(1);

  // The five-second interval keeps using the cached projection.
  await vi.advanceTimersByTimeAsync(5_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.freshCalls()).toBe(1);

  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.freshCalls()).toBe(2);
});

it("publishes the fresh open result over a stale healthy projection", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: {
      automation: { state: "declared", id: "sched", enabled: true, health: "healthy" },
    },
    freshAutomation: {
      state: "error",
      id: "sched",
      enabled: true,
      health: "unhealthy",
      healthReason: "stalled",
      reason: "the scheduler automation trigger has stalled",
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.freshCalls()).toBe(1);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();

  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.freshCalls()).toBe(2);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();
  expect(ui.trigger().disabled).toBe(false);
});

it("keeps a last-known healthy automation through a transient unreadable poll", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    statusPlan: [
      { automation: { state: "declared", id: "sched", enabled: true, health: "healthy" } },
      {
        automation: {
          state: "error",
          id: "sched",
          enabled: true,
          health: "unknown",
          healthReason: "unreadable",
          reason: "the automation timing state was not readable",
        },
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).toBeNull();

  await vi.advanceTimersByTimeAsync(5_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).toBeNull();
  expect(ui.tooltip().textContent).not.toContain("could not be read");
});

it("surfaces an unreadable automation after the transient grace period", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const unreadable = {
    state: "error",
    id: "sched",
    enabled: true,
    health: "unknown",
    healthReason: "unreadable",
    reason: "the automation timing state was not readable",
  };
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    statusPlan: [
      { automation: { state: "declared", id: "sched", enabled: true, health: "healthy" } },
      { automation: unreadable },
      { automation: unreadable },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);

  await vi.advanceTimersByTimeAsync(5_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).toBeNull();

  await vi.advanceTimersByTimeAsync(5_000);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();
});

it("keeps the last known warning when the fresh check fails", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    automation: () => ({
      automation: {
        state: "error",
        id: "sched",
        enabled: true,
        health: "unhealthy",
        healthReason: "run-failed",
        reason: "the latest scheduler automation run failed",
      },
    }),
    freshFailure: "automation check unavailable",
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();

  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.freshCalls()).toBe(2);
  // A failed fresh read is not evidence of recovery.
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();
});

it("offers one accessible start prompt when persisted play has a stopped dispatcher", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", intent: "playing" },
    freshAutomation: {
      state: "error",
      id: "sched",
      enabled: true,
      health: "unhealthy",
      healthReason: "stalled",
      reason: "the scheduler automation trigger has stalled",
    },
  });

  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  const dialog = document.querySelector<HTMLElement>("[data-test-dialog]")!;
  expect(dialog.getAttribute("aria-label")).toBe("The scheduler is stopped. Do you want to start it?");
  expect(dialog.textContent).toContain("Automatic scheduling was enabled");
  expect([...dialog.querySelectorAll("button:not(.factory-modal__close)")]
    .map((button) => button.textContent?.trim()))
    .toEqual(["Cancel", "Start scheduler"]);

  window.dispatchEvent(new Event("focus"));
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(document.querySelectorAll("[data-test-dialog]")).toHaveLength(1));
  expect(ui.requestGateway).not.toHaveBeenCalledWith("factory.scheduler.start", expect.anything());
});

it("does not prompt for an intentionally idle or paused scheduler", async () => {
  const idle = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "idle", intent: null },
    freshAutomation: { state: "missing" },
  });
  await waitForFast(() => expect(idle.freshCalls()).toBe(1));
  expect(document.querySelector("[data-test-dialog]")).toBeNull();

  idle.setService({ state: "paused", intent: "paused" });
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(idle.freshCalls()).toBeGreaterThan(1));
  expect(document.querySelector("[data-test-dialog]")).toBeNull();
});

it.each(["en", "es"])(
  "does not offer Start for a non-restartable scheduler error in %s",
  async (locale) => {
    Object.assign(factoryTestHost().host, { locale });
    const ui = mount({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
      initialStatus: {
        state: "error",
        intent: "playing",
        reason: "invalid Factory session link agent:writer:/private",
      },
      freshAutomation: { state: "declared", id: "sched", enabled: true, health: "healthy" },
    });

    await waitForFast(() => expect(ui.freshCalls()).toBe(1));
    expect(document.querySelector("[data-test-dialog]")).toBeNull();
    expect(ui.requestGateway).not.toHaveBeenCalledWith("factory.scheduler.start", expect.anything());
    expect(ui.container.textContent).not.toContain("invalid Factory session link");
  },
);

it("deduplicates dismissal for one incident and rechecks a recovered dispatcher", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  let healthy = false;
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", intent: "playing" },
    freshAutomation: () => healthy
      ? { state: "declared", id: "sched", enabled: true, health: "healthy" }
      : {
          state: "error",
          id: "sched",
          enabled: true,
          health: "unhealthy",
          healthReason: "run-failed",
          reason: "the latest scheduler automation run failed",
        },
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  const dialog = document.querySelector<HTMLElement>("[data-test-dialog]")!;
  expect(dialog).not.toBeNull();
  [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Cancel")!.click();
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("[data-test-dialog]")).toBeNull();

  healthy = true;
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("[data-test-dialog]")).toBeNull();

  healthy = false;
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(document.querySelector("[data-test-dialog]")).not.toBeNull();
});

it("confirms recovery through the normal Automatic start flow", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", intent: "playing", boardFilter: "original" },
    freshAutomation: { state: "missing" },
  });
  ui.state.boardFilter = "changed-after-start";
  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  const dialog = document.querySelector<HTMLElement>("[data-test-dialog]")!;
  [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Start scheduler")!.click();

  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.scheduler.start",
    { workspaceId: "workspace", boardFilter: "original" },
  ));
  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).toBeNull());
  expect(ui.requestGateway).not.toHaveBeenCalledWith("factory.scheduler.pause", expect.anything());
  expect(ui.requestGateway.mock.calls.some(([method]) =>
    method === "factory.scheduler.automation.reconcile")).toBe(false);
});

it("renders scheduler recovery with the standard host-mounted modal shell", async () => {
  mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", intent: "playing" },
    freshAutomation: { state: "missing" },
  });
  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  const dialog = document.querySelector<HTMLElement>("[data-test-dialog]")!;
  const shell = dialog.querySelector<HTMLElement>(".factory-bulk-dialog.factory-scheduler-recovery");

  expect(shell).not.toBeNull();
  expect(shell?.querySelector(".factory-modal__header h2")?.textContent)
    .toBe("The scheduler is stopped. Do you want to start it?");
  expect(shell?.querySelector(".factory-modal__header p")?.textContent)
    .toBe("Automatic scheduling was enabled, but its service is not operating. Start it through the normal Automatic flow, or dismiss this prompt for now.");
  const close = shell?.querySelector<HTMLButtonElement>(".factory-modal__close");
  expect(close?.getAttribute("aria-label")).toBe("Cancel");
  expect(close?.disabled).toBe(false);
  expect(shell?.querySelector("openclaw-modal-actions.factory-modal__actions")).not.toBeNull();
  const mountDialog = factoryTestHost().host.components.mountDialog as ReturnType<typeof vi.fn>;
  expect(mountDialog.mock.calls.at(-1)?.[1]).toMatchObject({
    label: "The scheduler is stopped. Do you want to start it?",
    style: "--openclaw-modal-width: 560px; --openclaw-modal-backdrop-filter: none;",
  });

  close?.click();
  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).toBeNull());
});

it("keeps recovery open with loading and error states when start fails", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", intent: "playing" },
    freshAutomation: { state: "missing" },
    startGate: gate,
    startResponse: { state: "error", reason: "dispatcher unavailable" },
  });
  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  const dialog = document.querySelector<HTMLElement>("[data-test-dialog]")!;
  [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Start scheduler")!.click();
  await waitForFast(() => expect(dialog.textContent).toContain("Starting scheduler…"));
  expect([...dialog.querySelectorAll("button")].every((button) => button.disabled)).toBe(true);

  release();
  await waitForFast(() => expect(dialog.querySelector('[role="alert"]')?.textContent)
    .toContain("Scheduler unavailable"));
  expect(document.querySelector("[data-test-dialog]")).not.toBeNull();
  expect(ui.requestGateway).not.toHaveBeenCalledWith("factory.scheduler.pause", expect.anything());
  expect(ui.requestGateway.mock.calls.filter(([method]) =>
    method === "factory.scheduler.start")).toHaveLength(1);

  [...dialog.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Start scheduler")!.click();
  await waitForFast(() => expect(ui.requestGateway.mock.calls.filter(([method]) =>
    method === "factory.scheduler.start")).toHaveLength(2));
});

it.each(["en", "es"])(
  "keeps a failed start incident suppressed through navigation and remount in %s",
  async (locale) => {
    Object.assign(factoryTestHost().host, { locale });
    let healthy = false;
    const options = {
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
      initialStatus: { state: "playing", intent: "playing" },
      freshAutomation: () => healthy
        ? { state: "declared", id: "sched", enabled: true, health: "healthy" }
        : { state: "missing" },
      startResponse: { state: "error", reason: "invalid Factory session link" },
    };
    const first = mount(options);
    await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
    const dialog = document.querySelector<HTMLElement>("[data-test-dialog]")!;
    dialog.querySelector<HTMLButtonElement>("openclaw-modal-actions .primary")!.click();
    await waitForFast(() => expect(first.requestGateway.mock.calls.filter(([method]) =>
      method === "factory.scheduler.start")).toHaveLength(1));
    await waitForFast(() => expect(dialog.querySelector('[role="alert"]')).not.toBeNull());
    dialog.querySelector<HTMLButtonElement>("openclaw-modal-actions button")!.click();
    await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).toBeNull());
    first.setPresented(false);
    window.dispatchEvent(new Event("focus"));
    first.setPresented(true);
    await waitForFast(() => expect(first.freshCalls()).toBeGreaterThan(1));
    expect(document.querySelector("[data-test-dialog]")).toBeNull();
    first.unmount();

    const remounted = mount(options);
    await waitForFast(() => expect(remounted.freshCalls()).toBe(1));
    expect(document.querySelector("[data-test-dialog]")).toBeNull();
    expect(remounted.requestGateway).not.toHaveBeenCalledWith(
      "factory.scheduler.start",
      expect.anything(),
    );

    healthy = true;
    window.dispatchEvent(new Event("focus"));
    await waitForFast(() => expect(remounted.freshCalls()).toBeGreaterThan(1));
    healthy = false;
    window.dispatchEvent(new Event("focus"));
    await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  },
);

it("prompts when persisted play disagrees with a stopped live service", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: {
      state: "error",
      intent: "playing",
      reason: "the factory scheduler service is not started",
    },
    freshAutomation: { state: "declared", id: "sched", enabled: true, health: "healthy" },
  });

  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  expect(ui.requestGateway).not.toHaveBeenCalledWith("factory.scheduler.start", expect.anything());
});

it("keeps cancellation suppressed when the failure reason changes in one incident", async () => {
  let stalled = true;
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "playing", intent: "playing" },
    freshAutomation: () => stalled ? {
      state: "error",
      id: "sched",
      enabled: true,
      health: "unhealthy",
      healthReason: "stalled",
      reason: "the scheduler automation trigger has stalled",
    } : {
      state: "error",
      id: "sched",
      enabled: true,
      health: "unhealthy",
      healthReason: "run-failed",
      reason: "the latest scheduler automation run failed",
    },
  });
  await waitForFast(() => expect(document.querySelector("[data-test-dialog]")).not.toBeNull());
  const cancel = [...document.querySelectorAll<HTMLButtonElement>("[data-test-dialog] button")]
    .find((button) => button.textContent?.trim() === "Cancel")!;
  cancel.click();
  stalled = false;
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(ui.freshCalls()).toBeGreaterThan(1));
  expect(document.querySelector("[data-test-dialog]")).toBeNull();
});

it("ignores an older status response that resolves after a newer one", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => {
    releaseOlder = resolve;
  });
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    statusPlan: [
      null,
      {
        gate: olderGate,
        automation: { state: "declared", id: "sched", enabled: true, health: "healthy" },
      },
      {
        automation: {
          state: "error",
          id: "sched",
          enabled: true,
          health: "unhealthy",
          healthReason: "stalled",
          reason: "the scheduler automation trigger has stalled",
        },
      },
    ],
  });
  await vi.advanceTimersByTimeAsync(0);
  const statusCalls = () =>
    ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.status").length;
  expect(statusCalls()).toBe(1);

  // The first focus read is held; a second focus read answers with a broken state.
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  expect(statusCalls()).toBe(2);

  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  expect(statusCalls()).toBe(3);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();

  // The stale answer cannot clear the newer warning.
  releaseOlder();
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();
});

it("keeps the last known warning when a status read fails", async () => {
  vi.useFakeTimers();
  onTestFinished(() => vi.useRealTimers());
  let fail = false;
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    automation: () => ({
      automation: {
        state: "error",
        id: "sched",
        enabled: true,
        health: "unhealthy",
        healthReason: "stalled",
        reason: "the scheduler automation trigger has stalled",
      },
    }),
    failStatus: () => (fail ? "status unavailable" : null),
  });
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();

  fail = true;
  window.dispatchEvent(new Event("focus"));
  await vi.advanceTimersByTimeAsync(100);
  await vi.advanceTimersByTimeAsync(0);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();
  expect(ui.trigger().disabled).toBe(false);
});

it("warns about broken automation without disabling the Run button", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    automation: () => ({
      automation: {
        state: "error",
        id: "sched",
        enabled: true,
        health: "unhealthy",
        healthReason: "run-failed",
        reason: "the latest scheduler automation run failed",
      },
    }),
  });
  await waitForFast(() => expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull());
  expect(ui.trigger().disabled).toBe(false);
  expect(ui.tooltip().textContent).toContain("failed");
});

it("offers recovery only through Automatic start and never renders a standalone repair action", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    automation: () => ({
      automation: {
        state: "error",
        id: "sched",
        enabled: true,
        health: "unhealthy",
        healthReason: "stalled",
        reason: "the scheduler automation trigger has stalled",
      },
    }),
  });
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  expect(ui.tooltip().textContent).toContain("trigger has stopped evaluating");
  expect(ui.container.querySelector(".factory-scheduler__repair")).toBeNull();
  expect(document.querySelector("[data-test-dialog]")).toBeNull();
  ui.automatic().click();
  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.scheduler.start",
    { workspaceId: "workspace", boardFilter: "__all__" },
  ));
  expect(ui.requestGateway.mock.calls.some(([method]) =>
    method === "factory.scheduler.automation.reconcile")).toBe(false);
});

it("clears a stale run error after a newer healthy trigger evaluation", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    automation: () => ({
      automation: {
        state: "declared",
        id: "sched",
        enabled: true,
        health: "healthy",
        reason: "the previous scheduler automation run failed",
      },
    }),
  });
  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.scheduler.status", { workspaceId: "workspace" },
  ));
  expect(ui.container.querySelector(".factory-run__warning")).toBeNull();
  expect(ui.container.querySelector(".factory-scheduler__repair")).toBeNull();
});

it("does not offer repair for unknown or duplicate health", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    automation: () => ({
      automation: {
        state: "duplicate",
        enabled: true,
        health: "unknown",
        healthReason: "unreadable",
        reason: "more than one scheduler automation was found",
      },
    }),
  });
  await waitForFast(() => expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull());
  expect(ui.container.querySelector(".factory-scheduler__repair")).toBeNull();
});

it("checks automation health on reconnect and keeps one warning incident until recovery", async () => {
  let job: unknown = {
    jobs: [{ id: "sched", declarationKey: "factory:scheduler", enabled: false }],
  };
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    automation: () => job,
  });
  const alert = () => ui.container.querySelector('openclaw-factory-toast [role="alert"]');
  const warning = () => ui.container.querySelector(".factory-run__warning");
  const statusCalls = () =>
    ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.status").length;

  await waitForFast(() => expect(warning()).not.toBeNull());
  await waitForFast(() => expect(alert()?.textContent).toContain("automation is disabled"));
  expect(ui.trigger().getAttribute("aria-label")).toContain("automatic dispatch is not operating");
  expect(ui.tooltip().textContent).toContain("automation is disabled");
  expect(ui.container.querySelector(".factory-scheduler__repair")).toBeNull();
  expect(ui.automatic().hasAttribute("disabled")).toBe(false);
  expect(ui.next().hasAttribute("disabled")).toBe(false);

  ui.container.querySelector<HTMLButtonElement>("openclaw-factory-toast button")!.click();
  await waitForFast(() => expect(alert()).toBeNull());
  const before = statusCalls();
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(statusCalls()).toBeGreaterThan(before));
  expect(warning()).not.toBeNull();
  expect(alert()).toBeNull();

  job = { jobs: [{ id: "sched", declarationKey: "factory:scheduler", enabled: true }] };
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(warning()).toBeNull());
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));

  job = {
    jobs: [{ id: "sched", declarationKey: "factory:scheduler", enabled: true, lastRunStatus: "error" }],
  };
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(alert()?.textContent).toContain("latest automatic scheduler run failed"));
  expect(ui.automatic().hasAttribute("disabled")).toBe(false);
});

it("keeps Pause available while warning that a playing scheduler has no healthy dispatcher", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "blocked", reason: "waiting for capacity" },
    automation: () => ({
      jobs: [{ id: "sched", declarationKey: "factory:scheduler", enabled: true, lastRunStatus: "error" }],
    }),
  });
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  await waitForFast(() => expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull());
  expect(ui.automatic().hasAttribute("disabled")).toBe(false);
  expect(ui.automatic().textContent).toBe("Stop");
  expect(ui.automatic().getAttribute("title")).toContain("Pause scheduling");
  expect(ui.automatic().getAttribute("title")).toContain("latest scheduler automation run failed");
  ui.automatic().click();
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("false"));
  expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.pause", {
    workspaceId: "workspace",
  });
});

it("keeps an unreadable automation unknown but lets activation retry provisioning", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    automation: "error",
  });
  await waitForFast(() =>
    expect(ui.tooltip().textContent).toContain("status could not be read"),
  );
  expect(ui.automatic().hasAttribute("disabled")).toBe(false);
  expect(ui.container.querySelector(".factory-run__warning")).not.toBeNull();
  ui.automatic().click();
  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.scheduler.start",
    { workspaceId: "workspace", boardFilter: "__all__" },
  ));
});

it("treats blocked as running intent without exposing the service reason", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: { state: "blocked", reason: "api.runtime.gateway.request is restricted" },
  });
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  expect(ui.stateNow()).toBe("playing");
  expect(ui.automatic().getAttribute("title")).toBe("Pause scheduling");
  expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toContain(
    "Reconciling scheduler state",
  );
  expect(ui.container.textContent).not.toContain("api.runtime.gateway.request is restricted");
  expect(ui.next().hasAttribute("disabled")).toBe(true);
});

it("never renders raw service, automation or scan errors in the scheduler control", async () => {
  const raw = "invalid Factory session link agent:writer:/tmp/private at Error: stack";
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    initialStatus: {
      state: "error",
      reason: raw,
      lastScan: {
        at: "2026-12-01T10:00:00.000Z",
        source: "service",
        started: 0,
        integrating: 0,
        failed: 1,
        pending: 0,
        event: "error",
        detail: raw,
      },
    },
    automation: () => ({
      automation: {
        state: "error",
        id: "sched",
        enabled: true,
        health: "unknown",
        healthReason: "inconsistent",
        reason: raw,
      },
    }),
  });

  await waitForFast(() => expect(ui.tooltip().textContent).toContain("Scheduler unavailable"));
  expect(ui.tooltip().textContent).toContain("configuration could not be verified");
  expect(ui.trigger().getAttribute("aria-label")).toContain("configuration could not be verified");
  expect(ui.automatic().getAttribute("title")).toContain("configuration could not be verified");
  expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toBe("Scheduler unavailable");
  expect(ui.container.textContent).not.toContain("invalid Factory session link");
  expect(ui.container.textContent).not.toContain("agent:writer");
  expect(ui.container.textContent).not.toContain("/tmp/private");
  expect(ui.container.textContent).not.toContain("at Error: stack");
});

it("keeps Automatic disabled, with a safe error, when the state cannot be read", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    failStatus: "scheduler status denied",
  });
  await waitForFast(() =>
    expect(ui.automatic().getAttribute("title")).toBe("The scheduler state could not be read"),
  );
  expect(ui.automatic().hasAttribute("disabled")).toBe(true);
  expect(ui.next().hasAttribute("disabled")).toBe(true);
  expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toBe("");
  expect(ui.container.querySelector('openclaw-factory-toast [role="alert"]')?.textContent).toBe(
    "The scheduler state could not be read",
  );
});

it("keeps a dismissed error toast closed while polling keeps failing", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    failStatus: () => "scheduler status denied",
  });
  const alert = () => ui.container.querySelector('openclaw-factory-toast [role="alert"]');
  const statusCalls = () =>
    ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.status").length;
  await waitForFast(() => expect(alert()?.textContent).toBe("The scheduler state could not be read"));
  ui.container.querySelector<HTMLButtonElement>("openclaw-factory-toast button")!.click();
  await waitForFast(() => expect(alert()).toBeNull());
  // The service is still unreachable: a later poll must not reopen the toast.
  const before = statusCalls();
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(statusCalls()).toBeGreaterThan(before));
  expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toBe("");
  expect(alert()).toBeNull();
});

it("shows the error toast again after the scheduler recovers and fails anew", async () => {
  let failure: string | null = "scheduler status denied";
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 },
    failStatus: () => failure,
  });
  const alert = () => ui.container.querySelector('openclaw-factory-toast [role="alert"]');
  await waitForFast(() => expect(alert()?.textContent).toBe("The scheduler state could not be read"));
  ui.container.querySelector<HTMLButtonElement>("openclaw-factory-toast button")!.click();
  await waitForFast(() => expect(alert()).toBeNull());
  failure = null;
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  failure = "scheduler status denied again";
  window.dispatchEvent(new Event("online"));
  await waitForFast(() => expect(alert()?.textContent).toBe("The scheduler state could not be read"));
});

it("starts at most one ticket from Next and announces it", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 4, pollIntervalMs: 60_000 },
    cards: [
      { id: "fixture", title: "Fixture work", status: "open", agentId: "writer", metadata: { tickets: { repository: "/srv/project", worktreeMode: "managed" } } },
      { id: "second", title: "Second work", status: "open", agentId: "writer", metadata: { tickets: { repository: "/srv/project", worktreeMode: "managed" } } },
    ],
  });
  await waitForFast(() => expect(ui.next().hasAttribute("disabled")).toBe(false));
  ui.next().click();
  await waitForFast(() =>
    expect(ui.requestGateway.mock.calls.filter(([method]) => method === "factory.write.ticket.phaseDispatch")).toHaveLength(1),
  );
  await waitForFast(() => expect(ui.notifications.items()).toHaveLength(1));
  expect(ui.notifications.items()[0]).toMatchObject({ id: "fixture", title: "Fixture work" });
  expect(ui.container.querySelector(".factory-scheduler__status")?.textContent).toBe("Started fixture");
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(ui.requestGateway.mock.calls.filter(([method]) => method === "factory.write.ticket.phaseDispatch")).toHaveLength(1);
});

it("uses a safe status message when the Next action fails", async () => {
  const raw = "invalid Factory session link agent:writer:/tmp/private at Error: stack";
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    cards: [{
      id: "fixture",
      title: "Fixture work",
      status: "open",
      agentId: "writer",
      metadata: { tickets: { repository: "/srv/project", worktreeMode: "managed" } },
    }],
    phaseDispatchFailure: raw,
  });
  await waitForFast(() => expect(ui.next().hasAttribute("disabled")).toBe(false));
  ui.next().click();
  await waitForFast(() => expect(
    ui.container.querySelector(".factory-scheduler__status")?.textContent,
  ).toBe("The next ticket could not be started"));
  expect(ui.container.textContent).not.toContain(raw);
  expect(ui.tooltip().textContent).not.toContain("invalid Factory session link");
});

it("keeps Automatic disabled with a reason when the scheduler is not enabled", () => {
  const ui = mount({});
  expect(ui.trigger()).not.toBeNull();
  ui.trigger().click();
  flush();
  expect(ui.automatic().hasAttribute("disabled")).toBe(true);
  expect(ui.automatic().getAttribute("title")).toBe(
    "Automatic scheduling is not enabled for this workspace",
  );
  expect(ui.next().hasAttribute("disabled")).toBe(false);
});

it("captures the board filter at start and does not widen it on pause", async () => {
  const ui = mount({ scheduler: { enabled: true, capacity: 2, pollIntervalMs: 60_000 } });
  ui.state.boardFilter = "alpha";
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  ui.automatic().click();
  await waitForFast(() => expect(ui.automatic().getAttribute("aria-checked")).toBe("true"));
  expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.start", {
    workspaceId: "workspace",
    boardFilter: "alpha",
  });
  ui.state.boardFilter = "beta";
  ui.automatic().click();
  await waitForFast(() =>
    expect(ui.requestGateway).toHaveBeenCalledWith("factory.scheduler.pause", {
      workspaceId: "workspace",
    }),
  );
  const starts = ui.requestGateway.mock.calls.filter(([method]) => method === "factory.scheduler.start");
  expect(starts).toHaveLength(1);
});

it("starts Automatic so the backend can provision a missing dispatcher", async () => {
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    automation: "missing",
  });
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  ui.automatic().click();
  await waitForFast(() => expect(ui.requestGateway).toHaveBeenCalledWith(
    "factory.scheduler.start",
    { workspaceId: "workspace", boardFilter: "__all__" },
  ));
  expect(document.querySelector("[data-test-dialog]")).toBeNull();
});

it("shows an actionable provisioning failure without a command prompt", async () => {
  const reason = "scheduler dispatcher provisioning is unavailable: automation permission denied. Enable scheduler automation support, then retry Automatic.";
  const ui = mount({
    scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 },
    automation: "missing",
    startResponse: {
      state: "error",
      reason,
      automation: {
        state: "unavailable",
        reason: "automation permission denied",
        lastAction: "none",
      },
    },
  });
  await waitForFast(() => expect(ui.automatic().hasAttribute("disabled")).toBe(false));
  ui.automatic().click();
  await waitForFast(() => expect(ui.container.textContent).toContain("Scheduler unavailable"));
  expect(ui.container.textContent).not.toContain("automation permission denied");
  expect(ui.container.textContent).not.toContain("dispatcher provisioning is unavailable");
  expect(ui.container.textContent).not.toContain("npm ");
  expect(ui.container.textContent).not.toContain("openclaw automation add");
});

it("shows bounded store projection counts and collision diagnostics in the tooltip only", async () => {
  const capturedAt = new Date(Date.now() - 5_000).toISOString();
  const ui = mount({
    scheduler: { enabled: true, capacity: 3, pollIntervalMs: 60_000 },
    initialStatus: {
      state: "playing",
      tracked: 1,
      confirmedTracked: 1,
      unconfirmedTracked: 0,
      staleTracked: 2,
      reservations: 1,
      snapshot: {
        workspaceId: "workspace",
        projectId: "abcdef01-1111-4111-8111-111111111111",
        generation: 4,
        capturedAt,
        refreshedAt: capturedAt,
        source: "live",
        health: "ok",
        counts: { open: 4, inProgress: 1 },
      },
      sharedSessionCollisions: [{ sessionKey: "private-session", ticketIds: ["one", "two"] }],
    },
  });
  ui.state.snapshotGeneration = 3;
  ui.state.snapshotCapturedAt = new Date(Date.now() - 10_000).toISOString();
  ui.state.snapshotProjectId = "abcdef01-1111-4111-8111-111111111111";
  ui.state.snapshotCounts = { open: 4, inProgress: 1 };
  await waitForFast(() => expect(ui.tooltip().textContent).toContain("Syncing…"));
  expect(ui.tooltip().textContent).toContain("Generations");
  expect(ui.trigger().getAttribute("aria-label")).not.toContain("snapshot identities disagree");
  expect(ui.trigger().querySelector(".factory-run__warning")).toBeNull();
  ui.trigger().click();
  flush();
  const diagnostic = ui.container.querySelector(".factory-scheduler-projection")!;
  expect(diagnostic.textContent).toContain("Board: 4 open · 1 in progress");
  expect(diagnostic.textContent).toContain("Scheduler: 4 open · 1 in progress");
  expect(diagnostic.textContent).toContain("Scheduler: 1 active · 1 confirmed");
  expect(diagnostic.textContent).toContain("Duplicate session ownership: 1 collision(s)");
  expect(diagnostic.textContent).not.toContain("private-session");
  expect(diagnostic.textContent).not.toContain("abcdef01");
  expect(diagnostic.textContent).not.toContain("workspace");
});

it("keeps a recent authoritative count mismatch neutral while it converges", async () => {
  const capturedAt = new Date().toISOString();
  const ui = mount({
    scheduler: { enabled: true, capacity: 3, pollIntervalMs: 30_000 },
    initialStatus: {
      state: "playing",
      snapshot: {
        workspaceId: "workspace",
        projectId: "project",
        generation: 9,
        capturedAt,
        refreshedAt: capturedAt,
        source: "live",
        health: "ok",
        counts: { open: 7, inProgress: 2 },
      },
    },
  });
  ui.state.snapshotGeneration = 10;
  ui.state.snapshotCapturedAt = capturedAt;
  ui.state.snapshotProjectId = "project";
  ui.state.snapshotCounts = { open: 6, inProgress: 3 };

  await waitForFast(() => expect(ui.tooltip().textContent).toContain("Syncing…"));
  expect(ui.trigger().querySelector(".factory-run__warning")).toBeNull();
  expect(ui.tooltip().textContent).not.toContain("Ticket counts");
  ui.setService({
    state: "playing",
    snapshot: {
      workspaceId: "workspace",
      projectId: "project",
      generation: 10,
      capturedAt,
      refreshedAt: capturedAt,
      source: "live",
      health: "ok",
      counts: { open: 6, inProgress: 3 },
    },
  });
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(ui.container.querySelector(".factory-scheduler-projection")?.textContent).toContain("Matched"));
  expect(ui.tooltip().textContent).not.toContain("Syncing…");
});

it("keeps persistent count and identity diagnostics inside the tooltip", async () => {
  const stale = new Date(Date.now() - 120_000).toISOString();
  const ui = mount({
    scheduler: { enabled: true, capacity: 3, pollIntervalMs: 30_000 },
    initialStatus: {
      state: "playing",
      snapshot: {
        workspaceId: "workspace",
        projectId: "scheduler-project",
        generation: 9,
        capturedAt: stale,
        refreshedAt: stale,
        source: "live",
        health: "ok",
        counts: { open: 7, inProgress: 2 },
      },
    },
  });
  ui.state.snapshotGeneration = 10;
  ui.state.snapshotCapturedAt = stale;
  ui.state.snapshotProjectId = "board-project";
  ui.state.snapshotCounts = { open: 6, inProgress: 3 };

  await waitForFast(() => expect(ui.tooltip().textContent).toContain("Attention required"));
  const controlText = `${ui.trigger().getAttribute("aria-label")}`;
  expect(controlText).not.toContain("scheduler-project");
  expect(controlText).not.toContain("board-project");
  expect(controlText).not.toContain("snapshot identities disagree");
  expect(controlText).not.toContain("authoritative counts disagree");
  expect(ui.trigger().querySelector(".factory-run__warning")).not.toBeNull();
  expect(ui.container.querySelector(".factory-scheduler-projection")?.textContent).toContain("Store identity needs attention");

  ui.setService({
    state: "playing",
    snapshot: {
      workspaceId: "workspace",
      projectId: "board-project",
      generation: 10,
      capturedAt: stale,
      refreshedAt: stale,
      source: "live",
      health: "ok",
      counts: { open: 7, inProgress: 2 },
    },
  });
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(
    ui.container.querySelector(".factory-scheduler-projection")?.textContent,
  ).toContain("Ticket counts have not converged"));
});

it("localizes projection state without exposing mismatch diagnostics on the Spanish control", async () => {
  Object.assign(factoryTestHost().host, { locale: "es" });
  await loadMessages("es");
  const capturedAt = new Date().toISOString();
  const ui = mount({
    scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
    initialStatus: {
      state: "playing",
      snapshot: {
        workspaceId: "workspace",
        projectId: "project",
        generation: 4,
        capturedAt,
        refreshedAt: capturedAt,
        source: "live",
        health: "ok",
        counts: { open: 5, inProgress: 1 },
      },
    },
  });
  ui.state.snapshotGeneration = 5;
  ui.state.snapshotCapturedAt = capturedAt;
  ui.state.snapshotProjectId = "project";
  ui.state.snapshotCounts = { open: 4, inProgress: 2 };

  await waitForFast(() => expect(ui.tooltip().textContent).toContain("Sincronizando…"));
  expect(ui.trigger().getAttribute("aria-label")).not.toContain("identidad");
  expect(ui.container.querySelector(".factory-scheduler-projection")?.textContent).toContain("Sincronizando…");

  const stale = new Date(Date.now() - 120_000).toISOString();
  ui.setService({
    state: "playing",
    snapshot: {
      workspaceId: "workspace",
      projectId: "private-scheduler-project",
      generation: 5,
      capturedAt: stale,
      refreshedAt: stale,
      source: "live",
      health: "ok",
      counts: { open: 4, inProgress: 2 },
    },
  });
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(
    ui.container.querySelector(".factory-scheduler-projection")?.textContent,
  ).toContain("La identidad del almacén requiere atención"));
  expect(ui.tooltip().textContent).not.toContain("private-scheduler-project");

  ui.state.snapshotCapturedAt = stale;
  ui.setService({
    state: "playing",
    snapshot: {
      workspaceId: "workspace",
      projectId: "project",
      generation: 5,
      capturedAt: stale,
      refreshedAt: stale,
      source: "live",
      health: "ok",
      counts: { open: 5, inProgress: 1 },
    },
  });
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(
    ui.container.querySelector(".factory-scheduler-projection")?.textContent,
  ).toContain("Los recuentos de tickets no han convergido"));

  ui.state.snapshotCapturedAt = capturedAt;
  ui.setService({
    state: "playing",
    snapshot: {
      workspaceId: "workspace",
      projectId: "project",
      generation: 5,
      capturedAt,
      refreshedAt: capturedAt,
      source: "live",
      health: "ok",
      counts: { open: 4, inProgress: 2 },
    },
  });
  window.dispatchEvent(new Event("focus"));
  await waitForFast(() => expect(
    ui.container.querySelector(".factory-scheduler-projection")?.textContent,
  ).toContain("Coinciden"));
});

it("returns focus to the trigger on Escape", () => {
  const ui = mount({ scheduler: { enabled: true, capacity: 1, pollIntervalMs: 60_000 } });
  ui.trigger().focus();
  ui.trigger().click();
  flush();
  ui.menu().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  flush();
  expect(document.activeElement).toBe(ui.trigger());
});
