import { describe, expect, it } from "vitest";

import { deriveScanEvent, parseScanReport, readLastScan } from "./scheduler-last-scan.ts";

const base = { error: false, paused: false, availableSlots: 1, pending: 0, skipped: 0, started: 0 };

describe("last scan", () => {
  it("derives events with fixed priority", () => {
    expect(deriveScanEvent({ ...base, error: true, paused: true, availableSlots: 0 })).toBe("error");
    expect(deriveScanEvent({ ...base, paused: true, availableSlots: 0 })).toBe("paused");
    expect(deriveScanEvent({ ...base, availableSlots: 0, skipped: 2 })).toBe("no-slots");
    expect(deriveScanEvent({ ...base, skipped: 2 })).toBe("all-blocked");
    expect(deriveScanEvent(base)).toBe("no-ready");
    expect(deriveScanEvent({ ...base, pending: 1 })).toBe("ok");
    expect(deriveScanEvent({ ...base, availableSlots: 0, started: 1 })).toBe("ok");
  });

  it("round-trips and rejects malformed persisted scans", () => {
    const scan = { at: "2026-12-01T10:00:00.000Z", source: "service", started: 1, integrating: 0, failed: 0, pending: 2, event: "ok" };
    expect(readLastScan(JSON.parse(JSON.stringify(scan)))).toEqual(scan);
    expect(readLastScan({ ...scan, at: "nope" })).toBeUndefined();
    expect(readLastScan({ ...scan, source: "x" })).toBeUndefined();
    expect(readLastScan({ ...scan, detail: "d".repeat(500) })?.detail).toHaveLength(120);
  });

  it("validates the dispatcher report", () => {
    expect(parseScanReport({
      launched: ["a"],
      failed: [{ id: "b", reason: "r" }],
      skipped: [],
      pending: 1,
      availableSlots: 0,
      tracked: 2,
      confirmedTracked: 1,
      unconfirmedTracked: 1,
      staleTracked: 3,
      reservations: 1,
      missingConfirmed: 4,
      pruned: 4,
      reconciliationUnreadable: 1,
      reconciliationFailures: [{ id: "stale", reason: "unreadable" }],
      sharedSessionCollisions: [{ sessionKey: "session", ticketIds: ["a", "b"] }],
      snapshot: {
        workspaceId: "ws",
        projectId: "project",
        generation: 8,
        capturedAt: "2026-12-14T12:00:00.000Z",
        refreshedAt: "2026-12-14T12:00:01.000Z",
        source: "live",
        health: "ok",
        counts: { open: 4, inProgress: 2 },
      },
    })).toMatchObject({
      pending: 1,
      availableSlots: 0,
      tracked: 2,
      confirmedTracked: 1,
      unconfirmedTracked: 1,
      staleTracked: 3,
      reservations: 1,
      missingConfirmed: 4,
      pruned: 4,
      reconciliationUnreadable: 1,
      snapshot: { projectId: "project", generation: 8, counts: { open: 4, inProgress: 2 } },
      sharedSessionCollisions: [{ ticketIds: ["a", "b"] }],
    });
    expect(() => parseScanReport({ launched: "a", failed: [], skipped: [] })).toThrow();
    expect(() => parseScanReport({ launched: [], failed: [{ id: "b" }], skipped: [] })).toThrow();
    expect(() => parseScanReport({ launched: Array(201).fill("a"), failed: [], skipped: [] })).toThrow();
    expect(() => parseScanReport({ launched: [], failed: [], skipped: [], availableSlots: -1 })).toThrow();
  });
});
