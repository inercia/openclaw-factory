import { describe, expect, it } from "vitest";
import { call, setup } from "./fixtures.test-support.ts";

describe("Gateway-owned scheduler control", () => {
  const control = () => {
    const calls: string[] = [];
    return {
      calls,
      status: () => ({ state: "playing", capacity: 2 }),
      start: async (input: { workspaceId: string; boardFilter: string }) => {
        calls.push(`start:${input.workspaceId}:${input.boardFilter}`);
        return { state: "playing", workspaceId: input.workspaceId, boardFilter: input.boardFilter };
      },
      pause: async () => {
        calls.push("pause");
        return { state: "paused" };
      },
      checkAutomation: async () => {
        calls.push("check");
        return { state: "declared", id: "sched", enabled: true, health: "healthy" };
      },
      reportScan: async (report: Record<string, unknown>) => {
        calls.push(`report:${JSON.stringify(report)}`);
        return { state: "playing" };
      },
    };
  };

  it("is absent unless the operator enabled the scheduler", () => {
    const { registered } = setup();
    expect(registered.some((entry) => entry.method === "factory.scheduler.status")).toBe(false);
    expect(registered.some((entry) => entry.method === "factory.scheduler.start")).toBe(false);
  });

  it("shares status with any permitted reader and controls it with operator.write", async () => {
    const scheduler = control();
    const { registered } = setup({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      schedulerControl: scheduler,
    });
    expect(registered.find((entry) => entry.method === "factory.scheduler.status")?.scope).toBe(
      "operator.read",
    );
    expect(registered.find((entry) => entry.method === "factory.scheduler.start")?.scope).toBe(
      "operator.write",
    );

    const status = await call(
      registered,
      "factory.scheduler.status",
      { workspaceId: "alpha" },
      ["operator.read", "ws:alpha"],
    );
    expect(status.ok).toBe(true);
    expect(status.payload).toMatchObject({ scheduler: { state: "playing" } });

    const started = await call(
      registered,
      "factory.scheduler.start",
      { workspaceId: "alpha", boardFilter: "alpha" },
      ["operator.write", "ws:alpha"],
    );
    expect(started.ok).toBe(true);
    expect(scheduler.calls).toEqual(["start:alpha:alpha"]);

    const paused = await call(
      registered,
      "factory.scheduler.pause",
      { workspaceId: "alpha" },
      ["operator.write", "ws:alpha"],
    );
    expect(paused.ok).toBe(true);
    expect(scheduler.calls).toContain("pause");

    expect(registered.some((entry) => entry.method === "factory.scheduler.automation.reconcile")).toBe(false);
  });

  it("exposes the fresh automation check as a read-only method", async () => {
    const scheduler = control();
    const { registered } = setup({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      schedulerControl: scheduler,
    });
    expect(
      registered.find((entry) => entry.method === "factory.scheduler.automation.check")?.scope,
    ).toBe("operator.read");

    const checked = await call(
      registered,
      "factory.scheduler.automation.check",
      { workspaceId: "alpha" },
      ["operator.read", "ws:alpha"],
    );
    expect(checked.ok).toBe(true);
    expect(checked.payload).toMatchObject({
      automation: { state: "declared", health: "healthy" },
    });
    expect(scheduler.calls).toEqual(["check"]);

    // A write-only caller has no read scope: freshness never needs mutation.
    const viaWrite = await call(
      registered,
      "factory.scheduler.automation.check",
      { workspaceId: "alpha" },
      ["operator.write", "ws:alpha"],
    );
    expect(viaWrite.ok).toBe(false);
    expect(viaWrite.error?.code).toBe("FORBIDDEN");
    expect(scheduler.calls).toEqual(["check"]);
  });

  it("surfaces bounded scheduler startup failure as actionable unavailability", async () => {
    const scheduler = {
      ...control(),
      start: async () => {
        throw new Error(
          "the factory scheduler service did not start within 5000ms; retry Automatic start after checking the Gateway logs",
        );
      },
    };
    const { registered } = setup({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      schedulerControl: scheduler,
    });
    const started = await call(
      registered,
      "factory.scheduler.start",
      { workspaceId: "alpha", boardFilter: "" },
      ["operator.write", "ws:alpha"],
    );
    expect(started).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message: expect.stringContaining("retry Automatic start"),
      },
    });
  });

  it("accepts the bounded dispatcher projection in scan reports", async () => {
    const scheduler = control();
    const { registered } = setup({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      schedulerControl: scheduler,
    });
    const result = await call(
      registered,
      "factory.scheduler.scan.report",
      {
        workspaceId: "alpha",
        launched: ["ob-1"],
        failed: [],
        skipped: [],
        pending: 1,
        availableSlots: 1,
        tracked: 2,
      },
      ["operator.write", "ws:alpha"],
    );

    expect(result.ok).toBe(true);
    expect(scheduler.calls).toContain(
      'report:{"launched":["ob-1"],"failed":[],"skipped":[],"pending":1,"availableSlots":1,"tracked":2}',
    );
  });

  it("refuses a caller that may not see the workspace", async () => {
    const scheduler = control();
    const { registered } = setup({
      scheduler: { enabled: true, capacity: 2, pollIntervalMs: 30_000 },
      schedulerControl: scheduler,
    });
    const started = await call(
      registered,
      "factory.scheduler.start",
      { workspaceId: "beta", boardFilter: "" },
      ["operator.write", "ws:alpha"],
    );
    expect(started.ok).toBe(false);
    expect(started.error?.code).toBe("FORBIDDEN");
    expect(scheduler.calls).toEqual([]);
  });
});
