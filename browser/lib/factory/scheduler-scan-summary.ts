/** Tooltip text for the last scheduler scan; pure so it can be tested directly. */
import type { SchedulerLastScan } from "./scheduler-service-client.ts";

type Translate = (key: string, params?: Record<string, string>) => string;

const EVENT_KEYS = {
  "no-ready": "factory.scanEventNoReady",
  "all-blocked": "factory.scanEventAllBlocked",
  "no-slots": "factory.scanEventNoSlots",
  paused: "factory.scanEventPaused",
  error: "factory.scanEventError",
} as const;

export function relativeAge(at: string, nowMs: number, translate: Translate): string {
  const seconds = Math.max(0, Math.round((nowMs - Date.parse(at)) / 1000));
  if (seconds < 5) return translate("factory.scanJustNow");
  if (seconds < 60) return translate("factory.scanSecondsAgo", { count: String(seconds) });
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return translate("factory.scanMinutesAgo", { count: String(minutes) });
  return translate("factory.scanHoursAgo", { count: String(Math.floor(minutes / 60)) });
}

export function describeLastScan(
  scan: SchedulerLastScan | undefined,
  nextPassInMs: number | undefined,
  nowMs: number,
  translate: Translate,
): string | null {
  if (!scan) return null;
  const parts = [translate("factory.scanLast", { age: relativeAge(scan.at, nowMs, translate) })];
  const counts = [
    translate("factory.scanStarted", { count: String(scan.started) }),
    translate("factory.scanIntegrating", { count: String(scan.integrating) }),
    ...(scan.reviewing ? [translate("factory.scanReviewing", { count: String(scan.reviewing) })] : []),
    translate("factory.scanFailed", { count: String(scan.failed) }),
  ];
  parts.push(counts.join(", "));
  if (scan.event && scan.event !== "ok") {
    const event = translate(EVENT_KEYS[scan.event]);
    // The event is an allowlisted operator-facing category. `detail` remains
    // in scheduler status data for troubleshooting, but it is untrusted
    // backend text and must never enter a tooltip.
    parts.push(event);
  }
  if (nextPassInMs !== undefined && nextPassInMs >= 0) {
    parts.push(translate("factory.scanNext", { seconds: String(Math.round(nextPassInMs / 1000)) }));
  }
  return parts.join(". ");
}
