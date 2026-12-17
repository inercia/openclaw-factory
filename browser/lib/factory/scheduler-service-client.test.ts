import { describe, expect, it, vi } from "vitest";

import {
  parseSchedulerStatus,
  pauseScheduler,
  readSchedulerStatus,
  schedulerHasNoEligibleTickets,
  schedulerIsRunning,
  schedulerReason,
  startScheduler,
} from "./scheduler-service-client.ts";

const status = (overrides: Record<string, unknown> = {}) => ({
  state: "idle",
  capacity: 2,
  tracked: 0,
  pending: 0,
  availableSlots: 2,
  heldByOtherInstances: 0,
  reservations: 0,
  launches: 0,
  failures: 0,
  ...overrides,
});

describe("scheduler service client", () => {
  it("parses a temporary effective capacity separately from configured capacity", () => {
    const parsed = parseSchedulerStatus({
      scheduler: status({ capacity: 3, effectiveCapacity: 1 }),
    });
    expect(parsed.capacity).toBe(3);
    expect(parsed.effectiveCapacity).toBe(1);
  });
  it("parses the gateway envelope and defaults missing counters", () => {
    const parsed = parseSchedulerStatus({
      schemaVersion: 1,
      workspaceId: "alpha",
      scheduler: status({ state: "playing", reason: "launch requested", boardFilter: "alpha" }),
    });
    expect(parsed.state).toBe("playing");
    expect(parsed.reason).toBe("launch requested");
    expect(parsed.boardFilter).toBe("alpha");
    expect(parsed.capacity).toBe(2);
    expect(parsed.effectiveCapacity).toBeUndefined();
    expect(parsed.availableSlots).toBe(2);
    expect(parsed.skipped).toBeUndefined();
  });

  it("keeps persisted intent distinct from operational state", () => {
    expect(parseSchedulerStatus(status({ state: "error", intent: "playing" })).intent).toBe("playing");
    expect(parseSchedulerStatus(status({ state: "playing", intent: "paused" })).intent).toBe("paused");
    expect(parseSchedulerStatus(status({ state: "idle", intent: null })).intent).toBeNull();
    // Older services did not carry the field; only known running/paused states
    // are safe to infer for compatibility.
    expect(parseSchedulerStatus(status({ state: "waiting" })).intent).toBe("playing");
    expect(parseSchedulerStatus(status({ state: "error" })).intent).toBeUndefined();
  });

  it("parses operator-facing skipped reasons", () => {
    const parsed = parseSchedulerStatus(status({ skipped: [
      { id: "ob-1", reason: "no isolated checkout (required for concurrent scheduling)" },
      { id: "", reason: "invalid" },
    ] }));
    expect(parsed.skipped).toEqual([{
      id: "ob-1",
      reason: "no isolated checkout (required for concurrent scheduling)",
    }]);
  });

  it("parses actionable failures grouped by reason", () => {
    const parsed = parseSchedulerStatus(status({
      failures: 2,
      failureBreakdown: [
        { reason: "ob-1: release failed: database busy", count: 2 },
        { reason: "", count: 4 },
      ],
    }));
    expect(parsed.failureBreakdown).toEqual([
      { reason: "ob-1: release failed: database busy", count: 2 },
    ]);
  });

  it("parses missing and unreadable reconciliation metrics separately", () => {
    const parsed = parseSchedulerStatus(status({
      missingConfirmed: 50,
      pruned: 50,
      reconciliationUnreadable: 2,
    }));
    expect(parsed).toMatchObject({
      missingConfirmed: 50,
      pruned: 50,
      reconciliationUnreadable: 2,
    });
  });

  it("parses source-aware reconciler plans and receipts", () => {
    const parsed = parseSchedulerStatus(status({
      reconciler: { mode: "apply", maxTransitionsPerPass: 3, applied: 1 },
      delivery: { plans: [], dispatches: 0, reconcilerPlans: [{
        ticketId: "ob-1",
        episode: "episode:1",
        action: "wait",
        decision: {
          action: "wait",
          code: "approval_pending_confirmation",
          reason: "the accepted human approval predates reconciler activation and has not been confirmed",
          effectiveReview: {
            result: "OK",
            source: "human_override",
            review: { sha: "a".repeat(40), commentId: "comment:human" },
          },
        },
      }] },
      reconcilerReceipts: [{
        id: "receipt:1", ticketId: "ob-2", action: "transition",
        decisionSource: "agent", reviewedSha: "b".repeat(40),
        decisionCommentId: "comment:agent", state: "applied",
        reason: "approved", recordedAt: "2026-12-09T10:00:00Z",
      }],
    }));
    expect(parsed.reconciler).toEqual({ mode: "apply", maxTransitionsPerPass: 3, applied: 1 });
    expect(parsed.reconcilerPlans).toEqual([expect.objectContaining({
      ticketId: "ob-1", code: "approval_pending_confirmation",
      decisionSource: "human_override", result: "OK", commentId: "comment:human",
    })]);
    expect(parsed.reconcilerReceipts).toEqual([expect.objectContaining({
      ticketId: "ob-2", decisionSource: "agent", state: "applied",
    })]);
  });

  it("parses only bounded per-ticket recovery summaries", () => {
    const parsed = parseSchedulerStatus(status({
      recovery: {
        summaries: [{
          ticketId: "ob-1",
          phase: "implementation",
          state: "exhausted",
          attempts: 2,
          limit: 2,
          reason: "implementation recovery budget exhausted after the final cooldown",
          episode: "implementation@ob-1@revision",
        }, { ticketId: "ob-bad", state: "unknown" }],
      },
    }));
    expect(parsed.recoverySummaries).toEqual([expect.objectContaining({
      ticketId: "ob-1", state: "exhausted", attempts: 2, limit: 2,
    })]);
  });

  it("parses bounded launch receipts and tolerates a legacy receipt without a reason", () => {
    const parsed = parseSchedulerStatus(status({
      launchReceiptCursor: 8,
      launchReceipts: [{
        id: "alpha:ob-1:session:1",
        sequence: 8,
        workspaceId: "alpha",
        ticketId: "ob-1",
        title: "One",
        kind: "integration",
        sessionKey: "session:1",
        schedulerToken: "automation:factory:scheduler",
        acceptedAt: "2026-11-25T09:00:00.000Z",
      }, { sequence: 9, title: "malformed" }],
    }));
    expect(parsed.launchReceiptCursor).toBe(8);
    expect(parsed.launchReceipts).toEqual([expect.objectContaining({ sequence: 8, ticketId: "ob-1", kind: "integration" })]);
    expect(parsed.launchReceipts[0]?.reason).toBeUndefined();
  });

  it("parses parked reservations and read-only repair commands", () => {
    const parsed = parseSchedulerStatus(status({
      parked: [{
        ticketId: "ob-1",
        worktreeName: "ob-1",
        ownerKind: "session",
        ownerId: "agent:gone:session",
        reason: "missing owner",
        parkedAt: "2026-11-25T00:00:00.000Z",
        repair: {
          redundant: true,
          reason: "empty snapshot",
          command: "openclaw worktrees retire-snapshot snapshot-id",
        },
      }],
    }));
    expect(parsed.parked?.[0]).toMatchObject({
      ticketId: "ob-1",
      repair: { redundant: true, command: expect.stringContaining("retire-snapshot") },
    });
  });

  it("rejects an unknown state instead of guessing", () => {
    expect(() => parseSchedulerStatus({ scheduler: { state: "mystery" } })).toThrow(
      "unknown state",
    );
    expect(() => parseSchedulerStatus(null)).toThrow("unknown state");
  });

  it("treats blocked and waiting as running intent", () => {
    expect(schedulerIsRunning(parseSchedulerStatus(status({ state: "playing" })))).toBe(true);
    expect(schedulerIsRunning(parseSchedulerStatus(status({ state: "waiting" })))).toBe(true);
    expect(schedulerIsRunning(parseSchedulerStatus(status({ state: "blocked" })))).toBe(true);
    expect(schedulerIsRunning(parseSchedulerStatus(status({ state: "paused" })))).toBe(false);
    expect(schedulerIsRunning(null)).toBe(false);
  });

  it("surfaces the service reason for blocked, waiting and error only", () => {
    expect(
      schedulerReason(parseSchedulerStatus(status({ state: "blocked", reason: "refused" }))),
    ).toBe("refused");
    expect(schedulerReason(parseSchedulerStatus(status({ state: "waiting", reason: "empty" })))).toBe(
      "empty",
    );
    expect(schedulerReason(parseSchedulerStatus(status({ state: "error", reason: "boom" })))).toBe(
      "boom",
    );
    expect(schedulerReason(parseSchedulerStatus(status({ state: "paused", reason: "paused" })))).toBe(
      null,
    );
  });

  it("calls status, start and pause with the authorized parameters", async () => {
    const request = vi.fn(async () => ({ scheduler: status() }));
    await readSchedulerStatus(request, "alpha");
    expect(request).toHaveBeenLastCalledWith("factory.scheduler.status", { workspaceId: "alpha" });

    await startScheduler(request, { workspaceId: "alpha", boardFilter: "alpha" });
    expect(request).toHaveBeenLastCalledWith("factory.scheduler.start", {
      workspaceId: "alpha",
      boardFilter: "alpha",
    });

    await pauseScheduler(request, "alpha");
    expect(request).toHaveBeenLastCalledWith("factory.scheduler.pause", { workspaceId: "alpha" });
  });

  it("parses lastScan and drops malformed ones", () => {
    const parsed = parseSchedulerStatus(status({
      lastScan: { at: "2026-12-01T10:00:00.000Z", source: "service", started: 2, integrating: 1, failed: -3, pending: 0, event: "no-slots", detail: "x" },
    }));
    expect(parsed.lastScan).toEqual({
      at: "2026-12-01T10:00:00.000Z", source: "service", started: 2, integrating: 1, failed: 0, pending: 0, event: "no-slots", detail: "x",
    });
    expect(parseSchedulerStatus(status({ lastScan: { at: "bad", source: "service" } })).lastScan).toBeUndefined();
    expect(parseSchedulerStatus(status({ lastScan: { at: "2026-12-01T10:00:00.000Z", source: "other" } })).lastScan).toBeUndefined();
    expect(parseSchedulerStatus(status()).lastScan).toBeUndefined();
  });

  it.each([
    ["running with no-ready", { state: "playing", event: "no-ready" }, true],
    ["waiting with all-blocked", { state: "waiting", event: "all-blocked" }, true],
    ["stopped", { state: "paused", event: "no-ready" }, false],
    ["running with pending work", { state: "playing", event: "no-ready", pending: 1 }, false],
    ["running with active work", { state: "blocked", event: "all-blocked", tracked: 1 }, false],
    ["full", { state: "playing", event: "no-slots" }, false],
    ["scanner error", { state: "playing", event: "error" }, false],
    ["pause scan", { state: "playing", event: "paused" }, false],
    ["missing event", { state: "playing" }, false],
  ])("classifies %s", (_label, input, expected) => {
    const event = input.event;
    const parsed = parseSchedulerStatus(status({
      state: input.state,
      startedAt: "2026-12-01T09:59:00.000Z",
      tracked: input.tracked,
      pending: input.pending,
      lastScan: {
        at: "2026-12-01T10:00:00.000Z",
        source: "service",
        started: 0,
        integrating: 0,
        failed: 0,
        pending: 0,
        ...(event ? { event } : {}),
      },
    }));
    expect(schedulerHasNoEligibleTickets(parsed)).toBe(expected);
  });

  it("rejects stale or unreadable intent and scan timestamps", () => {
    const scan = {
      at: "2026-12-01T10:00:00.000Z",
      source: "service",
      started: 0,
      integrating: 0,
      failed: 0,
      pending: 0,
      event: "no-ready",
    };
    expect(schedulerHasNoEligibleTickets(parseSchedulerStatus(status({
      state: "playing",
      startedAt: "2026-12-01T10:01:00.000Z",
      lastScan: scan,
    })))).toBe(false);
    expect(parseSchedulerStatus(status({
      state: "playing",
      startedAt: "not-a-date",
      lastScan: scan,
    })).startedAt).toBeUndefined();
  });
});
