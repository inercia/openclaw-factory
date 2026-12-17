import "../../test/dom.setup.ts";
import { expectDefined } from "@openclaw/normalization-core";
import { flush } from "solid-js";
import { describe, expect, it, vi } from "vitest";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import {
  createGatewaySession,
  createFactoryCard,
  createFactoryExecution,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { factoryTestHost } from "../../test/host.setup.ts";
import { waitForFast } from "../../test/wait-for.ts";
import {
  createLoadedFactoryState,
  createFactoryView,
  buttonByLabel,
  buttonByText,
  requireButton,
  openCardMenu,
  textButton,
  sessionPicker,
} from "./view.test-support.ts";

describe("FactoryView", () => {
  it.each([
    {
      name: "direct",
      expected: "agent:work:dashboard-panel-close",
      sessionAgentId: "work",
    },
    {
      name: "resolved",
      expected: "agent:main:subagent:factory-default-card-1",
      sessionAgentId: undefined,
    },
    { name: "missing", expected: undefined, sessionAgentId: undefined },
  ])("binds the session summary to its $name owner", ({ name, expected, sessionAgentId }) => {
    const sessionKey = name === "direct" ? expected : "subagent:factory-default-card-1";
    const onOpenSession = vi.fn();
    const { state, container, renderView } = createFactoryView({
      onOpenSession,
      sessions: expected
        ? [
            createGatewaySession({
              key: expected,
              ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
            }),
          ]
        : [],
      sessionResolution:
        name === "direct"
          ? undefined
          : expected
            ? {
                key: "subagent:factory-default-card-1",
                status: "resolved",
                session: createGatewaySession({ key: expected }),
              }
            : {
                key: "subagent:factory-default-card-1",
                status: "unavailable",
              },
    });
    state.cards = [
      createFactoryCard({ agentId: name === "direct" ? "reassigned" : "worker", sessionKey }),
    ];
    state.detailCardId = "card-1";
    state.detailTab = "session";
    const mount = vi.mocked(factoryTestHost().host.components.mountSessionSummary);
    renderView();
    const open = container.querySelector<HTMLButtonElement>(
      ".factory-detail .factory-detail__session-link",
    );
    if (expected) {
      const session = {
        sessionKey: expected,
        ...(sessionAgentId ? { agentId: sessionAgentId } : {}),
      };
      expect(mount).toHaveBeenCalledWith(
        expect.any(HTMLElement),
        expect.objectContaining({ session }),
      );
      if (name === "direct") {
        const handle = mount.mock.results[0]!.value;
        state.detailCardId = null;
        renderView();
        expect(handle.dispose).toHaveBeenCalledOnce();
        expect(container.querySelector("[data-test-session-summary]")).toBeNull();
      } else {
        expectDefined(open, "resolved session action").click();
        expect(onOpenSession).toHaveBeenCalledWith(session);
      }
    } else {
      expect(mount).not.toHaveBeenCalled();
      expect(open).toBeNull();
    }
  });

  it("preserves error visibility and dismissal through details dialogs", async () => {
    const { state, container, renderView } = createFactoryView();
    const card = createFactoryCard();
    state.cards = [card];
    state.detailCardId = card.id;
    const pageError = "Metadata unavailable. Linked session unavailable.";
    const expectError = async (message: string) => {
      await waitForFast(() => {
        const visible = container.querySelectorAll("openclaw-factory-toast:not([hidden])");
        expect(visible).toHaveLength(1);
        expect(visible[0]?.querySelector('[role="alert"]')?.textContent).toBe(message);
      });
    };
    renderView({ pageError });
    await expectError(pageError);
    state.error = "Save denied";
    renderView({ pageError });
    await expectError("Save denied");
    state.error = null;
    renderView({ pageError });
    await expectError(pageError);
    const dialogToast = expectDefined(
      container.querySelector<HTMLElement>("openclaw-factory-toast:not([hidden])"),
      "openclaw-factory-toast:not([hidden])",
    );
    expectDefined(
      dialogToast?.querySelector<HTMLButtonElement>('button[aria-label="Close"]'),
      'button[aria-label="Close"]',
    ).click();
    await waitForFast(() => {
      expect(dialogToast?.querySelector('[role="alert"]')).toBeNull();
    });
    state.detailCardId = null;
    state.bulkDialog = null;
    state.draftOpen = false;
    state.draftDiscardOpen = false;
    renderView({ pageError });
    const active = expectDefined(
      container.querySelector<HTMLElement>("openclaw-factory-toast:not([hidden])"),
      "openclaw-factory-toast:not([hidden])",
    );
    flush();
    expect(active?.querySelector('[role="alert"]')).toBeNull();
    // Recovery makes a subsequent identical failure a new visible outcome.
    renderView({ pageError: undefined });
    flush();
    expect(active?.querySelector('[role="alert"]')).toBeNull();
    renderView({ pageError });
    await expectError(pageError);
  });

  it.each([
    { label: "id", failedId: "a", completedId: "z", completedSequence: 1 },
    {
      label: "legacy entry",
      failedId: "z",
      completedId: "a",
      completedSequence: undefined,
    },
  ])(
    "does not show an obsolete same-time failure after completion ordered by $label",
    ({ failedId, completedId, completedSequence }) => {
      const { state, container, renderView } = createFactoryView();
      state.cards = [
        createFactoryCard({
          status: "blocked",
          runId: "current-run",
          metadata: {
            notifications: [
              {
                id: failedId,
                kind: "failed",
                createdAt: 2,
                sequence: 1,
                runId: "current-run",
                message: "Obsolete run failure.",
              },
              {
                id: completedId,
                kind: "completed",
                createdAt: 2,
                sequence: completedSequence,
                runId: "current-run",
                message: "Run completed.",
              },
            ],
          },
        }),
      ];
      renderView();
      expect(container.querySelector(".factory-card__alert")).toBeNull();
      expect(container.textContent).not.toContain("Obsolete run failure.");
    },
  );

  it("preserves full diagnostic text in the list card's accessible description", () => {
    const sentinel = "SYNTHETIC_PRIVATE_OUTPUT";
    vi.mocked(factoryTestHost().host.redact).mockImplementation((text) =>
      text.replaceAll(sentinel, "[redacted]"),
    );
    const { state, container, renderView } = createFactoryView();
    state.viewMode = "list";
    state.cards = [
      createFactoryCard({
        id: "card-boundary",
        title: "Boundary badge",
        metadata: {
          diagnostics: [
            {
              kind: "orphaned_session",
              severity: "error",
              title: `${"x".repeat(158)}🚀tail ${sentinel}`,
              detail: `Boundary detail. ${sentinel}`,
              firstSeenAt: 1,
              lastSeenAt: 1,
              count: 1,
              actions: [],
            },
            {
              kind: "missing_proof",
              severity: "warning",
              title: "Release verification",
              detail: "The supporting evidence is still missing.",
              firstSeenAt: 1,
              lastSeenAt: 1,
              count: 1,
              actions: [],
            },
          ],
        },
      }),
    ];
    renderView();
    expect(container.querySelector(".factory-card__alert--error")?.textContent?.trim()).toBe(
      `${"x".repeat(158)}🚀tail [redacted]`,
    );
    expect(container.querySelector(".factory-card__alert")?.getAttribute("title")).toContain(
      `${"x".repeat(158)}🚀tail`,
    );
    const card = expectDefined(
      container.querySelector<HTMLElement>(".factory-card"),
      ".factory-card",
    );
    const descriptionId = expectDefined(
      card.getAttribute("aria-describedby"),
      "alert description ID",
    );
    const description = expectDefined(document.getElementById(descriptionId), "alert description");
    expect(description.textContent).toContain(`${"x".repeat(158)}🚀tail`);
    expect(description.textContent).toContain("Boundary detail.");
    expect(description.textContent).toContain("Release verification");
    expect(description.textContent).toContain("The supporting evidence is still missing.");
    expect(description.textContent).toContain("Boundary detail. [redacted]");
    expect(description.textContent).not.toContain(sentinel);
    expect(container.querySelector(".factory-card__alert")?.getAttribute("title")).not.toContain(
      sentinel,
    );
  });

  it("does not render Invalid Date for Date-invalid card timestamps", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      createFactoryCard({
        title: "Bad timestamp card",
        updatedAt: 8_640_000_000_000_001,
        events: [{ id: "event-1", kind: "edited", at: 8_640_000_000_000_001 }],
        metadata: {
          attempts: [
            {
              id: "attempt-1",
              status: "failed",
              startedAt: 8_640_000_000_000_001,
              endedAt: 8_640_000_000_000_001,
              error: "Attempt evidence survives invalid dates",
            },
          ],
          proof: [
            {
              id: "proof-1",
              status: "passed",
              createdAt: 8_640_000_000_000_001,
              label: "Proof evidence survives invalid dates",
            },
          ],
        },
      }),
    ];
    renderView();
    expect(container.textContent).toContain("Bad timestamp card");
    expect(container.querySelector(".factory-card__updated")).toBeNull();
    expect(container.textContent).not.toContain("Invalid Date");
    requireButton(openCardMenu(container), "View details").click();
    renderView();
    buttonByText(container.querySelector('[role="tablist"]')!, "Details")!.click();
    renderView();
    const details = expectDefined(
      container.querySelector<HTMLElement>("#factory-detail-panel-details"),
      "#factory-detail-panel-details",
    );
    expect(details.textContent).toContain("Attempt evidence survives invalid dates");
    expect(details.textContent).toContain("Proof evidence survives invalid dates");
    expect(details.textContent).not.toContain("Invalid Date");
  });

  it("opens board card details without hijacking action buttons", async () => {
    const onOpenSession = vi.fn();
    const { state, container, renderView } = createFactoryView({
      sessions: [
        {
          key: "agent:main:dashboard:1",
          kind: "direct",
          displayName: "Dashboard session",
          updatedAt: 2,
          hasActiveRun: true,
          status: "running",
        },
      ],
      onOpenSession,
    });
    state.viewMode = "board";
    state.cards = [
      createFactoryCard({
        title: "Inspect a running task",
        status: "running",
        sessionKey: "agent:main:dashboard:1",
      }),
    ];
    renderView();
    const card = expectDefined(
      container.querySelector<HTMLElement>(".factory-card"),
      ".factory-card",
    );
    expect(card.getAttribute("aria-pressed")).toBeNull();
    expect(card.getAttribute("aria-haspopup")).toBe("dialog");
    requireButton(openCardMenu(card), "Session").click();
    expect(onOpenSession).toHaveBeenCalledWith({ sessionKey: "agent:main:dashboard:1" });
    expect(state.detailCardId).toBeNull();
    expect(container.querySelector(".factory-detail")).toBeNull();
    onOpenSession.mockClear();
    card.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    renderView();
    await waitForFast(() =>
      expect(container.querySelector(".factory-detail")?.textContent).toContain(
        "Inspect a running task",
      ),
    );
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  it("shows completed session identity without repeating a synthetic completion summary", () => {
    const onOpenSession = vi.fn();
    const sessionKey = "agent:main:completed-review";
    const { state, container, renderView } = createFactoryView({
      sessions: [
        {
          key: sessionKey,
          kind: "direct",
          displayName: "Release review",
          updatedAt: 2,
          status: "done",
          hasActiveRun: false,
        },
      ],
      onOpenSession,
    });
    state.cards = [createFactoryCard({ status: "done", sessionKey })];
    state.detailCardId = "card-1";
    renderView();
    for (const tab of ["Summary", "Session"]) {
      textButton(container.querySelector('[role="tablist"]')!, tab).click();
      renderView();
      const panel = expectDefined(
        container.querySelector<HTMLElement>(".factory-detail__tabpanel:not([hidden])"),
        ".factory-detail__tabpanel:not([hidden])",
      );
      expect(panel.querySelector(".factory-detail__session-name")?.textContent).toContain(
        "Release review",
      );
      expect(panel.querySelector(".factory-session-badge")?.textContent).toBe("Done");
      expect(panel.textContent).not.toContain("Run completed");
      requireButton(panel, "Session").click();
      expect(onOpenSession).toHaveBeenLastCalledWith({ sessionKey });
    }
  });

  it("keeps queued session context readable until an outside pointer dismisses it", async () => {
    const { state, container, renderView } = createFactoryView({
      sessions: [
        {
          key: "agent:main:queued",
          kind: "direct",
          updatedAt: 2,
          hasActiveRun: true,
          status: "queued",
        },
      ],
    });
    state.cards = [createFactoryCard({ status: "todo", sessionKey: "agent:main:queued" })];
    const addListener = vi.spyOn(document, "addEventListener");
    renderView();
    const status = expectDefined(
      container.querySelector<HTMLElement>("openclaw-factory-session-status"),
      "openclaw-factory-session-status",
    );
    expect(status.textContent).toContain("Queued");
    expect(container.querySelector(".factory-card__session-marker")).toBeNull();
    expect(
      container.querySelector(".factory-card__session-marker .session-run-spinner"),
    ).toBeNull();
    expect(container.querySelector(".factory-card__session-name")?.textContent?.trim()).toBe(
      "Session",
    );
    flush();
    const trigger = expectDefined(
      status.querySelector<HTMLButtonElement>(".factory-session-status__trigger"),
      ".factory-session-status__trigger",
    );
    const panel = expectDefined(
      status.querySelector<HTMLElement>(".factory-session-status__popover"),
      ".factory-session-status__popover",
    );
    if (typeof panel.showPopover !== "function") {
      Object.defineProperty(panel, "showPopover", { configurable: true, value: vi.fn() });
    }
    const removeListener = vi.spyOn(document, "removeEventListener");
    try {
      expect(addListener).not.toHaveBeenCalledWith("scroll", expect.any(Function), true);
      // Pointer activation focuses the button before its click opens the explanation.
      trigger.focus();
      trigger.click();
      expect(addListener).toHaveBeenCalledWith("scroll", expect.any(Function), true);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(state.detailCardId).toBeNull();
      panel.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
      expect(trigger.getAttribute("aria-expanded")).toBe("true");

      // A nonfocusable outside target must dismiss even if the trigger retains focus.
      container.dispatchEvent(new Event("pointerdown", { bubbles: true, composed: true }));
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(removeListener).toHaveBeenCalledWith("scroll", expect.any(Function), true);
      trigger.click();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      renderView();
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      trigger.click();
      state.cards = [];
      renderView();
      expect(status.isConnected).toBe(false);
      expect(removeListener).toHaveBeenCalledWith("pointerdown", expect.any(Function), true);
    } finally {
      addListener.mockRestore();
      removeListener.mockRestore();
    }
  });

  it("renders card event history", () => {
    const { state, container, renderView } = createFactoryView({
      onRequestUpdate: () => undefined,
    });
    state.cards = [
      createFactoryCard({
        title: "Tracked task",
        status: "review",
        updatedAt: 2,
        events: [
          { id: "event-1", kind: "moved", at: 1, fromStatus: "triage", toStatus: "backlog" },
          { id: "event-2", kind: "moved", at: 2, fromStatus: "backlog", toStatus: "todo" },
          { id: "event-3", kind: "moved", at: 3, fromStatus: "todo", toStatus: "scheduled" },
          { id: "event-4", kind: "moved", at: 4, fromStatus: "scheduled", toStatus: "ready" },
          { id: "event-5", kind: "moved", at: 5, fromStatus: "ready", toStatus: "running" },
          { id: "event-6", kind: "moved", at: 6, fromStatus: "running", toStatus: "review" },
          { id: "event-7", kind: "moved", at: 7, fromStatus: "review", toStatus: "done" },
        ],
      }),
    ];
    renderView();
    expect(container.querySelector(".factory-events")).toBeNull();
    requireButton(openCardMenu(container), "View details").click();
    renderView();
    expect(container.querySelector(".factory-detail")?.textContent).toContain("Moved to Done");
    expect(container.querySelector(".factory-detail")?.textContent).toContain("Moved to Backlog");
  });

  it("renders card metadata badges and hides archived cards", () => {
    const { state, container, renderView } = createFactoryView();
    state.cards = [
      createFactoryCard({
        title: "Metadata rich",
        metadata: {
          templateId: "plugin",
          attempts: [{ id: "run-1", status: "blocked", startedAt: 1, endedAt: 2 }],
          failureCount: 1,
          comments: [{ id: "comment-1", body: "Needs owner check", createdAt: 3 }],
          links: [{ id: "link-1", type: "relates_to", url: "https://example.com", createdAt: 4 }],
          workerProtocol: {
            state: "blocked",
            detail: "Worker asked for owner input.",
            updatedAt: 12,
          },
          automation: {
            tenant: "ops",
            boardId: "quality",
            skills: ["review", "test"],
            workspace: { kind: "worktree", path: "/tmp/factory", branch: "proof" },
            dispatchCount: 3,
            summary: "Ready for review.",
          },
          proof: Array.from({ length: 7 }, (_, index) => ({
            id: `proof-${index + 1}`,
            status: "passed",
            command: `pnpm test ${index + 1}`,
            url: `https://example.com/proof-${index + 1}`,
            createdAt: 5 + index,
          })),
          stale: { detectedAt: 6, reason: "No recent activity." },
        },
      }),
      createFactoryCard({
        id: "card-2",
        title: "Archived task",
        position: 2000,
        metadata: { archivedAt: 7 },
      }),
    ];
    renderView();
    expect(container.querySelector(".factory-card")?.textContent).not.toContain("Plugin");
    expect(
      container.querySelector('.factory-card__counts [aria-label="1 failed"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('.factory-card__counts [aria-label="1 comments"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('.factory-card__counts [aria-label="7 proof"]'),
    ).not.toBeNull();
    expect(container.querySelector(".factory-card__alert")?.textContent).toContain("Stale");
    expect(container.querySelector(".factory-card__alert")?.getAttribute("title")).toContain(
      "No recent activity.",
    );
    expect(container.textContent).not.toContain("Archived task");
    const archivedToggle = expectDefined(
      container.querySelector<HTMLInputElement>('.factory-filter-archived input[role="switch"]'),
      '.factory-filter-archived input[role="switch"]',
    );
    archivedToggle.checked = true;
    archivedToggle.dispatchEvent(new Event("change", { bubbles: true }));
    renderView();
    expect(container.textContent).toContain("Archived task");
    expect(archivedToggle.checked).toBe(true);
    requireButton(openCardMenu(container), "View details").click();
    renderView();
    expect(container.querySelector(".factory-detail")?.textContent).toContain("1 attempts");
    expect(container.querySelector(".factory-detail")?.textContent).toContain("1 links");
    expect(container.querySelector(".factory-detail")?.textContent).toContain("pnpm test 1");
    expect(container.querySelector(".factory-detail")?.textContent).toContain("pnpm test 7");
    expect(container.querySelector(".factory-detail")?.textContent).toContain(
      "https://example.com/proof-7",
    );
    expect(container.querySelector(".factory-detail")?.textContent).toContain("Worker protocol");
    expect(container.querySelector(".factory-detail")?.textContent).toContain(
      "Worker asked for owner input.",
    );
    expect(container.querySelector(".factory-detail")?.textContent).toContain("Card automation");
    expect(container.querySelector(".factory-detail")?.textContent).toContain("ops");
    expect(container.querySelector(".factory-detail")?.textContent).toContain("review, test");
    expect(container.querySelector(".factory-detail")?.textContent).toContain(
      "worktree · /tmp/factory · proof",
    );
  });

  it("keeps visible archived cards inspectable and restorable without move or drag controls", async () => {
    const archivedCard = createFactoryCard({
      title: "Archived historical task",
      metadata: { archivedAt: 10 },
    });
    const request = vi.fn();
    const { state, container, renderView } = createFactoryView({
      client: { request } as unknown as GatewayBrowserClient,
    });
    state.cards = [archivedCard];
    state.showArchived = true;
    renderView();
    const article = container.querySelector<HTMLElement>(".factory-card--archived");
    expect(article).not.toBeNull();
    expect(article?.getAttribute("draggable")).toBe("false");
    const menu = openCardMenu(expectDefined(article, "archived card"));
    expect(menu.querySelector(".factory-card__move-select")).toBeNull();
    expect(buttonByLabel(menu, "Restore from archive")).not.toBeNull();
    expect(
      article!.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(state.draggedCardId).toBeNull();
    state.draggedCardId = archivedCard.id;
    container
      .querySelector(".factory-column--running")
      ?.dispatchEvent(new Event("drop", { bubbles: true, cancelable: true }));
    expect(request).not.toHaveBeenCalled();
    state.draggedCardId = null;
    state.detailCardId = archivedCard.id;
    renderView();
    const drawer = container.querySelector<HTMLElement>(".factory-detail");
    expectDefined(
      drawer?.querySelector<HTMLElement>("factory-inline-text"),
      "factory-inline-text",
    );
    flush();
    expect(drawer?.textContent).toContain(archivedCard.title);
    expect(drawer?.querySelector(".factory-card__move-select")).toBeNull();
    expect(buttonByLabel(drawer!, "Restore from archive")).not.toBeNull();
    expect(request).not.toHaveBeenCalled();
  });

  it("shows stale lifecycle on executed linked cards", async () => {
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(60 * 60 * 1000);
    try {
      const { host, state } = createLoadedFactoryState();
      state.cards = [
        createFactoryCard({
          title: "Watch stale run",
          status: "running",
          execution: createFactoryExecution(),
        }),
      ];
      const { container, renderView } = createFactoryView(
        {
          sessions: [
            {
              key: "agent:main:dashboard:1",
              kind: "direct",
              displayName: "Dashboard session",
              updatedAt: 1,
              hasActiveRun: false,
              status: "running",
            },
          ],
        },
        host,
      );
      renderView();
      await vi.waitFor(() =>
        expect(
          container.querySelector(".factory-session-status__trigger")?.textContent,
        ).toContain("Stale"),
      );
      expect(container.querySelector(".factory-session-status__detail")?.textContent).toContain(
        "No recent session activity",
      );
      expect(container.querySelector(".factory-card__session-marker")).toBeNull();
      expect(container.textContent).not.toContain("codex autonomous");
      expect(container.querySelector(".factory-live")).toBeNull();
      expect(container.querySelector('button[aria-label="Stop session"]')).toBeNull();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("preserves the authoritative top-level session when editing a Factory card", async () => {
    const sessionKey = "agent:main:top-level-linked-session";
    const card = createFactoryCard({
      title: "Keep my linked session",
      sessionKey,
      execution: createFactoryExecution({ sessionKey: "agent:main:execution-linked-session" }),
    });
    const request = vi.fn(async () => ({
      card: { ...card, title: "Renamed without unlinking", updatedAt: 2 },
    }));
    const { state, container, renderView } = createFactoryView({
      client: { request } as unknown as GatewayBrowserClient,
      onRequestUpdate: () => undefined,
      sessions: [
        {
          key: sessionKey,
          kind: "direct",
          displayName: "Active linked session",
          updatedAt: 1,
          status: "running",
        },
      ],
    });
    state.cards = [card];
    state.detailCardId = card.id;
    renderView();
    const editButton = buttonByLabel(container, "Edit ticket");
    expect(editButton).not.toBeNull();
    editButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    renderView();
    expect(state.draftSessionKey).toBe(sessionKey);
    expect(sessionPicker(container).value).toBe(sessionKey);
    const title = container.querySelector<HTMLInputElement>(".factory-draft__title");
    expect(title).not.toBeNull();
    title!.value = "Renamed without unlinking";
    title!.dispatchEvent(new InputEvent("input", { bubbles: true }));
    container
      .querySelector<HTMLFormElement>(".factory-draft")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    expect(request).toHaveBeenCalledWith("factory.cards.update", {
      id: card.id,
      expectedUpdatedAt: card.updatedAt,
      patch: { title: "Renamed without unlinking" },
    });
    expect(state.cards[0]?.execution?.sessionKey).toBe("agent:main:execution-linked-session");
    renderView();
    state.detailTab = "session";
    renderView();
    expect(container.querySelector("[data-test-session-summary]")).not.toBeNull();
  });

  it("preserves explicit archive visibility (success=true, showArchived=false)", async () => {
    const card = createFactoryCard({ title: "Archive from drawer", notes: "", labels: [] });
    const client = createFactoryTestClient(() => {
      return { card: { ...card, metadata: { ...card.metadata, archivedAt: 2 } } };
    });
    const { state, container, renderView } = createFactoryView({
      client,
      onRequestUpdate: () => renderView(),
    });
    state.cards = [card];
    state.detailCardId = card.id;
    state.showArchived = false;
    renderView();
    requireButton(container.querySelector(".factory-detail__menu")!, "Archive card").click();
    await waitForFast(() => expect(state.busyCardIds.size).toBe(0));
    expect(client.request).toHaveBeenCalledWith("factory.cards.archive", {
      id: card.id,
      archived: true,
    });
    expect(container.querySelector(".factory-detail")).toBeNull();
  });

  it.each(["open", "deferred"] as const)(
    "hides delivery status and skips its request for %s tickets without evidence",
    async (status) => {
      const card = createFactoryCard({ status, metadata: { delivery: { status: "absent" } } });
      const client = createFactoryTestClient({});
      const { state, container, renderView } = createFactoryView({ client });
      state.cards = [card];
      state.detailCardId = card.id;
      renderView();
      await Promise.resolve();

      expect(container.querySelector('[aria-label="Delivery status"]')).toBeNull();
      expect(client.request).not.toHaveBeenCalledWith("factory.cards.deliveryStatus", { id: card.id });
    },
  );

  it.each(["in_progress", "in_review", "ready_to_integrate"] as const)(
    "keeps delivery status and loads it for %s tickets",
    async (status) => {
      const card = createFactoryCard({ status });
      const client = createFactoryTestClient((method) => {
        if (method === "factory.cards.deliveryStatus") {
          return { headSha: "a".repeat(40), blockers: [], diagnostics: [], legacy: false };
        }
        return undefined;
      });
      const { state, container, renderView } = createFactoryView({ client });
      state.cards = [card];
      state.detailCardId = card.id;
      renderView();
      await waitForFast(() => {
        expect(client.request).toHaveBeenCalledWith("factory.cards.deliveryStatus", { id: card.id });
      });

      expect(container.querySelector('[aria-label="Delivery status"]')).not.toBeNull();
    },
  );

  it.each(["open", "deferred"] as const)(
    "keeps delivery history visible for %s tickets with evidence",
    async (status) => {
      const card = createFactoryCard({
        status,
        metadata: {
          delivery: {
            status: "valid",
            revision: "v1:evidence",
            repositoryId: "github.com/example/repo",
            targetBranch: "main",
            implementationSha: "a".repeat(40),
            primarySession: { sessionKey: "agent:worker:main", agentId: "worker" },
            checks: [],
          },
        },
      });
      const client = createFactoryTestClient((method) =>
        method === "factory.cards.deliveryStatus"
          ? { headSha: "a".repeat(40), blockers: [], diagnostics: [], legacy: false }
          : undefined,
      );
      const { state, container, renderView } = createFactoryView({ client });
      state.cards = [card];
      state.detailCardId = card.id;
      renderView();
      await waitForFast(() => {
        expect(client.request).toHaveBeenCalledWith("factory.cards.deliveryStatus", { id: card.id });
      });

      expect(container.querySelector('[aria-label="Delivery status"]')).not.toBeNull();
    },
  );

  it("reacts to delivery lifecycle visibility transitions without stale errors", async () => {
    const firstHead = "a".repeat(40);
    let deliveryReads = 0;
    const client = createFactoryTestClient((method) => {
      if (method !== "factory.cards.deliveryStatus") return undefined;
      deliveryReads += 1;
      if (deliveryReads === 1) throw new Error("missing worktree");
      return { headSha: firstHead, blockers: [], diagnostics: [], legacy: false };
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [createFactoryCard({ status: "open", metadata: { delivery: { status: "absent" } } })];
    state.detailCardId = "card-1";
    renderView();
    expect(deliveryReads).toBe(0);

    state.cards = [createFactoryCard({ status: "in_progress", updatedAt: 2 })];
    renderView();
    await waitForFast(() => expect(container.textContent).toContain("Delivery status unavailable: missing worktree"));

    state.cards = [createFactoryCard({
      status: "open",
      updatedAt: 3,
      metadata: { delivery: { status: "absent" } },
    })];
    renderView();
    expect(container.querySelector('[aria-label="Delivery status"]')).toBeNull();
    expect(deliveryReads).toBe(1);

    state.cards = [createFactoryCard({ status: "in_progress", updatedAt: 4 })];
    renderView();
    expect(container.textContent).not.toContain("missing worktree");
    await waitForFast(() => expect(deliveryReads).toBe(2));
    expect(container.querySelector('[aria-label="Delivery status"]')).not.toBeNull();
  });

  it("posts a human delivery review as an exact progress comment", async () => {
    const card = createFactoryCard({ status: "in_review", agentId: "worker" });
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.deliveryStatus") {
        return {
          headSha: "abcdef1234567890abcdef1234567890abcdef12",
          blockers: [],
          diagnostics: [],
          legacy: false,
        };
      }
      if (method === "factory.cards.get") return card;
      if (method === "factory.cards.comments") return [];
      return { added: true };
    });
    const { state, container, renderView } = createFactoryView({ client });
    state.cards = [card];
    state.detailCardId = card.id;
    state.deliveryPolicy = {
      status: "initialized",
      policy: {
        integrationMode: "direct_merge",
        targetBranch: "main",
        review: { required: true, reviewer: "human", independent: false },
        cleanup: { afterIntegration: "manual" },
        integration: { execution: "manual", trigger: "explicit" },
      },
    };
    renderView();
    const textarea = await waitForFast(() => {
      const value = container.querySelector<HTMLTextAreaElement>(".factory-delivery-card__review-text textarea");
      expect(value).not.toBeNull();
      return value!;
    });
    textarea.value = "Reviewed the regression tests";
    textarea.dispatchEvent(new InputEvent("input", { bubbles: true }));
    textarea.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    await waitForFast(() => {
      expect(client.request).toHaveBeenCalledWith("factory.cards.comment", {
        id: card.id,
        body: "PROGRESS: REVIEW: abcdef123456: OK: Reviewed the regression tests",
      });
    });
  });
});
