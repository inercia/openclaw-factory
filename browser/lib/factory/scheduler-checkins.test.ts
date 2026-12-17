import { describe, expect, it } from "vitest";

import {
  DEFAULT_CHECK_IN_CONFIG,
  planCheckIns,
  pruneCheckIns,
  recordCheckIn,
  type CheckInCandidate,
  type CheckInConfig,
  type CheckInRecord,
} from "./scheduler-checkins.ts";

/**
 * ticket: a check-in asks; it never acts, and silence is never proof of idleness
 * (ob-3i5.31). These tests pin the decision layer only - nothing here messages,
 * polls or launches.
 */
const on: CheckInConfig = {
  enabled: true,
  afterMs: 60 * 60_000,
  cooldownMs: 30 * 60_000,
  maxPerTicket: 2,
};
const NOW = 10 * 60 * 60_000;

function candidate(overrides: Partial<CheckInCandidate> & { ticketId: string }): CheckInCandidate {
  return {
    status: "in_progress",
    sessionKey: `agent:${overrides.ticketId}`,
    schedulerToken: "run:1",
    lastActivityAt: NOW - 2 * 60 * 60_000,
    ...overrides,
  };
}

function plan(
  candidates: CheckInCandidate[],
  options: { config?: CheckInConfig; history?: CheckInRecord[]; paused?: boolean } = {},
) {
  return planCheckIns({
    config: options.config ?? on,
    candidates,
    history: options.history ?? [],
    now: NOW,
    ...(options.paused === undefined ? {} : { paused: options.paused }),
  });
}

describe("who qualifies", () => {
  it("asks a quiet, owned, linked, in_progress ticket", () => {
    expect(plan([candidate({ ticketId: "a" })]).candidates).toEqual(["a"]);
  });

  it("never asks about a ticket it does not own", () => {
    const decision = plan([candidate({ ticketId: "a", schedulerToken: undefined })]);
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("not owned by this scheduler");
  });

  it("never asks about a ticket that left in_progress", () => {
    expect(plan([candidate({ ticketId: "a", status: "closed" })]).skipped[0]?.reason).toBe(
      "ticket left in_progress",
    );
  });

  it("never asks without a linked session", () => {
    expect(plan([candidate({ ticketId: "a", sessionKey: undefined })]).skipped[0]?.reason).toBe(
      "no linked session",
    );
  });

  it("treats unknown activity as unknown, never as idle", () => {
    const decision = plan([candidate({ ticketId: "a", lastActivityAt: undefined })]);
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("activity unknown");
  });

  it("leaves an active session alone", () => {
    const decision = plan([candidate({ ticketId: "a", lastActivityAt: NOW - 5 * 60_000 })]);
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("still active");
  });
});

describe("threshold, cooldown and limits", () => {
  it("asks exactly at the threshold", () => {
    expect(plan([candidate({ ticketId: "a", lastActivityAt: NOW - on.afterMs })]).candidates).toEqual([
      "a",
    ]);
  });

  it("does not ask twice inside the cooldown", () => {
    const history = recordCheckIn([], { ticketId: "a", sessionKey: "agent:a", at: NOW - 10_000 });
    const decision = plan([candidate({ ticketId: "a" })], { history });
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("cooling down");
  });

  it("asks again once the cooldown passed", () => {
    const history = recordCheckIn([], {
      ticketId: "a",
      sessionKey: "agent:a",
      at: NOW - on.cooldownMs,
    });
    expect(plan([candidate({ ticketId: "a" })], { history }).candidates).toEqual(["a"]);
  });

  it("stops at the per-ticket maximum", () => {
    const history: CheckInRecord[] = [
      { ticketId: "a", sessionKey: "agent:a", sentAt: NOW - 10 * 60_000, count: on.maxPerTicket },
    ];
    const decision = plan([candidate({ ticketId: "a" })], { history });
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("check-in limit reached");
  });

  it("counts a repeated tick once, not once per tick", () => {
    let history: CheckInRecord[] = [];
    const first = plan([candidate({ ticketId: "a" })], { history });
    expect(first.candidates).toEqual(["a"]);
    history = recordCheckIn(history, { ticketId: "a", sessionKey: "agent:a", at: NOW });
    // Two more ticks at the same instant see the record the first one wrote.
    expect(plan([candidate({ ticketId: "a" })], { history }).candidates).toEqual([]);
    expect(plan([candidate({ ticketId: "a" })], { history }).candidates).toEqual([]);
    expect(history[0]?.count).toBe(1);
  });
});

describe("restart and session changes", () => {
  it("does not re-ask after a restart, because history is persisted", () => {
    const history = recordCheckIn([], { ticketId: "a", sessionKey: "agent:a", at: NOW });
    // A fresh process passes the same history in; the cooldown still applies.
    expect(plan([candidate({ ticketId: "a" })], { history }).candidates).toEqual([]);
  });

  it("treats a new session key as a new conversation", () => {
    const history = recordCheckIn([], {
      ticketId: "a",
      sessionKey: "agent:old",
      at: NOW - 10_000,
    });
    expect(
      plan([candidate({ ticketId: "a", sessionKey: "agent:new" })], { history }).candidates,
    ).toEqual(["a"]);
    // Recording it starts the count over rather than continuing the old one.
    const next = recordCheckIn(history, { ticketId: "a", sessionKey: "agent:new", at: NOW });
    expect(next.find((record) => record.ticketId === "a")?.count).toBe(1);
  });
});

describe("completion, pause and disabling", () => {
  it("drops a ticket that completed concurrently", () => {
    const decision = plan([candidate({ ticketId: "a", status: "closed" })]);
    expect(decision.candidates).toEqual([]);
    // Its history is no longer relevant and is pruned.
    const history = recordCheckIn([], { ticketId: "a", sessionKey: "agent:a", at: NOW });
    expect(pruneCheckIns(history, [candidate({ ticketId: "a", status: "closed" })])).toEqual([]);
  });

  it("does nothing while the scheduler is paused", () => {
    const decision = plan([candidate({ ticketId: "a" })], { paused: true });
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("scheduler paused");
  });

  it("does nothing when check-ins are disabled, which is the default", () => {
    expect(DEFAULT_CHECK_IN_CONFIG.enabled).toBe(false);
    const decision = plan([candidate({ ticketId: "a" })], { config: DEFAULT_CHECK_IN_CONFIG });
    expect(decision.candidates).toEqual([]);
    expect(decision.skipped[0]?.reason).toBe("check-ins disabled");
  });

  it("keeps unrelated sessions out of the plan entirely", () => {
    // A candidate set is built from owned factory; nothing supplies other sessions.
    const decision = plan([candidate({ ticketId: "mine" })]);
    expect(decision.candidates).toEqual(["mine"]);
    expect(decision.candidates).not.toContain("someone-else");
  });
});
