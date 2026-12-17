import { describe, expect, it } from "vitest";
import type { SchedulerAutomationLookup } from "./scheduler-automation.ts";
import type { SchedulerServiceStatus } from "./scheduler-service-client.ts";
import {
  createSchedulerRecoveryController,
  schedulerRecoveryCause,
} from "./scheduler-recovery.ts";

const service = (overrides: Partial<SchedulerServiceStatus> = {}): SchedulerServiceStatus => ({
  state: "playing",
  intent: "playing",
  capacity: 1,
  tracked: 0,
  pending: 0,
  availableSlots: 1,
  heldByOtherInstances: 0,
  reservations: 0,
  launches: 0,
  failures: 0,
  failureBreakdown: [],
  launchReceipts: [],
  recoverySummaries: [],
  ...overrides,
});

const healthy: SchedulerAutomationLookup = {
  status: "installed",
  health: "healthy",
};
const unavailable: SchedulerAutomationLookup = {
  status: "unknown",
  health: "unknown",
  reason: "service-unavailable",
};

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  };
}

describe("scheduler recovery observation", () => {
  it("requires persisted playing intent", () => {
    expect(schedulerRecoveryCause(service({ intent: null, state: "idle" }), unavailable)).toBeNull();
    expect(schedulerRecoveryCause(service({ intent: "paused", state: "paused" }), unavailable)).toBeNull();
  });

  it.each([
    ["disabled", "service:disabled"],
    ["idle", "service:idle"],
    ["paused", "service:paused"],
  ] as const)("detects a stopped %s service even with healthy automation", (state, expected) => {
    expect(schedulerRecoveryCause(service({
      state,
      reason: state === "idle" ? "stopped" : state,
    }), healthy)).toBe(expected);
  });

  it("distinguishes restartable service startup from operational errors", () => {
    expect(schedulerRecoveryCause(service({
      state: "error",
      reason: "the factory scheduler service is not started",
    }), healthy)).toBe("service:error:unstarted");
    expect(schedulerRecoveryCause(service({
      state: "error",
      reason: "invalid Factory session link agent:writer:/private",
    }), {
      status: "installed",
      health: "unhealthy",
      reason: "run-failed",
    })).toBeNull();
  });

  it("distinguishes an explicit automation outage from unreadable health", () => {
    expect(schedulerRecoveryCause(service(), unavailable)).toBe("automation:unavailable");
    expect(schedulerRecoveryCause(service(), {
      status: "unknown",
      health: "unknown",
      reason: "unreadable",
    })).toBeNull();
  });
});

describe("scheduler recovery controller", () => {
  it("prompts once per incident despite changing failure causes", () => {
    const controller = createSchedulerRecoveryController();
    expect(controller.observe(service(), unavailable).prompt).toBe(true);
    expect(controller.observe(service(), {
      status: "installed",
      health: "unhealthy",
      reason: "stalled",
    })).toMatchObject({ prompt: false, recovered: false });
    expect(controller.observe(service({ state: "error", reason: "failed" }), healthy))
      .toMatchObject({ prompt: false, recovered: false });
  });

  it("allows a prompt for a new incident after recovery", () => {
    const controller = createSchedulerRecoveryController();
    expect(controller.observe(service(), unavailable).prompt).toBe(true);
    expect(controller.observe(service(), healthy)).toEqual({
      prompt: false,
      recovered: true,
      cause: null,
    });
    expect(controller.observe(service(), unavailable).prompt).toBe(true);
  });

  it("does not treat unreadable health as recovery", () => {
    const controller = createSchedulerRecoveryController();
    expect(controller.observe(service(), unavailable).prompt).toBe(true);
    expect(controller.observe(service(), {
      status: "unknown",
      health: "unknown",
      reason: "unreadable",
    })).toEqual({ prompt: false, recovered: false, cause: null });
    expect(controller.observe(service(), unavailable).prompt).toBe(false);
  });

  it("suppresses one durable workspace incident across remounts", () => {
    const storage = memoryStorage();
    const first = createSchedulerRecoveryController(() => "alpha", () => storage);
    expect(first.observe(service(), unavailable).prompt).toBe(true);
    const remounted = createSchedulerRecoveryController(() => "alpha", () => storage);
    expect(remounted.observe(service(), unavailable).prompt).toBe(false);

    expect(remounted.observe(service(), healthy)).toEqual({
      prompt: false,
      recovered: true,
      cause: null,
    });
    const later = createSchedulerRecoveryController(() => "alpha", () => storage);
    expect(later.observe(service(), unavailable).prompt).toBe(true);
  });

  it("scopes persisted suppression to the workspace", () => {
    const storage = memoryStorage();
    const alpha = createSchedulerRecoveryController(() => "alpha", () => storage);
    expect(alpha.observe(service(), unavailable).prompt).toBe(true);
    const beta = createSchedulerRecoveryController(() => "beta", () => storage);
    expect(beta.observe(service(), unavailable).prompt).toBe(true);
  });
});
