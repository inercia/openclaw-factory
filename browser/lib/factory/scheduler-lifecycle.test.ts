import { describe, expect, it } from "vitest";

import {
  archiveAfterDeparture,
  freeSlots,
  liveReservations,
  reconcileTracking,
  trackedProjectionCounts,
  usedSlots,
  type LaunchReservation,
  type TrackedTicket,
} from "./scheduler-lifecycle.ts";

/**
 * ticket: the ticket is the lifecycle source of truth (ob-3i5.26.7). No session
 * state is consulted anywhere in this file, on purpose.
 */
function tracked(overrides: Partial<TrackedTicket> & { id: string }): TrackedTicket {
  return { token: "run:1", status: "in_progress", sessionKey: `key-${overrides.id}`, ...overrides };
}

describe("tracking follows the ticket, never the session", () => {
  it("keeps an owned in_progress ticket whatever its session is doing", () => {
    const result = reconcileTracking(
      [tracked({ id: "a" })],
      [{ id: "a", status: "in_progress" }],
    );
    expect(result.keep.map((ticket) => ticket.id)).toEqual(["a"]);
    expect(result.depart).toEqual([]);
  });

  it("frees the slot but retains unfinished delivery/session identity", () => {
    const result = reconcileTracking(
      [
        tracked({ id: "closed" }),
        tracked({ id: "blocked" }),
        tracked({ id: "deferred" }),
        tracked({ id: "open", confirmedInProgress: true }),
      ],
      [
        { id: "closed", status: "closed" },
        { id: "blocked", status: "blocked" },
        { id: "deferred", status: "deferred" },
        { id: "open", status: "open" },
        { id: "unrelated", status: "in_progress" },
      ],
    );
    expect(result.keep.map((ticket) => ticket.id)).toEqual(["blocked", "deferred", "open"]);
    expect(result.depart.map((entry) => `${entry.ticket.id}:${entry.because}`)).toEqual([
      "closed:closed",
    ]);
    expect(usedSlots(result, [], 0)).toBe(0);
  });

  it("does not free a launch slot from an open row until in_progress was observed", () => {
    // A board snapshot can still serve the pre-launch row; that is not a reopen.
    const result = reconcileTracking(
      [tracked({ id: "just-launched" })],
      [{ id: "just-launched", status: "open" }],
    );
    expect(result.depart).toEqual([]);
    expect(result.keep.map((ticket) => ticket.id)).toEqual(["just-launched"]);
  });

  it("retains a ticket that vanished until the operator proves its outcome", () => {
    const result = reconcileTracking([tracked({ id: "gone" })], []);
    expect(result.depart).toEqual([]);
    expect(result.keep[0]).toMatchObject({ id: "gone", status: "missing" });
  });

  it("sees a ticket that closed before the read, never asking what its session did", () => {
    // The previous set is what makes this visible: a filter over current
    // in_progress rows would simply not contain "a" and lose the transition.
    const result = reconcileTracking([tracked({ id: "a" })], [{ id: "a", status: "closed" }]);
    expect(result.depart).toHaveLength(1);
    expect(result.keep).toHaveLength(0);
  });
});

describe("tracked projection diagnostics", () => {
  it("separates confirmed, unconfirmed and stale ownership entries", () => {
    expect(trackedProjectionCounts([
      tracked({ id: "confirmed", confirmedInProgress: true }),
      tracked({ id: "unconfirmed" }),
      tracked({ id: "stale", status: "open" }),
    ])).toEqual({ confirmed: 1, unconfirmed: 1, stale: 1 });
  });
});

describe("launch reservations", () => {
  it("hold a slot until they expire, without pretending to be tracked work", () => {
    const reservations: LaunchReservation[] = [
      { id: "a", token: "run:1", expiresAt: 5_000 },
      { id: "b", token: "run:1", expiresAt: 20_000 },
    ];
    expect(liveReservations(reservations, 10_000).map((entry) => entry.id)).toEqual(["b"]);
    // A kept ticket plus one live reservation is two used slots.
    expect(
      usedSlots({ keep: [tracked({ id: "c" })] }, reservations, 10_000),
    ).toBe(2);
  });

  it("stop counting once expired, so a crashed launch cannot block work forever", () => {
    const reservations: LaunchReservation[] = [{ id: "a", token: "run:1", expiresAt: 5_000 }];
    expect(usedSlots({ keep: [] }, reservations, 10_000)).toBe(0);
  });
});

describe("capacity", () => {
  it("counts kept factory plus live reservations, and treats a broken capacity as zero", () => {
    expect(freeSlots({ capacity: 3, tracking: { keep: [tracked({ id: "a" })] }, reservations: [], now: 0 })).toBe(2);
    expect(
      freeSlots({
        capacity: 3,
        tracking: { keep: [tracked({ id: "a" })] },
        reservations: [{ id: "b", token: "r", expiresAt: 100 }],
        now: 0,
      }),
    ).toBe(1);
    expect(freeSlots({ capacity: Number.NaN, tracking: { keep: [] }, reservations: [], now: 0 })).toBe(0);
  });

  it("counts a terminal ticket that is still ours until it departs, so capacity is never undercounted", () => {
    // Until reconcileTracking moves it to depart, it is still held.
    const keep = { keep: [tracked({ id: "a" }), tracked({ id: "b" })] };
    expect(freeSlots({ capacity: 2, tracking: keep, reservations: [], now: 0 })).toBe(0);
  });

  it("counts live launches from another instance, clamping a broken count", () => {
    expect(
      freeSlots({
        capacity: 3,
        tracking: { keep: [] },
        reservations: [],
        now: 0,
        heldByOtherInstances: 2,
      }),
    ).toBe(1);
    expect(
      freeSlots({
        capacity: 1,
        tracking: { keep: [] },
        reservations: [],
        now: 0,
        heldByOtherInstances: 4,
      }),
    ).toBe(0);
    expect(
      freeSlots({
        capacity: 2,
        tracking: { keep: [] },
        reservations: [],
        now: 0,
        heldByOtherInstances: Number.NaN,
      }),
    ).toBe(2);
  });
});

describe("archive is an effect, not a capacity decision", () => {
  it("names only linked sessions of departed factory", () => {
    const departures = [
      { ticket: tracked({ id: "a" }), because: "closed" as const },
      { ticket: tracked({ id: "b", sessionKey: undefined }), because: "blocked" as const },
    ];
    expect(archiveAfterDeparture(departures)).toEqual([{ ticketId: "a", sessionKey: "key-a" }]);
  });
});

describe("vanished rows are resolved by an authoritative read (ob-3i5.247)", () => {
  it("departs a confirmed-absent entry instead of freezing it as missing", () => {
    const result = reconcileTracking(
      [tracked({ id: "gone" })],
      [],
      { confirmedMissing: new Set(["gone"]) },
    );
    expect(result.depart.map((entry) => `${entry.ticket.id}:${entry.because}`)).toEqual([
      "gone:missing",
    ]);
    expect(result.keep).toEqual([]);
  });

  it("still retains a vanished entry when no read confirmed its absence", () => {
    const result = reconcileTracking([tracked({ id: "gone" })], []);
    expect(result.depart).toEqual([]);
    expect(result.keep[0]).toMatchObject({ id: "gone", status: "missing" });
  });

  it("re-enters the departure path for a stored release failure the store still reports", () => {
    const result = reconcileTracking(
      [
        tracked({
          id: "blocked",
          status: "blocked",
          releaseRetryAt: 5_000,
          releaseFailure: "PluginInstanceUnavailableError during reload",
        }),
      ],
      [{ id: "blocked", status: "blocked" }],
    );
    expect(result.depart.map((entry) => `${entry.ticket.id}:${entry.because}`)).toEqual([
      "blocked:blocked",
    ]);
    expect(result.keep).toEqual([]);
  });

  it("leaves an absent release failure to the absence probe", () => {
    const ticket = tracked({
      id: "dead",
      status: "closed",
      releaseRetryAt: 5_000,
      releaseFailure: "PluginInstanceUnavailableError during reload",
    });
    const unconfirmed = reconcileTracking([ticket], []);
    expect(unconfirmed.depart).toEqual([]);
    expect(unconfirmed.keep[0]).toMatchObject({ id: "dead", status: "missing" });

    const confirmed = reconcileTracking([ticket], [], { confirmedMissing: new Set(["dead"]) });
    expect(confirmed.depart.map((entry) => entry.because)).toEqual(["missing"]);
  });

  it("does not treat an authoritative open row as a stale launch row", () => {
    const result = reconcileTracking(
      [tracked({ id: "reopened", status: "missing" })],
      [{ id: "reopened", status: "open" }],
      { authoritativeRows: new Set(["reopened"]) },
    );
    expect(result.keep).toEqual([]);
    expect(result.depart.map((entry) => `${entry.ticket.id}:${entry.because}`)).toEqual([
      "reopened:reopened",
    ]);
  });
});
