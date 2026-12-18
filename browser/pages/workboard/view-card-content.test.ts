import "../../test/dom.setup.ts";
import { render } from "@solidjs/web";
import { createComponent, createSignal, flush } from "solid-js";
import { afterEach, expect, it, vi } from "vitest";
import { loadMessages } from "../../i18n/locales.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { CardAlertView, CardCounts, CardMeta, CardSession } from "./view-card-content.tsx";

afterEach(() => vi.unstubAllGlobals());

it("renders a scheduling warning with a reason tooltip", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () => createComponent(CardAlertView, {
      alerts: [{
        kind: "scheduling",
        severity: "warning",
        title: "repository missing",
        timestamp: 1,
      }],
      descriptionId: "scheduling-alert-description",
    }),
    container,
  );
  try {
    const alert = container.querySelector<HTMLElement>(".factory-card__alert--warning")!;
    expect(alert.textContent).toContain("Repository missing");
    expect(alert.title).toContain("Repository missing");
    expect(alert.querySelector(".factory-card__alert-marker")?.textContent).toBeTruthy();
    expect(container.querySelector("#scheduling-alert-description")?.textContent).toContain("Repository missing");
  } finally {
    dispose();
  }
});

it("renders parked worktree repair guidance in the warning tooltip", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () => createComponent(CardAlertView, {
      alerts: [{
        kind: "scheduling",
        severity: "warning",
        title: "managed worktree reservation is parked",
        detail: 'Worktree "ob-a" is reserved by a missing session. Run: openclaw worktrees list --json',
        timestamp: 1,
      }],
      descriptionId: "parked-alert-description",
    }),
    container,
  );
  try {
    const alert = container.querySelector<HTMLElement>(".factory-card__alert--warning")!;
    expect(alert.textContent).toContain("Managed worktree reservation parked");
    expect(alert.title).toContain("missing session");
    expect(alert.title).toContain("openclaw worktrees list --json");
  } finally {
    dispose();
  }
});

it("shows the repository and flags active code tickets that omit it", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const withRepo = createFactoryCard({
    metadata: { tickets: { status: "open", type: "feature", repository: "/srv/project", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
  });
  const dispose = render(() => createComponent(CardMeta, { card: withRepo, archived: false }), container);
  const chip = container.querySelector<HTMLElement>(".factory-repository-chip")!;
  expect(chip.title).toBe("/srv/project");
  expect(chip.textContent).toContain("project");
  dispose();

  const missing = createFactoryCard({
    metadata: { tickets: { status: "open", type: "feature", dependencyCount: 0, dependentCount: 0, commentCount: 0 } },
  });
  const second = document.createElement("div");
  document.body.append(second);
  const disposeMissing = render(() => createComponent(CardMeta, { card: missing, archived: false }), second);
  expect(second.querySelector(".factory-repository-chip--missing")?.textContent).toContain("Repository missing");
  disposeMissing();

  const noCheckout = createFactoryCard({
    metadata: {
      tickets: {
        status: "open",
        type: "feature",
        integrationChoice: "none",
        workdir: "/srv/operations",
        dependencyCount: 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
  const third = document.createElement("div");
  document.body.append(third);
  const disposeNoCheckout = render(
    () => createComponent(CardMeta, { card: noCheckout, archived: false }),
    third,
  );
  const badge = third.querySelector<HTMLElement>(".factory-no-checkout-chip");
  expect(badge?.textContent).toContain("No checkout");
  expect(badge?.title).toContain("/srv/operations");
  expect(third.querySelector(".factory-repository-chip--missing")).toBeNull();
  disposeNoCheckout();
});

it("remeasures labels only when their contents, order, width, or locale change", async () => {
  let resize: ResizeObserverCallback = () => {};
  let frame: FrameRequestCallback = () => {};
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: ResizeObserverCallback) {
        resize = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const requestFrame = vi.fn((callback: FrameRequestCallback) => {
    frame = callback;
    return 1;
  });
  vi.stubGlobal("requestAnimationFrame", requestFrame);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const container = document.createElement("div");
  document.body.append(container);
  const [card, setCard] = createSignal(createFactoryCard({ labels: ["alpha", "beta"] }));
  const root = render(
    () =>
      createComponent(CardMeta, {
        get card() {
          return card();
        },
        archived: false,
      }),
    container,
  );
  flush();
  const labels = container.querySelector<HTMLElement>(".factory-card__labels")!;
  const chips = [...labels.querySelectorAll<HTMLElement>(".factory-card__label")];
  const overflow = labels.querySelector<HTMLElement>(".factory-card__label-overflow")!;
  let width = 100;
  Object.defineProperty(labels, "clientWidth", { get: () => width });
  const measurements = chips.map((chip) =>
    vi.spyOn(chip, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 60, 24)),
  );
  const overflowMeasurement = vi
    .spyOn(overflow, "getBoundingClientRect")
    .mockReturnValue(new DOMRect(0, 0, 20, 24));
  const mutations = new MutationObserver(() => {});
  mutations.observe(labels, { attributes: true, childList: true, subtree: true });
  const notifyResize = () =>
    resize(
      [
        {
          target: labels,
          contentRect: new DOMRect(0, 0, width, 24),
          borderBoxSize: [],
          contentBoxSize: [],
          devicePixelContentBoxSize: [],
        },
      ],
      {} as ResizeObserver,
    );
  try {
    frame(0);
    expect(chips.map((chip) => chip.hidden)).toEqual([false, true]);
    expect(overflow.textContent).toBe("+1");
    mutations.takeRecords();
    requestFrame.mockClear();
    measurements.forEach((measurement) => measurement.mockClear());
    overflowMeasurement.mockClear();
    setCard((current) => ({
      ...current,
      updatedAt: current.updatedAt + 1,
      labels: [...current.labels],
    }));
    flush();
    expect(requestFrame).not.toHaveBeenCalled();
    expect(measurements.every((measurement) => measurement.mock.calls.length === 0)).toBe(true);
    expect(overflowMeasurement).not.toHaveBeenCalled();
    expect([...labels.querySelectorAll(".factory-card__label")]).toEqual(chips);
    expect(mutations.takeRecords()).toEqual([]);
    notifyResize();
    expect(mutations.takeRecords()).toEqual([]);
    width = 200;
    notifyResize();
    frame(0);
    expect(chips.map((chip) => chip.hidden)).toEqual([false, false]);
    expect(overflow.hidden).toBe(true);
    width = 100;
    notifyResize();
    frame(0);
    expect(chips.map((chip) => chip.hidden)).toEqual([false, true]);
    expect(overflow.title).toBe("beta");

    requestFrame.mockClear();
    setCard((current) => ({ ...current, labels: ["beta", "alpha"] }));
    flush();
    expect(requestFrame).toHaveBeenCalledTimes(1);
    expect([...labels.querySelectorAll(".factory-card__label")]).toEqual([chips[1], chips[0]]);
    frame(0);
    expect(overflow.title).toBe("alpha");
    expect(chips.map((chip) => chip.hidden)).toEqual([true, false]);

    requestFrame.mockClear();
    setCard((current) => ({ ...current, labels: ["beta", "gamma"] }));
    flush();
    const currentChips = [...labels.querySelectorAll<HTMLElement>(".factory-card__label")];
    expect(currentChips[0]).toBe(chips[1]);
    expect(currentChips.map((chip) => chip.textContent)).toEqual(["beta", "gamma"]);
    vi.spyOn(currentChips[1]!, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 60, 24));
    expect(requestFrame).toHaveBeenCalledTimes(1);
    frame(0);
    expect(overflow.title).toBe("gamma");
    expect(overflow.getAttribute("aria-label")).toBe("1 more labels: gamma");

    requestFrame.mockClear();
    const fixture = factoryTestHost();
    Object.assign(fixture.host, { locale: "fr" });
    fixture.notify();
    await loadMessages("fr");
    flush();
    expect(requestFrame).toHaveBeenCalled();
    frame(0);
    expect(overflow.getAttribute("aria-label")).toBe("1 étiquettes supplémentaires : gamma");
    Object.assign(fixture.host, { locale: "en" });
    fixture.notify();
    flush();
    frame(0);
    expect(overflow.getAttribute("aria-label")).toBe("1 more labels: gamma");
  } finally {
    mutations.disconnect();
    root();
  }
});

it("shares label resize observation and retires targets independently", () => {
  const observers: TestResizeObserver[] = [];
  class TestResizeObserver implements ResizeObserver {
    readonly targets = new Set<Element>();
    constructor(readonly callback: ResizeObserverCallback) {
      observers.push(this);
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const first = document.createElement("div");
  const second = document.createElement("div");
  document.body.append(first, second);
  const mountLabels = (container: HTMLElement, count: number) =>
    render(
      () =>
        Array.from({ length: count }, (_, index) =>
          createComponent(CardMeta, {
            card: createFactoryCard({ id: `label-${index}`, labels: ["alpha", "beta"] }),
            archived: false,
          }),
        ),
      container,
    );
  const disposeFirst = mountLabels(first, 100);
  const disposeSecond = mountLabels(second, 20);
  flush();
  try {
    expect(first.querySelectorAll(".factory-card__labels")).toHaveLength(100);
    expect(second.querySelectorAll(".factory-card__labels")).toHaveLength(20);
    expect(observers).toHaveLength(1);
    expect(observers[0]!.targets.size).toBe(120);
    expect(
      [...observers[0]!.targets].every((target) => target.matches(".factory-card__labels")),
    ).toBe(true);
    disposeFirst();
    expect(observers[0]!.targets.size).toBe(20);
    disposeSecond();
    expect(observers[0]!.targets.size).toBe(0);
  } finally {
    disposeFirst();
    disposeSecond();
  }
});

it("ignores a repeated retired ref cleanup after a sibling creates the next pool", () => {
  const observers: TestResizeObserver[] = [];
  class TestResizeObserver implements ResizeObserver {
    readonly targets = new Set<Element>();
    constructor() {
      observers.push(this);
    }
    observe(target: Element) {
      this.targets.add(target);
    }
    unobserve(target: Element) {
      this.targets.delete(target);
    }
    disconnect() {
      this.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", TestResizeObserver);
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const [card, setCard] = createSignal(createFactoryCard({ labels: ["retiring"] }));
  const containers = Array.from({ length: 3 }, () => document.createElement("div"));
  document.body.append(...containers);
  const disposeFirst = render(
    () =>
      createComponent(CardMeta, {
        get card() {
          return card();
        },
        archived: false,
      }),
    containers[0]!,
  );
  const disposers = [disposeFirst];
  try {
    flush();
    expect(observers).toHaveLength(1);
    setCard(createFactoryCard({ labels: [] }));
    flush();
    expect(observers[0]!.targets.size).toBe(0);
    disposers.push(
      render(
        () =>
          createComponent(CardMeta, {
            card: createFactoryCard({ labels: ["surviving"] }),
            archived: false,
          }),
        containers[1]!,
      ),
    );
    flush();
    expect(observers).toHaveLength(2);
    disposeFirst();
    disposers.push(
      render(
        () =>
          createComponent(CardMeta, {
            card: createFactoryCard({ labels: ["new sibling"] }),
            archived: false,
          }),
        containers[2]!,
      ),
    );
    flush();
    expect(observers).toHaveLength(2);
    expect(observers[1]!.targets.size).toBe(2);
  } finally {
    for (const dispose of disposers) {
      dispose();
    }
  }
});

it("counts native ticket facts instead of Workboard metadata", () => {
  const card = {
    ...createFactoryCard({}),
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        dependencyCount: 2,
        dependentCount: 1,
        commentCount: 3,
      },
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  render(
    () =>
      createComponent(CardCounts, {
        card,
      }),
    container,
  );
  flush();

  const counts = [...container.querySelectorAll(".factory-card__counts > span")].map((entry) => ({
    label: entry.getAttribute("aria-label"),
    text: entry.textContent,
  }));
  expect(counts).toHaveLength(3);
  expect(counts.map((entry) => entry.text?.trim())).toEqual(["2", "1", "3"]);
  expect(counts[0]?.label).toContain("2 dependencies");
  expect(counts[1]?.label).toContain("1 dependents");
  expect(counts[2]?.label).toContain("3 comments");
});

it("shows exhausted and final-cooldown recovery states distinctly", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const [recovery, setRecovery] = createSignal<{
    ticketId: string;
    phase: "implementation";
    state: "waiting" | "exhausted";
    attempts: number;
    limit: number;
    reason: string;
    episode: string;
  }>({
    ticketId: "ob-1", phase: "implementation", state: "waiting",
    attempts: 2, limit: 2, reason: "final cooldown", episode: "episode:one",
  });
  const dispose = render(
    () => createComponent(CardCounts, {
      card: createFactoryCard({ id: "ob-1" }),
      get recovery() { return recovery(); },
    }),
    container,
  );
  try {
    flush();
    const marker = container.querySelector(".factory-card__recovery-waiting");
    expect(marker?.textContent?.trim()).toBe("2/2");
    expect(marker?.getAttribute("aria-label")).toContain("final cooldown");
    setRecovery({ ...recovery(), state: "exhausted", reason: "budget exhausted" });
    flush();
    expect(container.querySelector(".factory-card__recovery-waiting")).toBeNull();
    const stopped = container.querySelector(".factory-card__recovery-exhausted");
    expect(stopped?.getAttribute("aria-label")).toContain("Recovery stopped");
    expect(stopped?.getAttribute("aria-label")).toContain("phase implementation");
  } finally {
    dispose();
    container.remove();
  }
});

it("adds a compact scheduler blocker alongside unchanged card counts", () => {
  const card = {
    ...createFactoryCard({}),
    metadata: {
      tickets: {
        status: "open",
        type: "task",
        dependencyCount: 2,
        dependentCount: 1,
        commentCount: 3,
      },
    },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () => createComponent(CardCounts, {
      card,
      scheduling: {
        code: "blocked",
        severity: "warning",
        title: "blocked by active dependencies",
        detail: "ob-1 — First; ob-2 — Second",
        count: 2,
      },
    }),
    container,
  );
  flush();

  const entries = [...container.querySelectorAll(".factory-card__counts > span")];
  expect(entries).toHaveLength(4);
  expect(entries.slice(1).map((entry) => entry.textContent?.trim())).toEqual(["2", "1", "3"]);
  const blocker = container.querySelector(".factory-card__scheduler-block")!;
  expect(blocker.textContent?.trim()).toBe("2");
  expect(blocker.getAttribute("aria-label")).toContain("ob-1 — First; ob-2 — Second");
  dispose();
});

it("renders no agent chip for an unassigned ticket", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const host = factoryTestHost();
  render(
    () =>
      createComponent(CardSession, {
        get factory() {
          return {
            ...(host.host as never),
            agentsList: { defaultId: "main", agents: [{ id: "main" }] },
            defaultAgentId: "main",
          } as never;
        },
        card: createFactoryCard({}),
        lifecycle: { session: null, state: "unlinked" } as never,
        status: { tone: "idle", label: "", detail: "", visible: false } as never,
      }),
    container,
  );
  flush();

  expect(container.querySelector(".factory-agent-chip")).toBeNull();
});

it("reacts to assignee changes for an unlinked card without remounting", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const [card, setCard] = createSignal(createFactoryCard({}));
  const dispose = render(
    () =>
      createComponent(CardSession, {
        factory: {
          agentsList: {
            defaultId: "main",
            agents: [{ id: "main" }, { id: "writer", name: "Writer" }],
          },
        } as never,
        get card() {
          return card();
        },
        lifecycle: { session: null, state: "unlinked" } as never,
        status: { tone: "idle", label: "", detail: "", visible: false } as never,
      }),
    container,
  );
  try {
    flush();
    expect(container.querySelector(".factory-card__session")).toBeNull();

    setCard(createFactoryCard({ agentId: "writer" }));
    flush();
    const row = container.querySelector<HTMLElement>(".factory-card__session");
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("Writer");
    expect(row?.querySelector(".factory-agent-avatar")).not.toBeNull();

    setCard(createFactoryCard({ agentId: undefined }));
    flush();
    expect(container.querySelector(".factory-card__session")).toBeNull();
  } finally {
    dispose();
  }
});

it("keeps a linked-session row while its assignee changes", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const [card, setCard] = createSignal(createFactoryCard({ agentId: "writer" }));
  const dispose = render(
    () =>
      createComponent(CardSession, {
        factory: {
          agentsList: {
            defaultId: "main",
            agents: [{ id: "main" }, { id: "writer", name: "Writer" }],
          },
        } as never,
        get card() {
          return card();
        },
        lifecycle: {
          session: { key: "agent:writer:linked", displayName: "Linked session" },
          state: "idle",
        } as never,
        status: { tone: "idle", label: "", detail: "", visible: false } as never,
      }),
    container,
  );
  try {
    flush();
    const row = container.querySelector(".factory-card__session");
    expect(row?.textContent).toContain("Linked session");
    expect(row?.querySelector(".factory-agent-avatar")).not.toBeNull();

    setCard(createFactoryCard({ agentId: undefined }));
    flush();
    expect(container.querySelector(".factory-card__session")).toBe(row);
    expect(row?.textContent).toContain("Linked session");
    expect(row?.querySelector(".factory-agent-avatar")).toBeNull();
  } finally {
    dispose();
  }
});

it("renders an unknown assignee as a plain label with its raw value and no avatar", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const raw = "programador-status-actions-20261118";
  const dispose = render(() => createComponent(CardSession, {
    factory: { agentsList: { defaultId: "main", agents: [{ id: "main" }] } } as never,
    card: createFactoryCard({ agentId: raw }),
    lifecycle: { session: null, state: "unlinked" } as never,
    status: { tone: "idle", label: "", detail: "", visible: false } as never,
  }), container);
  flush();
  expect(container.textContent).toContain(raw);
  expect(container.textContent).toContain("not a Gateway agent");
  expect(container.querySelector(`[title="${raw}"]`)).not.toBeNull();
  expect(container.querySelector(".factory-agent-avatar")).toBeNull();
  dispose();
});

it("keeps only the alert marker and its description for a reduced card", () => {
  const container = document.createElement("div");
  document.body.append(container);
  const dispose = render(
    () => createComponent(CardAlertView, {
      alerts: [{
        kind: "scheduling",
        severity: "warning",
        title: "repository missing",
        timestamp: 1,
      }],
      descriptionId: "reduced-alert-description",
      markerOnly: true,
    }),
    container,
  );
  try {
    expect(container.querySelector(".factory-card__alert")).toBeNull();
    const marker = container.querySelector<HTMLElement>(".factory-card__alert-marker--warning");
    expect(marker?.title).toContain("Repository missing");
    expect(marker?.textContent).toBeTruthy();
    expect(
      container.querySelector("#reduced-alert-description")?.textContent,
    ).toContain("Repository missing");
  } finally {
    dispose();
  }
});
