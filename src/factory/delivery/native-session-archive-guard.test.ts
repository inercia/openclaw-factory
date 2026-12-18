import { describe, expect, it, vi } from "vitest";
import type { LinkedSession } from "../../shared/session-link.ts";
import {
  guardFactoryNativeSessionArchive,
  nativeArchiveTargetKeys,
  type FactoryArchiveGuardDependencies,
} from "./native-session-archive-guard.ts";

const now = 1_800_000_000_000;

function linked(key: string, ticketId: string, overrides: Partial<LinkedSession> = {}): LinkedSession {
  return {
    key,
    sessionId: `session:${key}`,
    link: {
      schemaVersion: 1,
      workspaceId: "alpha",
      ticketId,
      role: "primary",
      startedAt: new Date(now - 10_000).toISOString(),
    },
    hasActiveRun: false,
    lastActivityAt: now - 120_000,
    updatedAt: now - 120_000,
    ...overrides,
  };
}

function dependencies(input: {
  readonly links?: readonly LinkedSession[];
  readonly ticketStatus?: string | "missing" | "error";
  readonly readLinksError?: Error;
  readonly idleMs?: number;
  readonly recordBlockReason?: FactoryArchiveGuardDependencies["recordBlockReason"];
} = {}): FactoryArchiveGuardDependencies {
  return {
    readLinks: async () => {
      if (input.readLinksError) throw input.readLinksError;
      const links = input.links ?? [linked("agent:main:factory:primary", "ob-1")];
      return new Map(links.map((session) => [`${session.link.workspaceId}:${session.link.ticketId}:${session.link.role ?? "primary"}`, session]));
    },
    readTicket: async (_workspaceId, ticketId) => {
      if (input.ticketStatus === "error") throw new Error(`read failed for ${ticketId}`);
      if (input.ticketStatus === "missing") return { status: "missing" };
      return { status: "found", ticketStatus: input.ticketStatus ?? "closed" };
    },
    readIdleMs: async () => input.idleMs ?? 60_000,
    now: () => now,
    ...(input.recordBlockReason ? { recordBlockReason: input.recordBlockReason } : {}),
  };
}

const archive = (sessionKey: string) => ({
  toolName: "sessions",
  params: { action: "patch", sessionKey, archived: true },
});

describe("native Factory session archive guard", () => {
  it("blocks a Factory primary while its ticket is open", async () => {
    const result = await guardFactoryNativeSessionArchive(
      archive("agent:main:factory:primary"),
      {},
      dependencies({ ticketStatus: "open" }),
    );

    expect(result).toMatchObject({ block: true });
    expect(result?.blockReason).toContain("ticket ob-1 is still open");
  });

  it("allows a closed ticket once its session is idle", async () => {
    await expect(guardFactoryNativeSessionArchive(
      archive("agent:main:factory:primary"),
      {},
      dependencies(),
    )).resolves.toBeUndefined();
  });

  it("allows an absent ticket once its linked session is idle", async () => {
    await expect(guardFactoryNativeSessionArchive(
      archive("agent:main:factory:primary"),
      {},
      dependencies({ ticketStatus: "missing" }),
    )).resolves.toBeUndefined();
  });

  it("allows an already archived role session as an idempotent no-op", async () => {
    await expect(guardFactoryNativeSessionArchive(
      archive("agent:main:factory:reviewer"),
      {},
      dependencies({
        links: [linked("agent:main:factory:reviewer", "ob-1", {
          archived: true,
          link: {
            schemaVersion: 1,
            workspaceId: "alpha",
            ticketId: "ob-1",
            role: "reviewer",
            startedAt: new Date(now - 10_000).toISOString(),
          },
        })],
        ticketStatus: "open",
      }),
    )).resolves.toBeUndefined();
  });

  it("passes non-Factory sessions", async () => {
    await expect(guardFactoryNativeSessionArchive(
      archive("agent:main:ordinary"),
      {},
      dependencies(),
    )).resolves.toBeUndefined();
  });

  it("blocks mixed targets and reports every blocked Factory session", async () => {
    const recordBlockReason = vi.fn();
    const deps = dependencies({
      links: [
        linked("agent:main:factory:open", "ob-open"),
        linked("agent:main:factory:active", "ob-active", { hasActiveRun: true }),
      ],
      ticketStatus: "closed",
      recordBlockReason,
    });
    deps.readTicket = async (_workspaceId, ticketId) => ({
      status: "found",
      ticketStatus: ticketId === "ob-open" ? "in_review" : "closed",
    });

    const result = await guardFactoryNativeSessionArchive({
      toolName: "sessions",
      params: {
        action: "patch",
        archived: true,
        targets: [
          { sessionKey: "agent:main:ordinary", expectedSessionId: "ordinary" },
          { sessionKey: "agent:main:factory:open", expectedSessionId: "open" },
          { sessionKey: "agent:main:factory:active", expectedSessionId: "active" },
        ],
      },
    }, {}, deps);

    expect(result?.blockReason).toContain("ticket ob-open is still in_review");
    expect(result?.blockReason).toContain("ticket ob-active an agent run is active");
    expect(result?.blockReason).not.toContain("agent:main:ordinary");
    expect(recordBlockReason).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: "ob-open",
      concern: "autoArchive",
    }));
    expect(recordBlockReason).toHaveBeenCalledWith(expect.objectContaining({
      ticketId: "ob-active",
      concern: "autoArchive",
    }));
  });

  it("fails closed on session-link read errors", async () => {
    const result = await guardFactoryNativeSessionArchive(
      archive("agent:main:factory:primary"),
      {},
      dependencies({ readLinksError: new Error("session listing failed") }),
    );

    expect(result).toMatchObject({ block: true });
    expect(result?.blockReason).toContain("session listing failed");
  });

  it("fails closed on ticket read errors", async () => {
    const result = await guardFactoryNativeSessionArchive(
      archive("agent:main:factory:primary"),
      {},
      dependencies({ ticketStatus: "error" }),
    );

    expect(result).toMatchObject({ block: true });
    expect(result?.blockReason).toContain("ticket ob-1 could not be read");
  });

  it("only selects archive patches", () => {
    expect(nativeArchiveTargetKeys(archive("key"))).toEqual(["key"]);
    expect(nativeArchiveTargetKeys({ toolName: "sessions", params: { action: "patch", archived: false } })).toBeUndefined();
    expect(nativeArchiveTargetKeys({ toolName: "exec", params: { command: "true" } })).toBeUndefined();
  });
});
