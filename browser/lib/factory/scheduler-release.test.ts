import { describe, expect, it, vi } from "vitest";

import { releaseAndArchive, type ExecutorClient } from "./scheduler-executor.ts";

/**
 * ticket: a departure frees the slot, and only a genuinely quiet session of a
 * ticket that really left in_progress is archived (ob-3i5.95). Archiving aborts
 * an active run, so every guard here is a refusal test first.
 */

interface Row {
  key: string;
  sessionId?: string;
  archived?: boolean;
  hasActiveRun?: boolean;
  status?: string;
  lastActivityAt?: number;
  lastInteractionAt?: number;
  updatedAt?: number;
}

function notFound(message: string): Error {
  return Object.assign(new Error(message), { code: "NOT_FOUND" });
}

function harness(
  options: {
    ticketStatus?: string;
    ticketMissing?: boolean;
    ticketFails?: boolean;
    session?: Row;
    sessionMissing?: boolean;
    sessionFails?: boolean;
    failRelease?: boolean;
    failPatch?: boolean;
    afterArchive?: (row: Row) => Row;
  } = {},
) {
  const calls: { method: string; params: unknown }[] = [];
  const logs: string[] = [];
  const row: Row =
    options.session === undefined
      ? {
          key: "key-a",
          sessionId: "sid-a",
          archived: false,
          hasActiveRun: false,
          status: "done",
          lastActivityAt: 1_000,
        }
      : { ...options.session };
  let patched = false;
  const request = vi.fn(async (method: string, params: unknown) => {
    calls.push({ method, params });
    if (method === "factory.write.issue.scheduler") {
      if (options.failRelease) throw new Error("release failed");
      return { ok: true };
    }
    if (method === "factory.viewer.issues.read") {
      if (options.ticketFails) throw new Error("store unavailable");
      if (options.ticketMissing) throw notFound("Issue not found");
      return { issue: { status: options.ticketStatus ?? "closed" } };
    }
    if (method === "sessions.describe") {
      if (options.sessionFails) throw new Error("list unavailable");
      if (options.sessionMissing) throw notFound("Session not found");
      return { session: { ...row } };
    }
    if (method === "sessions.patch") {
      if (options.failPatch) throw new Error("patch failed");
      const patch = params as { expectedSessionId?: string; archived?: boolean };
      if (!patch.expectedSessionId) throw new Error("expectedSessionId required");
      if (patch.expectedSessionId !== row.sessionId) throw new Error("session changed");
      row.archived = patch.archived === true;
      patched = true;
      if (options.afterArchive) Object.assign(row, options.afterArchive({ ...row }));
      return { ok: true };
    }
    return { ok: true };
  });
  return {
    client: { request } as ExecutorClient,
    calls,
    logs,
    row,
    patched: () => patched,
  };
}

const departures = [{ ticketId: "a", sessionKey: "key-a", because: "closed" }];
const now = () => 120_000;

describe("departure release and archive (ob-3i5.95)", () => {
  it("releases first and archives a quiet, finished session", async () => {
    const h = harness();
    const result = await releaseAndArchive(h.client, "alpha", departures, {
      now,
      idleMs: 60_000,
      log: (message) => h.logs.push(message),
    });
    expect(h.calls.map((call) => call.method)).toEqual([
      "factory.write.issue.scheduler",
      "factory.viewer.issues.read",
      "sessions.describe",
      "sessions.patch",
      "sessions.describe",
    ]);
    expect(h.calls[3].params).toEqual({
      key: "key-a",
      expectedSessionId: "sid-a",
      archived: true,
    });
    expect(result).toEqual({ released: 1, archived: 1, failed: [], releaseFailed: [], skipped: [], retry: [] });
    expect(h.logs.join("\n")).toContain("archived session key-a of ticket a");
  });

  it("never archives a session with an active run and does not abort it", async () => {
    const h = harness({
      session: { key: "key-a", sessionId: "sid-a", archived: false, hasActiveRun: true, status: "running", lastActivityAt: 1 },
    });
    const result = await releaseAndArchive(h.client, "alpha", departures, {
      now,
      log: (message) => h.logs.push(message),
    });
    expect(result.released).toBe(1);
    expect(result.archived).toBe(0);
    expect(result.skipped).toEqual([{ id: "a", reason: "an agent run is active" }]);
    expect(h.calls.some((call) => call.method === "sessions.patch")).toBe(false);
    expect(h.logs.join("\n")).toContain("kept session key-a of ticket a open");
  });

  it("keeps a session that is still inside the quiet window, then archives it later", async () => {
    const h = harness({
      session: { key: "key-a", sessionId: "sid-a", archived: false, hasActiveRun: false, status: "done", lastActivityAt: 90_000 },
    });
    const early = await releaseAndArchive(h.client, "alpha", departures, { now, idleMs: 60_000 });
    expect(early.archived).toBe(0);
    expect(early.skipped[0]?.reason).toContain("needs 60 s");
    const later = await releaseAndArchive(h.client, "alpha", departures, {
      now: () => 200_000,
      idleMs: 60_000,
    });
    expect(later.archived).toBe(1);
  });

  it("frees the slot but never archives when archiveOnDeparture is disabled", async () => {
    const h = harness();
    const result = await releaseAndArchive(h.client, "alpha", departures, {
      now,
      policy: { enabled: false, idleMs: 60_000 },
    });
    expect(result).toMatchObject({ released: 1, archived: 0 });
    expect(result.skipped).toEqual([{ id: "a", reason: "sessions.archiveOnDeparture is disabled" }]);
    expect(h.calls.map((call) => call.method)).toEqual(["factory.write.issue.scheduler"]);
  });

  it("does not archive when the store still reports the ticket in_progress", async () => {
    const h = harness({ ticketStatus: "in_progress" });
    const result = await releaseAndArchive(h.client, "alpha", departures, { now });
    expect(result.archived).toBe(0);
    expect(result.skipped).toEqual([{ id: "a", reason: "the ticket is still unfinished (in_progress) in the store" }]);
    expect(h.calls.some((call) => call.method === "sessions.patch")).toBe(false);
  });

  it("does not archive when the authoritative ticket read fails", async () => {
    const h = harness({ ticketFails: true });
    const result = await releaseAndArchive(h.client, "alpha", departures, { now });
    expect(result.archived).toBe(0);
    expect(result.skipped[0]?.reason).toBe("store unavailable");
    expect(h.calls.some((call) => call.method === "sessions.describe")).toBe(false);
  });

  it("archives a session whose ticket no longer exists once it is quiet", async () => {
    const h = harness({ ticketMissing: true });
    const result = await releaseAndArchive(h.client, "alpha", departures, { now });
    expect(result.archived).toBe(1);
  });

  it("skips the archive instead of sending a patch without a session id", async () => {
    const h = harness({
      session: { key: "key-a", archived: false, hasActiveRun: false, status: "done", lastActivityAt: 1 },
    });
    const result = await releaseAndArchive(h.client, "alpha", departures, { now });
    expect(result.archived).toBe(0);
    expect(result.skipped).toEqual([{ id: "a", reason: "session id unavailable" }]);
    expect(h.calls.some((call) => call.method === "sessions.patch")).toBe(false);
  });

  it("never archives on an unknown run state", async () => {
    const h = harness({
      session: { key: "key-a", sessionId: "sid-a", archived: false, lastActivityAt: 1 },
    });
    const result = await releaseAndArchive(h.client, "alpha", departures, { now });
    expect(result.archived).toBe(0);
    expect(result.skipped).toEqual([{ id: "a", reason: "run state unknown" }]);
  });

  it("reports a failed archive without undoing the release", async () => {
    const h = harness({ failPatch: true });
    const result = await releaseAndArchive(h.client, "alpha", departures, {
      now,
      log: (message) => h.logs.push(message),
    });
    expect(result.released).toBe(1);
    expect(result.archived).toBe(0);
    expect(result.failed).toEqual(["a"]);
    expect(h.logs.join("\n")).toContain("could not archive session key-a");
  });

  it("does not count an unconfirmed archive as archived", async () => {
    const h = harness({ afterArchive: (row) => ({ ...row, archived: false }) });
    const result = await releaseAndArchive(h.client, "alpha", departures, {
      now,
      log: (message) => h.logs.push(message),
    });
    expect(result.archived).toBe(0);
    expect(result.failed).toEqual(["a"]);
    expect(h.logs.join("\n")).toContain("was not confirmed by a re-read");
  });

  it("does not archive when the ownership could not be cleared", async () => {
    const h = harness({ failRelease: true });
    const result = await releaseAndArchive(h.client, "alpha", departures, { now });
    expect(result.released).toBe(0);
    expect(result.archived).toBe(0);
    expect(result.failed).toEqual(["a"]);
    expect(result.releaseFailed).toEqual([{ id: "a", reason: "release failed" }]);
    expect(h.calls.some((call) => call.method === "sessions.patch")).toBe(false);
  });
});
