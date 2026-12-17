import { describe, expect, it } from "vitest";

import type { ViewerRow, ViewerSnapshot } from "./types.ts";
import {
  FACTORY_STATUS_ORDER,
  UnmappedTicketError,
  WritesNotEnabledError,
  columnForStatus,
  priorityLabel,
  toBoardSummary,
  toBoards,
  toCard,
  toChildView,
  toCards,
  toListResult,
} from "./adapter.ts";

function row(id: string, overrides: Partial<ViewerRow> = {}): ViewerRow {
  return {
    id,
    title: `Ticket ${id}`,
    issueType: "task",
    status: "open",
    priority: 2,
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-11-16T10:00:00Z",
    updatedAt: "2026-11-17T10:00:00Z",
    ...overrides,
  };
}

function snapshot(overrides: Partial<ViewerSnapshot> = {}): ViewerSnapshot {
  return {
    schemaVersion: 1,
    workspaceId: "alpha",
    generation: 3,
    capturedAt: "2026-11-17T10:00:00Z",
    refreshedAt: "2026-11-17T10:00:00Z",
    health: "ok",
    boards: [
      {
        key: "board-a",
        epicId: "a0",
        columns: [
          { status: "open", issues: [row("a1"), row("a2", { status: "in_progress" })] },
          { status: "closed", issues: [row("a3", { status: "closed" })] },
        ],
      },
    ],
    unfiled: [row("u1")],
    diagnostics: [],
    ...overrides,
  };
}

describe("epic children", () => {
  it("names a child only when the presentation knows its state", () => {
    expect(
      toChildView({
        id: "ob-1.1",
        title: "Child",
        status: "in_progress",
        issueType: "bug",
        priority: 1,
      }),
    ).toEqual({
      id: "ob-1.1",
      title: "Child",
      status: "in_progress",
      issueType: "bug",
      priority: 1,
    });
    // Custom states survive as raw columns; invalid priorities still do not.
    expect(
      toChildView({ id: "x", title: "x", status: "weird", issueType: "task", priority: 2 }),
    ).toMatchObject({ status: "weird" });
    expect(
      toChildView({ id: "x", title: "x", status: "open", issueType: "task", priority: 9 }),
    ).toBeNull();
  });
});

describe("ticket to presentation mapping", () => {
  it("keeps every bd status as its own column", () => {
    for (const status of [
      "open",
      "in_progress",
      "in_review",
      "ready_to_integrate",
      "blocked",
      "deferred",
      "pinned",
      "hooked",
      "closed",
    ]) {
      expect(columnForStatus(status)).toBe(status);
    }
    expect(FACTORY_STATUS_ORDER).toHaveLength(9);
    for (const gone of ["ready", "running", "scheduled", "review", "done", "todo"]) {
      expect(columnForStatus(gone)).toBe(gone);
    }
  });

  it("refuses an empty status instead of inventing a column", () => {
    expect(() => columnForStatus(" ")).toThrowError(UnmappedTicketError);
  });

  it("maps numeric priority and keeps the native value", () => {
    expect([0, 1, 2, 3, 4].map(priorityLabel)).toEqual([
      "urgent",
      "high",
      "normal",
      "low",
      "low",
    ]);
    expect(() => priorityLabel(9)).toThrowError(UnmappedTicketError);
    expect(toCard(row("x", { priority: 1 }), 0).priorityValue).toBe(1);
  });

  it("keeps native fields the column vocabulary would lose", () => {
    const card = toCard(
      row("a9", {
        status: "hooked",
        issueType: "bug",
        assignee: "programador",
        parentId: "a0",
        labels: ["area:ui"],
        dependencyCount: 2,
        dependentCount: 1,
        commentCount: 4,
      }),
      7,
      "board-a",
    );

    expect(card.status).toBe("hooked");
    expect(card.agentId).toBe("programador");
    expect(card.labels).toEqual(["area:ui"]);
    expect(card.position).toBe(7);
    expect(card.createdAt).toBe(Date.parse("2026-11-16T10:00:00Z"));
    expect(card.updatedAt).toBe(Date.parse("2026-11-17T10:00:00Z"));
    expect(card.metadata?.tickets).toEqual({
      status: "hooked",
      type: "bug",
      parentId: "a0",
      boardId: "board-a",
      dependencyCount: 2,
      dependentCount: 1,
      commentCount: 4,
    });
  });

  it("keeps retained delivery evidence separate from an openable card session", () => {
    const card = toCard(row("linked", {
      delivery: {
        status: "valid",
        revision: "v1",
        primarySession: {
          sessionKey: "agent:programador:factory:linked",
          agentId: "programador",
        },
      },
    }), 0);

    expect(card.sessionKey).toBeUndefined();
    expect(card.metadata?.tickets?.sessionKey).toBeUndefined();
    expect(card.metadata?.delivery?.primarySession?.sessionKey)
      .toBe("agent:programador:factory:linked");
  });

  it("prefers the explicit row session key over delivery evidence", () => {
    const card = toCard(row("linked", {
      sessionKey: "agent:programador:explicit",
      delivery: {
        status: "valid",
        revision: "v1",
        primarySession: { sessionKey: "agent:programador:primary" },
      },
    }), 0);

    expect(card.sessionKey).toBe("agent:programador:explicit");
  });

  it("does not invent an agent for an unassigned ticket", () => {
    expect(toCard(row("u2"), 0).agentId).toBeUndefined();
  });

  it("counts boards from their columns without double counting", () => {
    const summary = toBoardSummary(snapshot().boards[0]!);
    expect(summary.id).toBe("board-a");
    expect(summary.total).toBe(3);
    expect(summary.active).toBe(2);
    expect(summary.archived).toBe(0);
    expect(summary.byStatus).toEqual({ open: 1, in_progress: 1, closed: 1 });
  });

  it("lists every card, including unfiled ones, with stable positions", () => {
    const cards = toCards(snapshot());
    expect(cards.map((card) => card.id)).toEqual(["a1", "a2", "a3", "u1"]);
    expect(cards.map((card) => card.position)).toEqual([0, 1, 2, 3]);
    expect(cards[3]?.metadata?.tickets?.boardId).toBeUndefined();
  });

  it("exposes an Unfiled board only when there is unfiled work", () => {
    expect(toBoards(snapshot()).map((board) => board.id)).toEqual(["board-a", "unfiled"]);
    expect(toBoards(snapshot({ unfiled: [] })).map((board) => board.id)).toEqual(["board-a"]);
  });

  it("serves the ported list payload from one snapshot", () => {
    const result = toListResult(snapshot());
    expect(result.cards).toHaveLength(4);
    expect(result.boards?.map((board) => board.id)).toEqual(["board-a", "unfiled"]);
    expect(result.statuses).toEqual([
      "open",
      "in_progress",
      "ready_to_integrate",
      "blocked",
      "deferred",
      "pinned",
      "hooked",
      "closed",
    ]);
    expect(result.generation).toBe(3);
    expect(result.nextCursor).toBeUndefined();
  });

  it("shows in review for enabled policy, or when existing cards still occupy it", () => {
    const enabled = snapshot({
      delivery: {
        status: "initialized",
        revision: "v1:test",
        policy: {
          integrationMode: "direct_merge",
          targetBranch: "main",
          review: { required: true, reviewer: "either", independent: false },
          cleanup: { afterIntegration: "manual" },
          integration: { execution: "manual", trigger: "explicit" },
        },
      },
    });
    expect(toListResult(enabled).statuses).toContain("in_review");
    const occupied = snapshot({
      unfiled: [row("review", { status: "in_review" })],
    });
    expect(toListResult(occupied).statuses).toContain("in_review");
  });

  it("preserves observed custom statuses in deterministic order before Closed", () => {
    const custom = snapshot({
      unfiled: [row("z", { status: "zeta" }), row("q", { status: "alpha" })],
    });
    const statuses = toListResult(custom).statuses;
    expect(statuses.slice(statuses.indexOf("hooked") + 1)).toEqual([
      "alpha",
      "zeta",
      "closed",
    ]);
  });

  it("carries the blocker-aware ready set only while the snapshot is fresh", () => {
    const explanation = {
      issueId: "a2",
      code: "deferred" as const,
      detail: "deferred until tomorrow",
    };
    const fresh = toListResult(snapshot({
      readyIds: ["a1"],
      readyExplanations: [explanation],
    }));
    expect(fresh.readyIds).toEqual(["a1"]);
    expect(fresh.readyExplanations).toEqual([explanation]);
    expect(fresh.readyError).toBeUndefined();

    const stale = toListResult(
      snapshot({
        health: "stale",
        readyIds: ["a1"],
        readyExplanations: [explanation],
      }),
    );
    expect(stale.readyIds).toBeUndefined();
    expect(stale.readyExplanations).toBeUndefined();
    expect(stale.readyError?.code).toBe("stale_snapshot");
  });

  it("carries a failed ready read as an explicit error, not an empty ready set", () => {
    const result = toListResult(
      snapshot({
        readyError: { code: "timeout", message: "bd ready timed out" },
      }),
    );
    expect(result.readyIds).toBeUndefined();
    expect(result.readyError).toEqual({ code: "timeout", message: "bd ready timed out" });
  });

  it("keeps a stale snapshot visible and exposes its refresh warning", () => {
    const result = toListResult(
      snapshot({
        health: "stale",
        lastError: {
          code: "timeout",
          message: "The Factory store read timed out; retrying…",
        },
      }),
    );

    expect(result.cards).not.toHaveLength(0);
    expect(result.partialError).toBe("The Factory store read timed out; retrying…");
    expect(result).toMatchObject({
      health: "stale",
      capturedAt: "2026-11-17T10:00:00Z",
      refreshedAt: "2026-11-17T10:00:00Z",
    });
  });

  it("carries cache freshness through the card list projection", () => {
    const result = toListResult(snapshot({
      source: "cache",
      health: "stale",
      ageMs: 95_000,
    }));

    expect(result).toMatchObject({ source: "cache", health: "stale", ageMs: 95_000 });
  });

  it("fails loudly when a write method is attempted", () => {
    const error = new WritesNotEnabledError("factory.cards.create");
    expect(error.code).toBe("WRITES_DISABLED");
    expect(error.message).toContain("factory.cards.create");
  });

  it("keeps hostile text as data, never as markup", () => {
    const payload = '<img src=x onerror="alert(1)">';
    const card = toCard(row("h1", { title: payload, labels: [payload] }), 0);
    expect(card.title).toBe(payload);
    expect(card.labels[0]).toBe(payload);
  });
});
