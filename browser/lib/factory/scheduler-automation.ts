/**
 * Does the plugin-managed scheduler automation exist and operate?
 *
 * Pressing Automatic only moves the Gateway-owned intent; launches come from
 * the single automation declared with `factory:scheduler`.
 */

/** Fresh read-only check; never declares, repairs or re-enables the job. */
export const SCHEDULER_AUTOMATION_CHECK_METHOD = "factory.scheduler.automation.check";

export type SchedulerAutomationHealth = "healthy" | "missing" | "disabled" | "unhealthy" | "unknown";

export interface SchedulerAutomationLookup {
  readonly status: "installed" | "missing" | "unknown";
  readonly health: SchedulerAutomationHealth;
  readonly enabled?: boolean;
  readonly jobId?: string;
  readonly error?: string;
  readonly reason?: "auto-disabled" | "run-failed" | "stalled" | "inconsistent" | "workspace-mismatch" | "unreadable" | "service-unavailable";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fresh check for the focus/presentation refresh.
 *
 * A failed read returns null so the caller keeps the last known state instead
 * of publishing a synthetic healthy automation. A successful read is mapped
 * exactly like the cached projection.
 */
export async function readFreshSchedulerAutomation(
  request: (method: string, params?: unknown) => Promise<unknown>,
  workspaceId: string,
): Promise<SchedulerAutomationLookup | null> {
  let payload: unknown;
  try {
    payload = await request(SCHEDULER_AUTOMATION_CHECK_METHOD, { workspaceId });
  } catch {
    return null;
  }
  // The check always answers with a status object, even for a missing job. A
  // response without one is an unreadable read, not proof of a missing job.
  if (!isRecord(payload) || !isRecord(payload.automation)) return null;
  return schedulerAutomationFromStatus({ scheduler: { automation: payload.automation } });
}

/** Decode the automation projection carried by one scheduler status response. */
export function schedulerAutomationFromStatus(payload: unknown): SchedulerAutomationLookup {
  if (!isRecord(payload) || !isRecord(payload.scheduler)) {
    return {
      status: "unknown",
      health: "unknown",
      reason: "unreadable",
      error: "the plugin scheduler automation status was not available",
    };
  }
  if (!isRecord(payload.scheduler.automation)) {
    return { status: "missing", health: "missing" };
  }
  const automation = payload.scheduler.automation;
  const id = typeof automation.id === "string" ? automation.id : undefined;
  const enabled = typeof automation.enabled === "boolean" ? automation.enabled : undefined;
  const reason = typeof automation.reason === "string" ? automation.reason : undefined;
  const common = {
    ...(id ? { jobId: id } : {}),
    ...(enabled !== undefined ? { enabled } : {}),
    ...(reason ? { error: reason } : {}),
  };
  const explicitHealth = automation.health;
  const explicitReason = automation.healthReason;
  if (explicitHealth === "healthy" || explicitHealth === "disabled" ||
      explicitHealth === "unhealthy" || explicitHealth === "unknown") {
    const mappedReason = explicitReason === "auto-disabled" || explicitReason === "run-failed" ||
      explicitReason === "stalled" || explicitReason === "inconsistent" || explicitReason === "unreadable" ||
      explicitReason === "service-unavailable"
      ? explicitReason
      : undefined;
    return {
      status: automation.state === "unavailable" || automation.state === "duplicate" ? "unknown" : "installed",
      health: explicitHealth,
      ...(mappedReason ? { reason: mappedReason } : {}),
      ...common,
    };
  }
  if (automation.state === "missing") {
    return { status: "missing", health: "missing", ...common };
  }
  if (automation.state === "paused-by-operator") {
    return { status: "installed", health: "disabled", ...common };
  }
  if (automation.state === "declared") {
    return { status: "installed", health: enabled === false ? "disabled" : "healthy", ...common };
  }
  if (automation.state === "error") {
    if (reason === "the latest scheduler automation run failed") {
      return { status: "installed", health: "unhealthy", reason: "run-failed", ...common };
    }
    if (reason === "the automation was automatically disabled") {
      return { status: "installed", health: "unhealthy", reason: "auto-disabled", ...common };
    }
    if (reason === "the scheduler automation trigger has stalled") {
      return { status: "installed", health: "unhealthy", reason: "stalled", ...common };
    }
    return { status: "unknown", health: "unknown", reason: "unreadable", ...common };
  }
  return {
    status: "unknown",
    health: "unknown",
    reason: "unreadable",
    ...common,
  };
}
