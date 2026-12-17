import { describe, expect, it, vi } from "vitest";

import {
  archiveSessionFacts,
  decideSessionArchive,
  lastSessionActivity,
  readArchiveSession,
  readTicketDeparture,
  sessionHasActiveRun,
} from "./session-archive-guard.ts";

/**
 * ticket: the departure archive decision (ob-3i5.95). Every skip is a guard that
 * keeps an active turn alive; every archive needs all of its facts.
 */

const now = 1_000_000;
const quiet = {
  sessionId: "sid",
  archived: false,
  hasActiveRun: false,
  status: "done",
  lastActivityAt: now - 120_000,
};

describe("departure archive decision", () => {
  it("archives a quiet, finished session", () => {
    expect(decideSessionArchive({ session: quiet, now, idleMs: 60_000, enabled: true })).toEqual({
      action: "archive",
      reason: "quiet for 2 min",
    });
  });

  it("never archives an active run, whatever the activity says", () => {
    for (const session of [
      { ...quiet, hasActiveRun: true },
      { ...quiet, status: "running" },
      { ...quiet, status: "queued" },
    ]) {
      expect(decideSessionArchive({ session, now, idleMs: 0, enabled: true })).toMatchObject({
        action: "skip",
        reason: "an agent run is active",
        retry: true,
      });
    }
  });

  it("treats a missing run state as unknown instead of quiet", () => {
    expect(
      decideSessionArchive({
        session: { ...quiet, hasActiveRun: undefined },
        now,
        idleMs: 0,
        enabled: true,
      }),
    ).toEqual({ action: "skip", reason: "run state unknown", retry: true });
  });

  it("skips inside the quiet window and archives once the window has elapsed", () => {
    const session = { ...quiet, lastActivityAt: now - 30_000 };
    expect(decideSessionArchive({ session, now, idleMs: 60_000, enabled: true })).toEqual({
      action: "skip",
      reason: "quiet for 30 s, needs 60 s",
      retry: true,
    });
    expect(decideSessionArchive({ session, now, idleMs: 30_000, enabled: true })).toMatchObject({
      action: "archive",
    });
  });

  it("uses the latest activity signal and prefers a later interaction", () => {
    expect(
      lastSessionActivity({ lastActivityAt: 10, lastInteractionAt: 20, updatedAt: 30 }),
    ).toBe(30);
    expect(
      decideSessionArchive({
        session: { ...quiet, lastActivityAt: now - 120_000, lastInteractionAt: now - 1_000 },
        now,
        idleMs: 60_000,
        enabled: true,
      }),
    ).toMatchObject({ action: "skip", reason: expect.stringContaining("needs 60 s") });
  });

  it("skips a missing session id instead of patching without a fence", () => {
    expect(
      decideSessionArchive({
        session: { ...quiet, sessionId: undefined },
        now,
        idleMs: 0,
        enabled: true,
      }),
    ).toEqual({ action: "skip", reason: "session id unavailable", retry: true });
  });

  it("keeps a disabled switch from ever archiving", () => {
    expect(decideSessionArchive({ session: quiet, now, idleMs: 0, enabled: false })).toEqual({
      action: "skip",
      reason: "sessions.archiveOnDeparture is disabled",
      retry: false,
    });
  });

  it("never archives an already archived or timestamp-less session", () => {
    expect(
      decideSessionArchive({ session: { ...quiet, archived: true }, now, idleMs: 0, enabled: true }),
    ).toMatchObject({ action: "skip", reason: "already archived" });
    expect(
      decideSessionArchive({
        session: { ...quiet, lastActivityAt: undefined, updatedAt: undefined },
        now,
        idleMs: 0,
        enabled: true,
      }),
    ).toMatchObject({ action: "skip", reason: "no activity timestamp" });
  });

  it("reads the run state from the row it is given", () => {
    expect(sessionHasActiveRun({ hasActiveRun: true })).toBe(true);
    expect(sessionHasActiveRun({ status: "running" })).toBe(true);
    expect(sessionHasActiveRun({ hasActiveRun: false })).toBe(false);
    expect(sessionHasActiveRun({})).toBe(false);
  });
});

describe("archive facts and authoritative reads", () => {
  it("keeps missing fields unknown instead of inventing them", () => {
    expect(archiveSessionFacts({ key: "k", lifecycleRevision: "revision:1" })).toEqual({
      key: "k",
      lifecycleRevision: "revision:1",
    });
    expect(archiveSessionFacts(null)).toBeUndefined();
  });

  it("reports a found, missing and unreadable session read", async () => {
    const found = vi.fn(async () => ({ session: { key: "k", sessionId: "s", hasActiveRun: false } }));
    expect(await readArchiveSession({ request: found }, "k")).toMatchObject({
      status: "found",
      session: { sessionId: "s", hasActiveRun: false },
    });
    const missing = vi.fn(async () => {
      throw Object.assign(new Error("Session not found"), { code: "NOT_FOUND" });
    });
    expect(await readArchiveSession({ request: missing }, "k")).toEqual({ status: "missing" });
    const nullRow = vi.fn(async () => ({ session: null }));
    expect(await readArchiveSession({ request: nullRow }, "k")).toEqual({ status: "missing" });
    const unreadable = vi.fn(async () => ({ ok: true }));
    expect(await readArchiveSession({ request: unreadable }, "k")).toMatchObject({
      status: "unreadable",
    });
  });

  it("only treats verified closure as a departure", async () => {
    const departed = vi.fn(async () => ({ issue: { status: "closed" } }));
    expect(await readTicketDeparture({ request: departed }, "alpha", "ob-1")).toEqual({
      status: "departed",
      ticketStatus: "closed",
    });
    const active = vi.fn(async () => ({ issue: { status: "in_progress" } }));
    expect(await readTicketDeparture({ request: active }, "alpha", "ob-1")).toEqual({
      status: "active",
      reason: "the ticket is still unfinished (in_progress) in the store",
    });
    const review = vi.fn(async () => ({ issue: { status: "in_review" } }));
    expect(await readTicketDeparture({ request: review }, "alpha", "ob-1")).toEqual({
      status: "active",
      reason: "the ticket is still unfinished (in_review) in the store",
    });
    const missing = vi.fn(async () => {
      throw Object.assign(new Error("Issue not found"), { code: "NOT_FOUND" });
    });
    expect(await readTicketDeparture({ request: missing }, "alpha", "ob-1")).toEqual({
      status: "missing",
    });
    const canonicalMissing = vi.fn(async () => {
      throw Object.assign(new Error("Gateway request failed"), {
        error: {
          code: "not_found",
          message: "no issue or wisp with that id",
        },
      });
    });
    expect(await readTicketDeparture({ request: canonicalMissing }, "alpha", "ob-2")).toEqual({
      status: "missing",
    });
    const transportFailure = vi.fn(async () => {
      throw Object.assign(new Error("ticket store unavailable at /private/state/factory.db"), {
        sessionKey: "agent:secret:run",
      });
    });
    expect(await readTicketDeparture({ request: transportFailure }, "alpha", "ob-3")).toEqual({
      status: "unreadable",
      reason: "ticket store unavailable at <path>",
    });
  });
});
