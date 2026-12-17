import { describe, expect, it } from "vitest";

import { schedulerAutomationFromStatus } from "./scheduler-automation.ts";

describe("schedulerAutomationFromStatus", () => {
  it("reads the plugin's authoritative automation status", () => {
    const result = schedulerAutomationFromStatus({
      scheduler: {
        automation: { state: "declared", id: "sched", enabled: true },
      },
    });
    expect(result).toMatchObject({ status: "installed", health: "healthy", jobId: "sched" });
  });

  it("distinguishes an unavailable scheduler service from a missing automation", () => {
    const result = schedulerAutomationFromStatus({
      scheduler: {
        automation: {
          state: "unavailable",
          health: "unknown",
          healthReason: "service-unavailable",
          reason: "the scheduler service is not started",
        },
      },
    });

    expect(result).toMatchObject({
      status: "unknown",
      health: "unknown",
      reason: "service-unavailable",
      error: "the scheduler service is not started",
    });
  });

  it("surfaces a managed declaration mismatch", () => {
    const result = schedulerAutomationFromStatus({
      scheduler: {
        automation: {
          state: "error",
          health: "unhealthy",
          healthReason: "inconsistent",
          reason: "the scheduler automation declaration differs from the managed configuration",
        },
      },
    });

    expect(result).toMatchObject({
      health: "unhealthy",
      reason: "inconsistent",
      error: "the scheduler automation declaration differs from the managed configuration",
    });
  });

  it("treats an unreadable scheduler projection as unknown", () => {
    expect(schedulerAutomationFromStatus(undefined)).toMatchObject({
      status: "unknown",
      health: "unknown",
      reason: "unreadable",
    });
  });
});
