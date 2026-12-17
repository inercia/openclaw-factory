/**
 * Summary of the most recent scheduler scan, shown as a tooltip on the
 * Scheduler button. Read-only reporting: nothing here influences scheduling.
 */

export const SCAN_EVENTS = ["no-ready", "all-blocked", "no-slots", "paused", "error", "ok"] as const;
export type SchedulerScanEvent = (typeof SCAN_EVENTS)[number];
export type SchedulerScanSource = "service" | "automation";

export const SCAN_DETAIL_LIMIT = 120;
export const SCAN_REPORT_LIST_LIMIT = 200;
export const SCAN_REPORT_TEXT_LIMIT = 500;

export interface SchedulerLastScan {
  readonly at: string;
  readonly source: SchedulerScanSource;
  readonly started: number;
  readonly integrating: number;
  readonly reviewing?: number;
  readonly failed: number;
  readonly pending: number;
  readonly event?: SchedulerScanEvent;
  readonly detail?: string;
}

/** What the scheduled dispatcher reports after a run. */
export interface SchedulerScanReport {
  readonly launched: readonly string[];
  readonly failed: readonly { readonly id: string; readonly reason: string }[];
  readonly skipped: readonly { readonly id: string; readonly reason: string }[];
  /** Fresh dispatcher projection, when reported by a current automation. */
  readonly pending?: number;
  readonly availableSlots?: number;
  readonly tracked?: number;
  readonly confirmedTracked?: number;
  readonly unconfirmedTracked?: number;
  readonly staleTracked?: number;
  readonly reservations?: number;
  readonly reconciliationFailures?: readonly { readonly id: string; readonly reason: string }[];
  readonly missingConfirmed?: number;
  readonly pruned?: number;
  readonly reconciliationUnreadable?: number;
  readonly sharedSessionCollisions?: readonly { readonly sessionKey: string; readonly ticketIds: readonly string[] }[];
  readonly snapshot?: import("../../shared/scheduler-lifecycle.ts").SchedulerSnapshotIdentity;
}

/**
 * Fixed priority: error, paused, no-slots, all-blocked (candidates were skipped
 * and none is pending), no-ready, ok.
 */
export function deriveScanEvent(input: {
  readonly error: boolean;
  readonly paused: boolean;
  readonly availableSlots: number;
  readonly pending: number;
  readonly skipped: number;
  readonly started: number;
}): SchedulerScanEvent {
  if (input.error) return "error";
  if (input.paused) return "paused";
  if (input.availableSlots <= 0 && input.started === 0) return "no-slots";
  if (input.pending === 0 && input.started === 0 && input.skipped > 0) return "all-blocked";
  if (input.pending === 0 && input.started === 0) return "no-ready";
  return "ok";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonNegative = (value: unknown): number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function boundDetail(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim().slice(0, SCAN_DETAIL_LIMIT);
  return trimmed || undefined;
}

/** Durable parser: a malformed row is dropped, never guessed. */
export function readLastScan(raw: unknown): SchedulerLastScan | undefined {
  if (!isRecord(raw)) return undefined;
  if (typeof raw.at !== "string" || !Number.isFinite(Date.parse(raw.at))) return undefined;
  if (raw.source !== "service" && raw.source !== "automation") return undefined;
  const event = SCAN_EVENTS.find((entry) => entry === raw.event);
  const detail = boundDetail(raw.detail);
  return {
    at: raw.at,
    source: raw.source,
    started: nonNegative(raw.started),
    integrating: nonNegative(raw.integrating),
    ...(typeof raw.reviewing === "number" ? { reviewing: nonNegative(raw.reviewing) } : {}),
    failed: nonNegative(raw.failed),
    pending: nonNegative(raw.pending),
    ...(event ? { event } : {}),
    ...(detail ? { detail } : {}),
  };
}

/** Strict validation of the dispatcher report; throws a message for the RPC layer. */
export function parseScanReport(params: Record<string, unknown>): SchedulerScanReport {
  const list = (key: string): unknown[] => {
    const value = params[key];
    if (!Array.isArray(value)) throw new Error(`${key} must be an array`);
    if (value.length > SCAN_REPORT_LIST_LIMIT) throw new Error(`${key} has too many entries`);
    return value;
  };
  const entries = (key: string) => list(key).map((entry) => {
    if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.reason !== "string") {
      throw new Error(`${key} entries need string id and reason`);
    }
    if (entry.id.length > 128 || entry.reason.length > SCAN_REPORT_TEXT_LIMIT) {
      throw new Error(`${key} entry is too long`);
    }
    return { id: entry.id, reason: entry.reason };
  });
  const launched = list("launched").map((entry) => {
    if (typeof entry !== "string" || entry.length > 128) throw new Error("launched entries must be short strings");
    return entry;
  });
  const projection = (key: "pending" | "availableSlots" | "tracked" | "confirmedTracked" | "unconfirmedTracked" | "staleTracked" | "reservations" | "missingConfirmed" | "pruned" | "reconciliationUnreadable") => {
    const value = params[key];
    if (value === undefined) return {};
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
      throw new Error(`${key} must be a non-negative integer`);
    }
    return { [key]: value };
  };
  const snapshot = (() => {
    const value = params.snapshot;
    if (value === undefined) return undefined;
    if (!isRecord(value) || typeof value.workspaceId !== "string" ||
        typeof value.generation !== "number" || !Number.isSafeInteger(value.generation) ||
        value.generation < 0 || typeof value.capturedAt !== "string" ||
        typeof value.refreshedAt !== "string" || typeof value.source !== "string") {
      throw new Error("snapshot must identify one workspace, generation and capture times");
    }
    const counts = isRecord(value.counts) && typeof value.counts.open === "number" &&
        Number.isSafeInteger(value.counts.open) && value.counts.open >= 0 &&
        typeof value.counts.inProgress === "number" &&
        Number.isSafeInteger(value.counts.inProgress) && value.counts.inProgress >= 0
      ? { counts: { open: value.counts.open, inProgress: value.counts.inProgress } }
      : {};
    return {
      workspaceId: value.workspaceId,
      ...(typeof value.projectId === "string" ? { projectId: value.projectId } : {}),
      ...(typeof value.schemaVersion === "number" ? { schemaVersion: value.schemaVersion } : {}),
      ...(typeof value.doltMode === "string" ? { doltMode: value.doltMode } : {}),
      generation: value.generation,
      capturedAt: value.capturedAt,
      refreshedAt: value.refreshedAt,
      source: value.source,
      ...(value.health === "ok" || value.health === "stale" || value.health === "error"
        ? { health: value.health as "ok" | "stale" | "error" }
        : {}),
      ...counts,
    };
  })();
  return {
    launched,
    failed: entries("failed"),
    skipped: entries("skipped"),
    ...projection("pending"),
    ...projection("availableSlots"),
    ...projection("tracked"),
    ...projection("confirmedTracked"),
    ...projection("unconfirmedTracked"),
    ...projection("staleTracked"),
    ...projection("reservations"),
    ...projection("missingConfirmed"),
    ...projection("pruned"),
    ...projection("reconciliationUnreadable"),
    ...(Array.isArray(params.reconciliationFailures)
      ? { reconciliationFailures: params.reconciliationFailures.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.id !== "string" || typeof entry.reason !== "string") return [];
          return [{ id: entry.id.slice(0, 128), reason: entry.reason.slice(0, SCAN_REPORT_TEXT_LIMIT) }];
        }).slice(0, SCAN_REPORT_LIST_LIMIT) }
      : {}),
    ...(Array.isArray(params.sharedSessionCollisions)
      ? { sharedSessionCollisions: params.sharedSessionCollisions.flatMap((entry) => {
          if (!isRecord(entry) || typeof entry.sessionKey !== "string" || !Array.isArray(entry.ticketIds)) return [];
          const ticketIds = entry.ticketIds.filter((id): id is string => typeof id === "string" && id.length <= 128);
          return ticketIds.length > 1
            ? [{ sessionKey: entry.sessionKey.slice(0, 500), ticketIds: ticketIds.slice(0, SCAN_REPORT_LIST_LIMIT) }]
            : [];
        }).slice(0, SCAN_REPORT_LIST_LIMIT) }
      : {}),
    ...(snapshot ? { snapshot } : {}),
  };
}
