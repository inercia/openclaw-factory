import type { LaunchRecord } from "./scheduler-executor.ts";
import type { ToastRetention } from "../toast-retention.ts";

export interface SchedulerNotification {
  readonly id: string;
  /** Unique presentation identity; two phases for one session must both show. */
  readonly key?: string;
  readonly title: string;
  readonly reason?: string;
  /** Absolute event time used to enforce retention independently of visibility. */
  readonly eventAt: number;
  readonly retention: ToastRetention;
  /** Which scheduler phase started; absent means a ticket launch. */
  readonly kind?: "integration";
  readonly sessionKey: string;
}

/** Consume only confirmed launches, never reconstructed tracking or reservations. */
export function createSchedulerNotifications(observedAt: () => number = Date.now) {
  const seen = new Set<string>();
  return (launches: readonly LaunchRecord[], titles: ReadonlyMap<string, string>): SchedulerNotification[] =>
    launches.flatMap((launch) => {
      if (!launch.sessionKey || seen.has(launch.sessionKey)) return [];
      seen.add(launch.sessionKey);
      return [{
        id: launch.id,
        key: `launch:${launch.id}:${launch.sessionKey}`,
        title: titles.get(launch.id) ?? launch.id,
        ...(launch.reason ? { reason: launch.reason } : {}),
        sessionKey: launch.sessionKey,
        eventAt: observedAt(),
        retention: "ephemeral",
      }];
    });
}
