import type { FactoryLifecycle } from "./types.ts";

export type CardSessionState = FactoryLifecycle["state"] | "cancelled" | "timed_out" | "stopped";

export function getCardSessionState(
  lifecycle: FactoryLifecycle,
): Exclude<CardSessionState, "cancelled"> {
  if (lifecycle.state === "failed") {
    if (lifecycle.session?.status === "timeout") {
      return "timed_out";
    }
    if (lifecycle.session?.status === "killed" || lifecycle.session?.abortedLastRun) {
      return "stopped";
    }
  }
  return lifecycle.state;
}
