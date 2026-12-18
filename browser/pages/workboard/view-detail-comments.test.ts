import "../../test/dom.setup.ts";
import { flush } from "solid-js";
import { describe, expect, it } from "vitest";
import {
  createFactoryCard,
  createFactoryTestClient,
} from "../../lib/workboard/test/index-helpers.ts";
import { waitForFast } from "../../test/wait-for.ts";
import { buttonByText, createFactoryView } from "./view.test-support.ts";

/**
 * The drawer splits the ticket thread by the PROGRESS convention. Progress shows
 * marker comments as a table; Comments shows the untagged thread and the
 * composer. One comment belongs to exactly one tab.
 */
describe("ticket detail comments and progress tabs", () => {
  const detailIssue = {
    id: "card-1",
    title: "Open ticket",
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    description: "",
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    related: [],
  };

  /**
   * Newest first, as the read returns them: a marked answer, the current
   * blocked report with two marked lines, a stale blocked question, a report
   * with untagged continuation lines, and an ordinary comment.
   */
  const fixtureComments = [
    {
      id: "c-order",
      text: "PROGRESS: CONTROL: ORDER: id=8dd7f0a2-0bf0-4b22-9ad3-ae7d3f95f001 kind=start phase=open episode=open@r1 session=agent:main:card-1 from=open at=2026-01-01T06:00:00Z state=pending",
      createdAt: "2026-01-01T06:00:00Z",
      author: "factory",
    },
    {
      id: "c-answer",
      text: "PROGRESS: BLOCKED: ANSWER: 1: Use the staging token",
      createdAt: "2026-01-01T05:00:00Z",
      author: "agent",
    },
    {
      id: "c-current",
      text: "PROGRESS: BLOCKED: TEXT: Waiting on access PROGRESS: BLOCKED: QUESTION: Which token?",
      createdAt: "2026-01-01T04:00:00Z",
      author: "agent",
    },
    {
      id: "c-stale",
      text: "PROGRESS: BLOCKED: QUESTION: Old question?",
      createdAt: "2026-01-01T03:00:00Z",
      author: "agent",
    },
    {
      id: "c-continuation",
      text: "PROGRESS: TEXT: Built the parser\nwith extra notes",
      createdAt: "2026-01-01T02:00:00Z",
      author: "agent",
    },
    {
      id: "c-plain",
      text: "Just a normal comment",
      createdAt: "2026-01-01T01:00:00Z",
      author: "human",
    },
  ];

  function setup(options: {
    writable?: boolean;
    comments?: readonly unknown[];
    commentsError?: string;
    bodyError?: string;
    tab?: "activity" | "progress";
    live?: boolean;
    unblockResult?: unknown;
    closed?: boolean;
    notes?: string;
  } = {}) {
    const client = createFactoryTestClient((method) => {
      if (method === "factory.cards.get") {
        if (options.bodyError) throw new Error(options.bodyError);
        return { issue: options.notes ? { ...detailIssue, notes: options.notes } : detailIssue };
      }
      if (method === "factory.cards.comments") {
        if (options.commentsError) {
          return {
            comments: [],
            commentsError: { code: "READ_FAILED", message: options.commentsError },
          };
        }
        return { comments: options.comments ?? fixtureComments };
      }
      if (method === "factory.cards.unblock") {
        return options.unblockResult ?? { sessionKey: "agent:main:linked" };
      }
      if (method === "factory.cards.deliveryStatus") return {
        headSha: "a".repeat(40),
        integration: options.closed ? {
          mode: "direct_merge",
          state: "integrated",
          sourceSha: "a".repeat(40),
          resultingSha: "b".repeat(40),
          targetBranch: "main",
        } : undefined,
      };
      return {};
    });
    const view = createFactoryView({
      client,
      canWrite: options.writable ?? true,
      sessions: options.live === undefined
        ? []
        : [{
            key: "agent:main:linked",
            hasActiveRun: options.live,
            status: options.live ? "running" : "idle",
            pluginExtensions: [{
              pluginId: "factory",
              namespace: "ticket",
              value: {
                schemaVersion: 1,
                workspaceId: "alpha",
                ticketId: "card-1",
                launchSource: "manual",
                startedAt: "",
              },
            }],
          }],
      onRequestUpdate: () => undefined,
    });
    const card = createFactoryCard({
      id: "card-1",
      title: "Open ticket",
      notes: "",
      labels: [],
      ...(options.closed ? { status: "closed" as const } : {}),
      ...(options.live === undefined ? {} : { sessionKey: "agent:main:linked" }),
    });
    view.state.cards = [card];
    view.state.detailCardId = card.id;
    view.state.detailTab = options.tab ?? "activity";
    view.renderView();
    return { ...view, client };
  }

  function panelRows(container: HTMLElement, tab: "activity" | "progress"): HTMLTableRowElement[] {
    return Array.from(
      container.querySelectorAll<HTMLTableRowElement>(
        `#factory-detail-panel-${tab} .factory-detail__activity-table tbody tr`,
      ),
    );
  }

  function rowText(row: HTMLTableRowElement): string {
    return row.textContent ?? "";
  }

  function rowWith(rows: HTMLTableRowElement[], text: string): HTMLTableRowElement {
    const found = rows.find((row) => rowText(row).includes(text));
    if (!found) throw new Error(`missing row containing ${text}`);
    return found;
  }

  function openProgress(container: HTMLElement) {
    const tab = container.querySelector<HTMLButtonElement>("#factory-detail-tab-progress");
    if (!tab) throw new Error("progress tab");
    tab.click();
    flush();
  }

  it("renders final delivery evidence as a dedicated Progress event", async () => {
    const { container } = setup({
      tab: "progress",
      closed: true,
      comments: [{
        id: "delivery",
        author: "openclaw-integrator:worker:agent:worker:integration",
        text: "PROGRESS: DELIVERY: INTEGRATED: source=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: target=main@bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb: checks=npm test: limitations=none",
        createdAt: "2026-12-18T12:00:00Z",
      }],
    });
    await waitForFast(() => expect(container.textContent).toContain("Integrated"));
    expect(container.textContent).toContain("main@bbbbbbbb");
    expect(container.textContent).toContain("direct merge");
    expect(container.textContent).toContain("npm test");
    expect(container.textContent).toContain("Limitations");
  });

  it("labels historical delivery notes as a fallback", async () => {
    const { container } = setup({
      tab: "progress",
      closed: true,
      comments: [],
      notes: "DELIVERY: Integrated legacy-source into main",
    });
    await waitForFast(() => expect(container.textContent).toContain("Legacy note"));
    expect(container.textContent).toContain("Integrated legacy-source into main");
  });

  it("splits marker comments into Progress and untagged comments into Comments", async () => {
    const { container } = setup();
    expect(container.querySelector("#factory-detail-tab-activity")?.textContent).toBe("Comments");
    await waitForFast(() => expect(panelRows(container, "activity")).toHaveLength(1));
    const commentRows = panelRows(container, "activity");
    expect(rowText(commentRows[0]!)).toContain("Just a normal comment");
    expect(rowText(commentRows[0]!)).not.toContain("Built the parser");
    expect(container.querySelector(".factory-detail__comment-compose textarea")).not.toBeNull();

    openProgress(container);
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(4));
    const progressRows = panelRows(container, "progress");
    // Newest first, and the marker is stripped in presentation only.
    expect(Array.from(progressRows[0]!.querySelectorAll(".factory-detail__activity-body"), (body) => body.textContent))
      .toEqual(["Answer to question 1: Use the staging token", "Which token?"]);
    expect(rowText(progressRows[0]!)).not.toContain("PROGRESS:");
    const continuation = rowWith(progressRows, "Built the parser");
    expect(rowText(continuation)).toContain("with extra notes");
    expect(rowText(continuation)).not.toContain("PROGRESS:");
    // A marker comment never leaks into Comments, and vice versa.
    for (const row of progressRows) {
      expect(rowText(row)).not.toContain("Just a normal comment");
    }
    for (const row of commentRows) {
      expect(rowText(row)).not.toContain("Waiting on access");
    }
    for (const row of [...commentRows, ...progressRows]) {
      expect(rowText(row)).not.toContain("CONTROL: ORDER:");
    }
    const history = container.querySelector(".factory-dispatch-history");
    expect(history?.textContent).toContain("Dispatch history");
    expect(history?.textContent).toContain("Untrusted author");
    // Regular reports are green; blocked questions are red.
    expect(continuation.classList.contains("factory-detail__activity-row--progress")).toBe(true);
    expect(continuation.classList.contains("factory-detail__activity-row--blocked")).toBe(false);
    expect(
      rowWith(progressRows, "Waiting on access").classList.contains(
        "factory-detail__activity-row--blocked",
      ),
    ).toBe(true);
    expect(
      rowWith(progressRows, "Old question?").classList.contains(
        "factory-detail__activity-row--blocked",
      ),
    ).toBe(true);
  });

  it("uses the preceding report for numbered answers and omits ambiguous question context", async () => {
    const at = (id: string, hour: string, text: string) => ({
      id, createdAt: `2026-01-01T${hour}:00:00Z`, author: "agent", text,
    });
    const comments = [
      at("ambiguous-answer", "07", "PROGRESS: BLOCKED: ANSWER: 1: undecided"),
      at("latest-report", "07", "PROGRESS: BLOCKED: QUESTION: Which account?"),
      at("new-answer", "06", "PROGRESS: BLOCKED: ANSWER: 1: staging"),
      at("new-report", "05", "PROGRESS: BLOCKED: QUESTION: Which cluster?"),
      at("old-answer-2", "04", "PROGRESS: BLOCKED: ANSWER: 2: nightly"),
      at("old-answer-1", "03", "PROGRESS: BLOCKED: ANSWER: 1: yes"),
      at("old-report", "02", "PROGRESS: BLOCKED: QUESTION: Enable backups?\n" +
        "PROGRESS: BLOCKED: QUESTION: How often?"),
      at("orphan-answer", "01", "PROGRESS: BLOCKED: ANSWER: 2: unknown"),
    ];
    const { container } = setup({ comments, tab: "progress" });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(comments.length));
    const answerBodies = (label: string) => Array.from(
      rowWith(panelRows(container, "progress"), label).querySelectorAll(".factory-detail__activity-body"),
      (body) => body.textContent,
    );
    expect(answerBodies("Answer to question 1: yes")).toEqual(["Answer to question 1: yes", "Enable backups?"]);
    expect(answerBodies("Answer to question 2: nightly")).toEqual(["Answer to question 2: nightly", "How often?"]);
    expect(answerBodies("Answer to question 1: staging")).toEqual(["Answer to question 1: staging", "Which cluster?"]);
    expect(answerBodies("Answer to question 1: undecided")).toEqual(["Answer to question 1: undecided"]);
    expect(answerBodies("Answer to question 2: unknown")).toEqual(["Answer to question 2: unknown"]);
  });

  it("renders trusted dispatch orders as grouped, accessible Progress rows", async () => {
    const sent = "11111111-1111-4111-8111-111111111111";
    const pending = "22222222-2222-4222-8222-222222222222";
    const failed = "33333333-3333-4333-8333-333333333333";
    const contradictory = "44444444-4444-4444-8444-444444444444";
    const mixed = "55555555-5555-4555-8555-555555555555";
    const comments = [
      {
        id: "sent-outcome",
        text: `PROGRESS: CONTROL: ORDER: id=${sent} state=sent`,
        createdAt: "2026-01-01T11:05:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "mixed-report",
        text: `PROGRESS: TEXT: UI work continues\nPROGRESS: CONTROL: ORDER: id=${mixed} kind=action phase=in_progress episode=in_progress@r6 session=agent:programador:card-1 from=open at=2026-01-01T11:00:00Z state=pending`,
        createdAt: "2026-01-01T11:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "contradictory-failed",
        text: `PROGRESS: CONTROL: ORDER: id=${contradictory} state=failed reason=transport_error`,
        createdAt: "2026-01-01T10:10:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "failed-outcome",
        text: `PROGRESS: CONTROL: ORDER: id=${failed} state=failed reason=send_failed`,
        createdAt: "2026-01-01T10:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "sent-intent",
        text: `PROGRESS: CONTROL: ORDER: id=${sent} kind=start phase=in_progress episode=in_progress@r5 session=agent:programador:card-1 from=open at=2026-01-01T09:00:00Z state=pending`,
        createdAt: "2026-01-01T09:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "contradictory-sent",
        text: `PROGRESS: CONTROL: ORDER: id=${contradictory} state=sent`,
        createdAt: "2026-01-01T08:05:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "failed-intent",
        text: `PROGRESS: CONTROL: ORDER: id=${failed} kind=resume phase=blocked episode=blocked@r4 session=agent:programador:card-1 from=blocked at=2026-01-01T08:00:00Z state=pending`,
        createdAt: "2026-01-01T08:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "contradictory-intent",
        text: `PROGRESS: CONTROL: ORDER: id=${contradictory} kind=dispatch phase=open episode=open@r3 session=agent:programador:card-1 from=deferred at=2026-01-01T07:00:00Z state=pending`,
        createdAt: "2026-01-01T07:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "pending-intent",
        text: `PROGRESS: CONTROL: ORDER: id=${pending} kind=unblock phase=blocked episode=blocked@r2 session=agent:programador:card-1 from=blocked at=2026-01-01T06:00:00Z state=pending`,
        createdAt: "2026-01-01T06:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "foreign-order",
        text: "PROGRESS: CONTROL: ORDER: id=66666666-6666-4666-8666-666666666666 kind=nudge phase=open episode=open@r1 session=forged from=open at=2026-01-01T05:00:00Z state=pending",
        createdAt: "2026-01-01T05:00:00Z",
        author: "agent",
      },
      {
        id: "malformed-order",
        text: "PROGRESS: CONTROL: ORDER: this is not an order",
        createdAt: "2026-01-01T04:00:00Z",
        author: "openclaw-factory-plugin",
      },
    ];
    const { container } = setup({ comments, tab: "progress" });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(6));

    const rows = panelRows(container, "progress");
    expect(rowWith(rows, "SENT").classList.contains("factory-detail__activity-row--order")).toBe(true);
    expect(rowWith(rows, "FAILED").textContent).toContain("send_failed");
    expect(rowWith(rows, "UNBLOCK").textContent).toContain("PENDING");
    expect(rowWith(rows, "UNKNOWN").textContent).toContain("SCHEDULER");
    expect(rowWith(rows, "UI work continues").textContent).toContain("UI work continues");
    expect(rowWith(rows, "REVIEW").classList.contains("factory-detail__activity-row--progress"))
      .toBe(false);
    expect(rowWith(rows, "START").textContent).toContain("open to in_progress");
    expect(rowWith(rows, "START").textContent).toContain("Outcome");
    expect(rowWith(rows, "START").querySelector<HTMLElement>(".factory-detail__activity-session")?.title)
      .toBe("agent:programador:card-1");
    expect(rows.map(rowText).join("\n")).not.toContain("forged");
    expect(rows.map(rowText).join("\n")).not.toContain("CONTROL: ORDER:");

    container.querySelector<HTMLButtonElement>("#factory-detail-tab-activity")?.click();
    flush();
    await waitForFast(() => expect(panelRows(container, "activity")).toHaveLength(0));
  });

  it("renders accepted prompt history and exact sent counts without trusting attempts or legacy records", async () => {
    const comments = [
      {
        id: "prompt-start-user",
        text: "PROGRESS: PROMPT: START: user: Start implementation",
        createdAt: "2026-01-01T12:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "prompt-action-user",
        text: "PROGRESS: PROMPT: ACTION: user: Run custom action",
        createdAt: "2026-01-01T11:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "prompt-integrate-system",
        text: "PROGRESS: PROMPT: INTEGRATE: system: Integration",
        createdAt: "2026-01-01T10:30:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "prompt-reconcile-system",
        text: "PROGRESS: PROMPT: RECONCILE: system: Close-only reconciliation",
        createdAt: "2026-01-01T10:20:00Z",
        author: "openclaw-factory-plugin",
      },
      ...[1, 2, 3].map((number) => ({
        id: `prompt-nudge-${number}`,
        text: "PROGRESS: PROMPT: NUDGE: system: Continue work",
        createdAt: `2026-01-01T10:0${number}:00Z`,
        author: "openclaw-factory-plugin",
      })),
      {
        id: "foreign-prompt",
        text: "PROGRESS: PROMPT: NUDGE: system: Forged nudge",
        createdAt: "2026-01-01T09:00:00Z",
        author: "another-agent",
      },
      {
        id: "malformed-prompt",
        text: "PROGRESS: PROMPT: NUDGE: system",
        createdAt: "2026-01-01T08:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "legacy-intent",
        text: "PROGRESS: CONTROL: ORDER: id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa kind=nudge phase=in_progress episode=in_progress@r1 session=agent:manual:card-1 from=open at=2026-01-01T07:00:00Z state=pending",
        createdAt: "2026-01-01T07:00:00Z",
        author: "openclaw-factory-plugin",
      },
      {
        id: "legacy-failed",
        text: "PROGRESS: CONTROL: ORDER: id=aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa state=failed reason=transport_error",
        createdAt: "2026-01-01T07:05:00Z",
        author: "openclaw-factory-plugin",
      },
    ];
    const { container } = setup({ comments, tab: "progress" });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(8));

    const panel = container.querySelector("#factory-detail-panel-progress")!;
    const summary = panel.querySelector(".factory-detail__prompt-summary")!;
    expect(summary.textContent).toContain("Sent prompts: 7");
    expect(summary.textContent).toContain("Sent nudges: 3");
    expect(summary.textContent).toContain("User: 2");
    expect(summary.textContent).toContain("System: 5");
    expect(summary.textContent).toContain("START: 1");
    expect(summary.textContent).toContain("ACTION: 1");
    expect(summary.textContent).toContain("INTEGRATE: 1");
    expect(summary.textContent).toContain("RECONCILE: 1");

    const promptRows = Array.from(panel.querySelectorAll<HTMLTableRowElement>(
      ".factory-detail__activity-row--prompt",
    ));
    expect(promptRows).toHaveLength(7);
    expect(promptRows.map(rowText).join("\n")).toContain("ACTIONRun custom actionUser");
    expect(promptRows.map(rowText).join("\n")).toContain("STARTStart implementationUser");
    expect(promptRows.map(rowText).join("\n")).toContain("NUDGEContinue workSystem");
    expect(promptRows.map(rowText).join("\n")).toContain("INTEGRATEIntegrationSystem");
    expect(promptRows.map(rowText).join("\n")).toContain("RECONCILEClose-only reconciliationSystem");
    expect(panel.textContent).not.toContain("Forged nudge");
    expect(panel.textContent).not.toContain("PROGRESS: PROMPT:");
    const legacy = rowWith(panelRows(container, "progress"), "Legacy");
    expect(legacy.textContent).toContain("FAILED");
    expect(legacy.textContent).toContain("transport_error");
    expect(legacy.classList.contains("factory-detail__activity-row--order")).toBe(true);

    container.querySelector<HTMLButtonElement>("#factory-detail-tab-activity")?.click();
    flush();
    await waitForFast(() => expect(panelRows(container, "activity")).toHaveLength(0));
  });

  it("offers the answer form only for the current blocked report", async () => {
    const { container, client } = setup({
      tab: "progress",
      comments: fixtureComments.filter((comment) => comment.id !== "c-answer"),
    });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(3));
    const rows = panelRows(container, "progress");
    const current = rowWith(rows, "Waiting on access");
    const stale = rowWith(rows, "Old question?");
    expect(current.querySelectorAll("textarea")).toHaveLength(1);
    expect(stale.querySelectorAll("textarea")).toHaveLength(0);
    expect(stale.querySelectorAll("button")).toHaveLength(0);

    const answer = current.querySelector<HTMLTextAreaElement>("textarea");
    if (!answer) throw new Error("current report answer field");
    answer.value = "Use the read-only token";
    answer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    const submit = Array.from(current.querySelectorAll<HTMLButtonElement>("button")).find((button) =>
      button.textContent?.includes("Send answers and continue"),
    );
    if (!submit) throw new Error("submit answers");
    await waitForFast(() => expect(submit.disabled).toBe(false));
    submit.click();
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.unblock", {
        id: "card-1",
        reportId: "c-current",
        answers: [{ number: 1, text: "Use the read-only token" }],
      }),
    );
  });

  it("shows a stored answer on the current report without offering it again", async () => {
    const { container } = setup({ tab: "progress" });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(4));
    const current = rowWith(panelRows(container, "progress"), "Waiting on access");

    expect(current.textContent).toContain("Recorded answer:");
    expect(current.textContent).toContain("Use the staging token");
    expect(current.textContent).toContain("Every current question already has a recorded answer.");
    expect(current.querySelector("textarea")).toBeNull();
    expect(buttonByText(current, "Send answers and continue")).toBeNull();
  });

  it("renders one answer control per question in a one-line report", async () => {
    const comments = [
      {
        id: "new-progress",
        text: "PROGRESS: TEXT: Investigation continues",
        createdAt: "2026-01-01T06:00:00Z",
        author: "agent",
      },
      {
        id: "current-one-line",
        text: "PROGRESS: BLOCKED: TEXT: Need two choices" +
          " PROGRESS: BLOCKED: QUESTION: Which cluster?" +
          " PROGRESS: BLOCKED: QUESTION: Which namespace?",
        createdAt: "2026-01-01T05:00:00Z",
        author: "agent",
      },
      {
        id: "stale-one-line",
        text: "PROGRESS: BLOCKED: TEXT: Old blocker PROGRESS: BLOCKED: QUESTION: Obsolete?",
        createdAt: "2026-01-01T04:00:00Z",
        author: "agent",
      },
    ];
    const { container } = setup({ comments, tab: "progress" });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(3));
    const current = rowWith(panelRows(container, "progress"), "Need two choices");
    expect(current.querySelectorAll("textarea")).toHaveLength(2);
    expect(buttonByText(current, "Send answers and continue")).not.toBeNull();
    expect(rowWith(panelRows(container, "progress"), "Old blocker").querySelector("textarea"))
      .toBeNull();
  });

  it("does not render answer controls for an empty one-line question", async () => {
    const { container } = setup({
      tab: "progress",
      comments: [{
        id: "empty-question",
        text: "PROGRESS: BLOCKED: TEXT: Still investigating" +
          " PROGRESS: BLOCKED: QUESTION:   ",
        createdAt: "2026-01-01T05:00:00Z",
        author: "agent",
      }],
    });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(1));
    const row = panelRows(container, "progress")[0]!;
    expect(row.textContent).toContain("Still investigating");
    expect(row.querySelector("textarea")).toBeNull();
    expect(buttonByText(row, "Send answers and continue")).toBeNull();
  });

  it("blocks answer submission while the linked agent is responding", async () => {
    const { container, client, renderView, state } = setup({
      tab: "progress",
      live: true,
      comments: fixtureComments.filter((comment) => comment.id !== "c-answer"),
    });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(3));
    const current = rowWith(panelRows(container, "progress"), "Waiting on access");
    const answer = current.querySelector<HTMLTextAreaElement>("textarea")!;
    answer.value = "Keep this draft";
    answer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();

    const submit = buttonByText(current, "Waiting for active session…")!;
    expect(submit.disabled).toBe(true);
    expect(submit.title).toBe("The agent is still responding in this ticket’s session.");
    expect(submit.getAttribute("aria-describedby")).toBe("factory-detail-answer-live");
    expect(submit.textContent).toBe("Waiting for active session…");
    const wait = current.querySelector("#factory-detail-answer-live");
    expect(wait?.getAttribute("role")).toBe("status");
    expect(wait?.classList.contains("sr-only")).toBe(false);
    expect(wait?.textContent).toContain("draft is kept here");
    expect(wait?.textContent).toContain("then retry with this button");

    submit.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await Promise.resolve();
    expect(client.request).not.toHaveBeenCalledWith("factory.cards.unblock", expect.anything());
    expect(answer.value).toBe("Keep this draft");

    renderView({
      sessions: [{
        key: "agent:main:linked",
        hasActiveRun: false,
        status: "idle",
        pluginExtensions: [{
          pluginId: "factory",
          namespace: "ticket",
          value: {
            schemaVersion: 1,
            workspaceId: "alpha",
            ticketId: "card-1",
            launchSource: "manual",
            startedAt: "",
          },
        }],
      }],
    });
    flush();
    const refreshed = rowWith(panelRows(container, "progress"), "Waiting on access");
    const retry = buttonByText(refreshed, "Send answers and continue")!;
    expect(retry).not.toBeNull();
    expect(retry.disabled).toBe(false);
    expect(refreshed.querySelector<HTMLTextAreaElement>("textarea")?.value).toBe("Keep this draft");
    retry.click();
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.unblock", expect.anything()),
    );
    expect(client.request).toHaveBeenCalledWith("factory.cards.unblock", expect.objectContaining({
      id: "card-1",
      answers: [{ number: 1, text: "Keep this draft" }],
    }));
    expect(state.error).toBeNull();
  });

  it("keeps the draft and explains an uncertain blocked-answer resume", async () => {
    const { container, client } = setup({
      tab: "progress",
      comments: fixtureComments.filter((comment) => comment.id !== "c-answer"),
      unblockResult: {
        phaseDispatch: {
          state: "partial",
          reason: "The session accepted the prompt, but its receipt could not be reconciled.",
        },
      },
    });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(3));
    const current = rowWith(panelRows(container, "progress"), "Waiting on access");
    const answer = current.querySelector<HTMLTextAreaElement>("textarea")!;
    answer.value = "Retain on uncertain resume";
    answer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();

    buttonByText(current, "Send answers and continue")!.click();
    await waitForFast(() => expect(current.querySelector('[role="alert"]')).not.toBeNull());
    expect(current.querySelector('[role="alert"]')?.textContent).toContain(
      "continuing the session could not be confirmed",
    );
    expect(current.querySelector('[role="alert"]')?.textContent).toContain(
      "receipt could not be reconciled",
    );
    expect(answer.value).toBe("Retain on uncertain resume");
    expect(client.request.mock.calls.filter(([method]) => method === "factory.cards.unblock")).toHaveLength(1);
    expect(client.request).toHaveBeenCalledWith("factory.cards.unblock", {
      id: "card-1",
      reportId: "c-current",
      answers: [{ number: 1, text: "Retain on uncertain resume" }],
    });
  });

  it("routes a missing retained session failure to ticket-scoped recovery", async () => {
    const { container, state } = setup({
      tab: "progress",
      comments: fixtureComments.filter((comment) => comment.id !== "c-answer"),
      unblockResult: {
        phaseDispatch: {
          state: "failed",
          code: "SESSION_MISSING",
          reason: "The retained primary session is missing; the answer remains recorded for recovery.",
        },
      },
    });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(3));
    const current = rowWith(panelRows(container, "progress"), "Waiting on access");
    const answer = current.querySelector<HTMLTextAreaElement>("textarea")!;
    answer.value = "Keep the submitted scope";
    answer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();

    buttonByText(current, "Send answers and continue")!.click();
    await waitForFast(() => expect(current.querySelector('[role="alert"]')).not.toBeNull());
    expect(current.querySelector('[role="alert"]')?.textContent).toContain("No replacement session was created");
    expect(buttonByText(current, "Send answers and continue")?.disabled).toBe(true);
    buttonByText(current, "Review session recovery")!.click();
    flush();
    expect(state.detailTab).toBe("overview");
    expect(answer.value).toBe("Keep the submitted scope");
  });

  it("adds a custom comment from the Comments composer", async () => {
    const { container, client } = setup();
    await waitForFast(() => expect(panelRows(container, "activity")).toHaveLength(1));
    const composer = container.querySelector<HTMLTextAreaElement>(
      ".factory-detail__comment-compose textarea",
    );
    if (!composer) throw new Error("comment composer");
    composer.value = "A custom note";
    composer.dispatchEvent(new InputEvent("input", { bubbles: true }));
    flush();
    const add = buttonByText(
      container.querySelector(".factory-detail__comment-compose")!,
      "Comment",
    );
    if (!add) throw new Error("add comment button");
    await waitForFast(() => expect(add.disabled).toBe(false));
    add.click();
    await waitForFast(() =>
      expect(client.request).toHaveBeenCalledWith("factory.cards.comment", {
        id: "card-1",
        body: "A custom note",
      }),
    );
  });

  it("hides the composer and the answer form when writes are disabled", async () => {
    const { container } = setup({
      tab: "progress",
      writable: false,
      comments: fixtureComments.filter((comment) => comment.id !== "c-answer"),
    });
    await waitForFast(() => expect(panelRows(container, "progress")).toHaveLength(3));
    expect(container.querySelector("#factory-detail-panel-progress textarea")).toBeNull();
    expect(
      rowWith(panelRows(container, "progress"), "Waiting on access").textContent,
    ).toContain("Writes are disabled");
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-activity")?.click();
    flush();
    const comments = container.querySelector("#factory-detail-panel-activity");
    expect(comments?.querySelector(".factory-detail__comment-compose")).toBeNull();
    expect(comments?.textContent).toContain("Just a normal comment");
  });

  it("shows an empty state in each tab when the thread has nothing for it", async () => {
    const { container } = setup({ comments: [], tab: "progress" });
    await waitForFast(() =>
      expect(container.querySelector("#factory-detail-panel-progress")?.textContent).toContain(
        "No progress reports yet.",
      ),
    );
    expect(panelRows(container, "progress")).toHaveLength(0);
    container.querySelector<HTMLButtonElement>("#factory-detail-tab-activity")?.click();
    flush();
    expect(container.querySelector("#factory-detail-panel-activity")?.textContent).toContain(
      "No comments yet.",
    );
    expect(panelRows(container, "activity")).toHaveLength(0);
    expect(container.textContent).not.toContain("The ticket comments could not be read.");
    expect(container.textContent).not.toContain("The ticket body could not be loaded.");
  });

  it("reports a failed comment read in Activity without claiming there are none", async () => {
    const { container } = setup({ commentsError: "The store refused" });
    await waitForFast(() =>
      expect(container.querySelector("#factory-detail-panel-activity")?.textContent).toContain(
        "The ticket comments could not be read.",
      ),
    );
    const panel = container.querySelector("#factory-detail-panel-activity")!;
    expect(panel.textContent).not.toContain("The ticket body could not be loaded.");
    expect(panel.textContent).not.toContain("No comments yet.");
    expect(buttonByText(panel, "Retry")).not.toBeNull();
  });

  it("reports a failed comment read in Progress without claiming there are no reports", async () => {
    const { container } = setup({ commentsError: "The store refused", tab: "progress" });
    await waitForFast(() =>
      expect(container.querySelector("#factory-detail-panel-progress")?.textContent).toContain(
        "The ticket comments could not be read.",
      ),
    );
    const panel = container.querySelector("#factory-detail-panel-progress")!;
    expect(panel.textContent).not.toContain("No progress reports yet.");
    expect(panel.textContent).not.toContain("The ticket body could not be loaded.");
    expect(buttonByText(panel, "Retry")).not.toBeNull();
  });

  it("reports a failed body read without claiming the thread is empty", async () => {
    const { container } = setup({ bodyError: "The store timed out", tab: "progress" });
    await waitForFast(() =>
      expect(container.querySelector(".factory-detail")?.textContent).toContain(
        "The ticket body could not be loaded.",
      ),
    );
    expect(container.querySelector(".factory-detail")?.textContent).not.toContain(
      "The ticket comments could not be read.",
    );
    const overview = container.querySelector("#factory-detail-panel-overview")!;
    expect(overview.textContent?.match(/The ticket body could not be loaded\./g)).toHaveLength(1);
    expect(Array.from(overview.querySelectorAll("button")).filter((button) =>
      button.textContent?.trim() === "Retry")).toHaveLength(1);
  });
});
