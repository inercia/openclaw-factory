import { describe, expect, it, vi } from "vitest";

import type { LinkedSession } from "../../lib/factory/session-link.ts";
import {
  deleteLinkedSession,
  planCleanupSessions,
  runCleanupWithSessions,
} from "./cleanup-sessions.ts";

function session(
  overrides: Partial<LinkedSession> & { ticketId?: string; workspaceId?: string } = {},
): LinkedSession {
  const { ticketId = "ob-1", workspaceId = "alpha", ...rest } = overrides;
  return {
    key: "agent:writer:one",
    sessionId: "session-1",
    lifecycleRevision: "rev-1",
    hasActiveRun: false,
    status: "idle",
    link: {
      schemaVersion: 1,
      workspaceId,
      ticketId,
      launchSource: "manual",
      startedAt: "2026-11-18T10:00:00Z",
    },
    ...rest,
  };
}

const candidates = ["a3", "a4"];

describe("planning the optional session deletion", () => {
  it("counts only links to a candidate in this workspace", () => {
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [
        session({ ticketId: "a3" }),
        // Another ticket of the same workspace is not a candidate.
        session({ key: "agent:writer:open", sessionId: "s-open", ticketId: "a1" }),
        // The same ticket id in another workspace is not this board's link.
        session({
          key: "agent:writer:beta",
          sessionId: "s-beta",
          ticketId: "a3",
          workspaceId: "beta",
        }),
        // A linked session in use can be counted, but never deleted.
        session({
          key: "agent:writer:busy",
          sessionId: "s-busy",
          ticketId: "a4",
          hasActiveRun: true,
          status: "running",
        }),
      ],
    });
    expect(plan.linked.map((candidate) => candidate.ticketId)).toEqual(["a3", "a4"]);
    expect([...plan.deletable.keys()]).toEqual(["a3"]);
    expect(plan.skipped).toEqual([
      { ticketId: "a4", key: "agent:writer:busy", reason: "active-run" },
    ]);
  });

  it("skips a missing session identity and an unknown run state", () => {
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [
        {
          key: "agent:writer:no-id",
          hasActiveRun: false,
          link: {
            schemaVersion: 1,
            workspaceId: "alpha",
            ticketId: "a3",
            launchSource: "manual",
            startedAt: "",
          },
        },
        {
          key: "agent:writer:unknown-run",
          sessionId: "s-unknown",
          link: {
            schemaVersion: 1,
            workspaceId: "alpha",
            ticketId: "a4",
            launchSource: "manual",
            startedAt: "",
          },
        },
      ],
    });
    expect(plan.deletable.size).toBe(0);
    expect(plan.linked).toHaveLength(2);
    expect(plan.skipped.map((skip) => skip.reason)).toEqual([
      "session-id-unknown",
      "run-unknown",
    ]);
  });

  it("keeps unreadable rows as unknown instead of targets", () => {
    const unknownRows = [
      { key: "agent:writer:compact", reason: "compact" as const },
      { key: "agent:writer:invalid", reason: "invalid-link" as const },
    ];
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [],
      unknownRows,
    });
    expect(plan.unknownRows).toEqual(unknownRows);
    expect(plan.linked).toHaveLength(0);
  });
});

describe("deleting the linked sessions", () => {
  it("fences the delete on identity and lifecycle and removes the transcript", async () => {
    const request = vi.fn(async () => ({ deleted: true }));
    await deleteLinkedSession(request, {
      ticketId: "a3",
      key: "agent:writer:one",
      sessionId: "session-1",
      lifecycleRevision: "rev-1",
    });
    expect(request).toHaveBeenCalledWith("sessions.delete", {
      key: "agent:writer:one",
      expectedSessionId: "session-1",
      expectedLifecycleRevision: "rev-1",
      deleteTranscript: true,
    });
  });

  it("deletes only the session of a ticket whose deletion succeeded", async () => {
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [
        session({ ticketId: "a3" }),
        session({ key: "agent:writer:two", sessionId: "session-2", ticketId: "a4" }),
      ],
    });
    const remove = vi.fn(async (target: { id: string }) => {
      if (target.id === "a4") throw new Error("the ticket changed");
      return { deleted: true };
    });
    const deleteSession = vi.fn(async () => ({ deleted: true }));
    const outcome = await runCleanupWithSessions(
      [
        { id: "a3", expectedUpdatedAt: 10 },
        { id: "a4", expectedUpdatedAt: 11 },
      ],
      plan,
      remove,
      deleteSession,
    );
    expect(outcome.deleted).toBe(1);
    expect(outcome.failed).toEqual([{ id: "a4", reason: "the ticket changed" }]);
    expect(outcome.sessions.deleted).toEqual([
      { ticketId: "a3", key: "agent:writer:one" },
    ]);
    // The failed ticket keeps its still-valid session and the pair is reported.
    expect(outcome.sessions.skipped).toEqual([
      { ticketId: "a4", key: "agent:writer:two", reason: "ticket-delete-failed" },
    ]);
    expect(deleteSession).toHaveBeenCalledTimes(1);
  });

  it("reports a session failure without hiding the ticket outcome", async () => {
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [session({ ticketId: "a3" })],
    });
    const outcome = await runCleanupWithSessions(
      [{ id: "a3", expectedUpdatedAt: 10 }],
      plan,
      async () => ({ deleted: true }),
      async () => {
        throw new Error("the session changed before deletion");
      },
    );
    expect(outcome.deleted).toBe(1);
    expect(outcome.failed).toEqual([]);
    expect(outcome.sessions.deleted).toEqual([]);
    expect(outcome.sessions.failed).toEqual([
      {
        ticketId: "a3",
        key: "agent:writer:one",
        reason: "the session changed before deletion",
      },
    ]);
  });

  it("stops before the next ticket and leaves its session alone", async () => {
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [
        session({ ticketId: "a3" }),
        session({ key: "agent:writer:two", sessionId: "session-2", ticketId: "a4" }),
      ],
    });
    const remove = vi.fn(async () => ({ deleted: true }));
    const deleteSession = vi.fn(async () => ({ deleted: true }));
    const outcome = await runCleanupWithSessions(
      [
        { id: "a3", expectedUpdatedAt: 10 },
        { id: "a4", expectedUpdatedAt: 11 },
      ],
      plan,
      remove,
      deleteSession,
      { halt: () => (remove.mock.calls.length >= 1 ? "the connection dropped" : null) },
    );
    expect(outcome.deleted).toBe(1);
    expect(remove).toHaveBeenCalledTimes(1);
    expect(deleteSession).toHaveBeenCalledTimes(1);
    expect(outcome.halted).toEqual({
      reason: "the connection dropped",
      remaining: ["a4"],
    });
    // The untouched ticket is not reported as a failed or skipped session.
    expect(outcome.sessions.failed).toEqual([]);
    expect(outcome.sessions.skipped).toEqual([]);
  });

  it("carries skipped candidates and unknown rows into the report", async () => {
    const unknownRows = [{ reason: "compact" as const }];
    const plan = planCleanupSessions({
      workspaceId: "alpha",
      candidateIds: candidates,
      sessions: [
        session({
          key: "agent:writer:busy",
          sessionId: "s-busy",
          ticketId: "a3",
          hasActiveRun: true,
          status: "queued",
        }),
      ],
      unknownRows,
    });
    const deleteSession = vi.fn();
    const outcome = await runCleanupWithSessions(
      [{ id: "a3", expectedUpdatedAt: 10 }],
      plan,
      async () => ({ deleted: true }),
      deleteSession,
    );
    expect(outcome.deleted).toBe(1);
    expect(outcome.sessions.skipped).toEqual([
      { ticketId: "a3", key: "agent:writer:busy", reason: "active-run" },
    ]);
    expect(outcome.sessions.unknownRows).toEqual(unknownRows);
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
