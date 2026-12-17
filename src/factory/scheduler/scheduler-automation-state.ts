/** Presentation-independent scheduler automation admission rules. */

import type { SchedulerAutomationStatus } from "./scheduler-automation-declare.ts";

export function automationCanDispatch(status: SchedulerAutomationStatus): boolean {
  if (status.enabled === false) return false;
  if (status.state === "declared") return true;
  // A declaration with a previous runtime failure is still installed. Repair
  // should not be blocked merely because the next trigger has not yet proved
  // that a run recovered; only installation/configuration failures block Play.
  return status.state === "error" && Boolean(status.id);
}

export function automationActivationError(status: SchedulerAutomationStatus): string {
  const detail = status.reason?.trim();
  if (status.state === "duplicate") {
    return `scheduler dispatcher provisioning found a conflict: ${detail ?? "multiple Factory dispatcher automations exist"}. Remove the duplicate factory:scheduler automations, then retry Automatic.`;
  }
  if (status.state === "owner-required") {
    return `scheduler dispatcher provisioning could not select an agent: ${detail ?? "the host requires an explicit scheduler agent"}. Configure scheduler.agentId or a Gateway system agent, then retry Automatic.`;
  }
  if (status.state === "unavailable") {
    return `scheduler dispatcher provisioning is unavailable: ${detail ?? "automation capabilities are unavailable on this host"}. Enable scheduler automation support, then retry Automatic.`;
  }
  return `scheduler dispatcher provisioning failed: ${detail ?? "the automation could not be installed"}. Verify automation write permissions and the scheduler configuration, then retry Automatic.`;
}
