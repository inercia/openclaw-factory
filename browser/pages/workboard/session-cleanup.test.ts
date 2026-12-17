import { describe, expect, it, vi } from "vitest";

import type { LinkedSession } from "../../lib/factory/session-link.ts";
import {
  ticketResolutionFromError,
  ticketResolutionFromPayload,
  cleanupCapabilityError,
  decideSessionCleanup,
  planSessionCleanup,
  runSessionCleanup,
  type TicketResolution,
  type SessionCleanupItem,
  type SessionCleanupPlan,
} from "./session-cleanup.ts";

function session(overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key: "agent:writer:one",
    sessionId: "session-1",
    lifecycleRevision: "rev-1",
    hasActiveRun: false,
    link: {
      schemaVersion: 1,
      workspaceId: "alpha",
      ticketId: "ob-1",
      launchSource: "manual",
      startedAt: "2026-11-18T10:00:00Z",
    },
    ...overrides,
  };
}

function plan(
  items: SessionCleanupPlan["items"],
  unknownRows: SessionCleanupPlan["unknownRows"] = [],
): SessionCleanupPlan {
  return {
    workspaceId: "alpha",
    items,
    counts: {
      delete: items.filter((item) => item.action === "delete").length,
      archive: items.filter((item) => item.action === "archive").length,
      skip: items.filter((item) => item.action === "skip").length,
    },
    unknownRows,
  };
}

describe("session cleanup decisions", () => {
  it("deletes only when the ticket is resolved as gone", () => {
    expect(
      decideSessionCleanup({
        session: session(),
        ticket: { state: "gone" },
      }),
    ).toEqual({ action: "delete", reason: { code: "ticket-gone" } });
  });

  it("archives for every state of an existing ticket", () => {
    for (const status of [
      "closed",
      "done",
      "open",
      "in_progress",
      "blocked",
      "deferred",
      "pinned",
      "hooked",
    ]) {
      expect(
        decideSessionCleanup({
          session: session(),
          ticket: { state: "exists", status },
        }),
      ).toEqual({
        action: "archive",
        reason: { code: "ticket-exists", status },
      });
    }
  });

  it("skips an active run even when the ticket is gone", () => {
    expect(
      decideSessionCleanup({
        session: session({ hasActiveRun: true }),
        ticket: { state: "gone" },
      }),
    ).toEqual({ action: "skip", reason: { code: "active-run" } });
    expect(
      decideSessionCleanup({
        session: session({ hasActiveRun: undefined, status: "queued" }),
        ticket: { state: "gone" },
      }),
    ).toEqual({ action: "skip", reason: { code: "active-run" } });
  });

  it("skips an unknown run state instead of guessing it is quiet", () => {
    expect(
      decideSessionCleanup({
        session: session({ hasActiveRun: undefined, status: undefined }),
        ticket: { state: "exists", status: "open" },
      }),
    ).toEqual({ action: "skip", reason: { code: "run-unknown" } });
  });

  it("keeps an unreadable ticket unknown, never gone", () => {
    expect(
      decideSessionCleanup({
        session: session(),
        ticket: { state: "unknown", reason: "timeout" },
      }),
    ).toEqual({
      action: "skip",
      reason: { code: "ticket-unknown", detail: "timeout" },
    });
  });

  it("refuses to act without a session id", () => {
    expect(
      decideSessionCleanup({
        session: session({ sessionId: undefined }),
        ticket: { state: "gone" },
      }),
    ).toEqual({ action: "skip", reason: { code: "session-id-unknown" } });
  });

  it("does not archive an already archived session", () => {
    expect(
      decideSessionCleanup({
        session: session({ archived: true }),
        ticket: { state: "exists", status: "closed" },
      }),
    ).toEqual({ action: "skip", reason: { code: "already-archived" } });
  });
});

describe("session cleanup planning", () => {
  it("only considers links whose workspace is this board", async () => {
    const resolveTicket = vi.fn(async () => ({ state: "exists", status: "open" }) as TicketResolution);
    const result = await planSessionCleanup({
      workspaceId: "alpha",
      sessions: [
        session({ key: "mine" }),
        session({
          key: "other",
          link: { ...session().link, workspaceId: "beta" },
        }),
      ],
      resolveTicket,
    });
    expect(result.items.map((item) => item.key)).toEqual(["mine"]);
    expect(result.items[0]?.lifecycleRevision).toBe("rev-1");
    expect(resolveTicket).toHaveBeenCalledOnce();
  });

  it("resolves each ticket once and keeps the rest of the plan when one read fails", async () => {
    const resolveTicket = vi.fn(async (_workspaceId: string, ticketId: string) => {
      if (ticketId === "ob-broken") throw new Error("bd timed out");
      return { state: "gone" } as TicketResolution;
    });
    const result = await planSessionCleanup({
      workspaceId: "alpha",
      sessions: [
        session({ key: "one" }),
        session({ key: "two" }),
        session({
          key: "broken",
          link: { ...session().link, ticketId: "ob-broken" },
        }),
      ],
      resolveTicket,
    });
    expect(resolveTicket).toHaveBeenCalledTimes(2);
    expect(result.counts).toEqual({ delete: 2, archive: 0, skip: 1 });
    expect(result.items.find((item) => item.key === "broken")?.reason).toEqual({
      code: "ticket-unknown",
      detail: "bd timed out",
    });
  });

  it("keeps unclassified rows out of the actions and carries them to the outcome", async () => {
    const result = await planSessionCleanup({
      workspaceId: "alpha",
      sessions: [session()],
      unknownRows: [{ key: "compact", reason: "compact" }],
      resolveTicket: async () => ({ state: "exists", status: "open" }),
    });
    expect(result.items).toHaveLength(1);
    expect(result.unknownRows).toEqual([{ key: "compact", reason: "compact" }]);
  });
});

describe("session cleanup run", () => {
  it("counts each action and keeps going after a failure", async () => {
    const target = plan([
      {
        key: "gone-a",
        sessionId: "s-a",
        ticketId: "a",
        action: "delete",
        reason: { code: "ticket-gone" },
      },
      {
        key: "open-b",
        sessionId: "s-b",
        ticketId: "b",
        action: "archive",
        reason: { code: "ticket-exists", status: "open" },
      },
      {
        key: "busy-c",
        sessionId: "s-c",
        ticketId: "c",
        action: "skip",
        reason: { code: "active-run" },
      },
      {
        key: "gone-d",
        sessionId: "s-d",
        ticketId: "d",
        action: "delete",
        reason: { code: "ticket-gone" },
      },
    ]);
    const remove = vi.fn(async (item: SessionCleanupItem) => {
      if (item.key === "gone-d") throw new Error("the session changed");
      return { ok: true };
    });
    const archive = vi.fn(async () => ({ ok: true }));

    const result = await runSessionCleanup(target, { delete: remove, archive });
    expect(result).toMatchObject({ deleted: 1, archived: 1, skipped: 1 });
    expect(result.failed).toEqual([
      {
        key: "gone-d",
        ticketId: "d",
        action: "delete",
        reason: "the session changed",
      },
    ]);
    // Sequential and complete: a failure does not hide the rest.
    expect(remove).toHaveBeenCalledTimes(2);
    expect(archive).toHaveBeenCalledOnce();
  });

  it("does nothing, and says so, when every row is skipped", async () => {
    const remove = vi.fn();
    const archive = vi.fn();
    const result = await runSessionCleanup(
      plan([
        {
          key: "busy",
          sessionId: "s",
          ticketId: "a",
          action: "skip",
          reason: { code: "active-run" },
        },
      ]),
      { delete: remove, archive },
    );
    expect(result).toMatchObject({ deleted: 0, archived: 0, skipped: 1, failed: [] });
    expect(remove).not.toHaveBeenCalled();
    expect(archive).not.toHaveBeenCalled();
  });
});

describe("session cleanup capability", () => {
  const deletion = plan([
    {
      key: "gone",
      sessionId: "s",
      ticketId: "a",
      action: "delete",
      reason: { code: "ticket-gone" },
    },
  ]);
  const archival = plan([
    {
      key: "open",
      sessionId: "s",
      ticketId: "a",
      action: "archive",
      reason: { code: "ticket-exists", status: "open" },
    },
  ]);
  const skips = plan([
    {
      key: "busy",
      sessionId: "s",
      ticketId: "a",
      action: "skip",
      reason: { code: "active-run" },
    },
  ]);

  it("requires operator.admin for deletion", () => {
    expect(cleanupCapabilityError(deletion, { canWrite: true, canAdmin: false })).toBe("delete");
    expect(cleanupCapabilityError(deletion, { canWrite: false, canAdmin: true })).toBeNull();
  });

  it("requires operator.write for archiving", () => {
    expect(cleanupCapabilityError(archival, { canWrite: false, canAdmin: false })).toBe("archive");
    expect(cleanupCapabilityError(archival, { canWrite: true, canAdmin: false })).toBeNull();
  });

  it("asks for nothing when the plan only skips", () => {
    expect(cleanupCapabilityError(skips, { canWrite: false, canAdmin: false })).toBeNull();
  });
});

describe("ticket resolution", () => {
  it("reads an existing ticket and its status", () => {
    expect(
      ticketResolutionFromPayload({ issue: { id: "ob-1", status: "closed" } }),
    ).toEqual({ state: "exists", status: "closed" });
  });

  it("treats a payload without an issue as unknown, not gone", () => {
    expect(ticketResolutionFromPayload({})).toEqual({
      state: "unknown",
      reason: "the ticket read returned no issue",
    });
    expect(ticketResolutionFromPayload(null)).toEqual({
      state: "unknown",
      reason: "the ticket read returned no payload",
    });
  });

  it("distinguishes a not-found error from an unreadable ticket", () => {
    expect(
      ticketResolutionFromError(Object.assign(new Error("Issue not found"), { code: "NOT_FOUND" })),
    ).toEqual({ state: "gone" });
    expect(
      ticketResolutionFromError(
        Object.assign(new Error("denied"), { code: "REQUEST_ERROR", gatewayCode: "NOT_FOUND" }),
      ),
    ).toEqual({ state: "gone" });
    expect(
      ticketResolutionFromError(new Error("the store timed out")),
    ).toEqual({ state: "unknown", reason: "the store timed out" });
  });
});
