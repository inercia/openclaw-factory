import { describe, expect, it, vi } from "vitest";

import { linkKey, type LinkedSession } from "../../shared/session-link.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import { archiveClosedTicketSessions } from "./scheduler-session-archive.ts";

const NOW = 1_000_000;

function card(id: string, status = "closed"): PassCard {
  return { id, title: id, status, createdAt: 1 } as PassCard;
}

function linked(ticketId: string, overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key: `agent:main:factory:${ticketId}`,
    sessionId: `session-${ticketId}`,
    link: {
      schemaVersion: 1,
      workspaceId: "workspace",
      ticketId,
      launchSource: "manual",
      startedAt: "2026-12-01T00:00:00.000Z",
    },
    updatedAt: NOW - 120_000,
    ...overrides,
  };
}

function clientFor(options: {
  readonly issueStatus?: (ticketId: string) => string | Error;
  readonly sessions?: Record<string, unknown>;
} = {}) {
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === "factory.viewer.issues.read") {
      const status = options.issueStatus?.(String(params?.issueId)) ?? "closed";
      if (status instanceof Error) throw status;
      return { issue: { id: params?.issueId, status } };
    }
    if (method === "sessions.describe") {
      const key = String(params?.key);
      const session = Object.hasOwn(options.sessions ?? {}, key)
        ? options.sessions![key]
        : {
            key,
            sessionId: key.replace("agent:main:factory:", "session-"),
            lifecycleRevision: "revision-1",
            hasActiveRun: false,
            lastActivityAt: NOW - 120_000,
          };
      return { session };
    }
    if (method === "sessions.patch") return { ok: true };
    throw new Error(`unexpected request: ${method}`);
  });
  return request;
}

async function run(request: ReturnType<typeof clientFor>, options: {
  readonly cards?: readonly PassCard[];
  readonly links?: readonly LinkedSession[];
  readonly enabled?: boolean;
  readonly idleMs?: number;
} = {}) {
  const links = new Map((options.links ?? [linked("closed-manual")]).map((session) => [
    linkKey(session.link.workspaceId, session.link.ticketId, session.link.role ?? "primary"),
    session,
  ]));
  return archiveClosedTicketSessions({
    client: { request },
    workspaceId: "workspace",
    cards: options.cards ?? [card("closed-manual")],
    links,
    policy: { enabled: options.enabled ?? true, idleMs: options.idleMs ?? 60_000 },
    now: NOW,
  });
}

describe("archiveClosedTicketSessions", () => {
  it("archives manual and stale-token sessions for an authoritative closed ticket", async () => {
    const request = clientFor();
    const result = await run(request, {
      cards: [card("manual"), card("stale")],
      links: [
        linked("manual"),
        linked("stale", {
          link: {
            schemaVersion: 1,
            workspaceId: "workspace",
            ticketId: "stale",
            launchSource: "scheduler",
            schedulerToken: "old-scheduler-token",
            startedAt: "2026-12-01T00:00:00.000Z",
          },
        }),
      ],
    });

    expect(result).toEqual({ archived: 2, skipped: 0, failed: 0 });
    expect(request.mock.calls.filter(([method]) => method === "sessions.patch")).toEqual([
      ["sessions.patch", {
        key: "agent:main:factory:manual",
        expectedSessionId: "session-manual",
        expectedLifecycleRevision: "revision-1",
        archived: true,
      }],
      ["sessions.patch", {
        key: "agent:main:factory:stale",
        expectedSessionId: "session-stale",
        expectedLifecycleRevision: "revision-1",
        archived: true,
      }],
    ]);
  });

  it.each([
    ["the ticket is unfinished", { cards: [card("a", "in_progress")] }],
    ["the link is already archived", { links: [linked("a", { archived: true })] }],
    ["the session is active", {
      links: [linked("a", { hasActiveRun: true })],
      sessions: {
        "agent:main:factory:a": {
          key: "agent:main:factory:a",
          sessionId: "session-a",
          hasActiveRun: true,
          lastActivityAt: NOW - 120_000,
        },
      },
    }],
    ["the session has no identity", {
      links: [linked("a", { sessionId: undefined })],
      sessions: {
        "agent:main:factory:a": {
          key: "agent:main:factory:a",
          hasActiveRun: false,
          lastActivityAt: NOW - 120_000,
        },
      },
    }],
  ])("does not archive when %s", async (_label, overrides) => {
    const request = clientFor("sessions" in overrides ? { sessions: overrides.sessions } : {});
    const result = await run(request, {
      cards: [card("a")],
      ...overrides,
      links: overrides.links ?? [linked("a")],
    });
    expect(result.archived).toBe(0);
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });

  it("keeps active, unknown and recent authoritative session state", async () => {
    const active = linked("active");
    const unknown = linked("unknown");
    const recent = linked("recent");
    const request = clientFor({
      sessions: {
        [active.key]: { ...active, hasActiveRun: true, lastActivityAt: NOW - 120_000 },
        [unknown.key]: { ...unknown, lastActivityAt: NOW - 120_000 },
        [recent.key]: { ...recent, hasActiveRun: false, lastActivityAt: NOW - 10_000 },
      },
    });
    const result = await run(request, {
      cards: [card("active"), card("unknown"), card("recent")],
      links: [active, unknown, recent],
    });
    expect(result).toEqual({ archived: 0, skipped: 3, failed: 0 });
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });

  it("does nothing when archival is disabled", async () => {
    const request = clientFor();
    await expect(run(request, { enabled: false })).resolves.toEqual({
      archived: 0,
      skipped: 0,
      failed: 0,
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("reports an unavailable authoritative ticket read without patching", async () => {
    const request = clientFor({ issueStatus: () => new Error("store unavailable") });
    const result = await run(request);
    expect(result).toEqual({ archived: 0, skipped: 0, failed: 1 });
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });

  it("does not trust a closed snapshot when the authoritative ticket is unfinished", async () => {
    const request = clientFor({ issueStatus: () => "in_progress" });
    const result = await run(request);
    expect(result).toEqual({ archived: 0, skipped: 1, failed: 0 });
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });

  it("archives a no-checkout session only after authoritative closure", async () => {
    const session = linked("no-checkout", {
      link: {
        schemaVersion: 1,
        workspaceId: "workspace",
        ticketId: "no-checkout",
        launchSource: "scheduler",
        schedulerMode: "no-checkout",
        startedAt: "2026-12-01T00:00:00.000Z",
      },
    });
    const activeRead = clientFor({ issueStatus: () => "in_progress" });
    expect((await run(activeRead, {
      cards: [card("no-checkout", "in_progress")], links: [session],
    })).archived).toBe(0);

    const closedRead = clientFor({ issueStatus: () => "closed" });
    expect((await run(closedRead, {
      cards: [card("no-checkout", "closed")], links: [session],
    })).archived).toBe(1);
    expect(closedRead.mock.calls.some(([method]) => method === "sessions.patch")).toBe(true);
  });

  it("archives at the configured idle threshold", async () => {
    const session = linked("a");
    const request = clientFor({
      sessions: {
        [session.key]: {
          ...session,
          hasActiveRun: false,
          lastActivityAt: NOW - 60_000,
        },
      },
    });
    const result = await run(request, { cards: [card("a")], links: [session] });
    expect(result).toEqual({ archived: 1, skipped: 0, failed: 0 });
  });

  it("bounds one cleanup pass", async () => {
    const links = Array.from({ length: 51 }, (_, index) => linked(`closed-${index}`));
    const request = clientFor();
    const result = await run(request, {
      cards: links.map((session) => card(session.link.ticketId)),
      links,
    });
    expect(result.archived).toBe(50);
    expect(request.mock.calls.filter(([method]) => method === "factory.viewer.issues.read")).toHaveLength(50);
  });

  it("reports an unreadable authoritative session", async () => {
    const session = linked("a");
    const request = clientFor({ sessions: { [session.key]: "malformed" } });
    const result = await run(request, { cards: [card("a")], links: [session] });
    expect(result).toEqual({ archived: 0, skipped: 0, failed: 1 });
    expect(request.mock.calls.some(([method]) => method === "sessions.patch")).toBe(false);
  });
});
