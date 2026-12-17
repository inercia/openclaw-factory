/**
 * Gateway-owned wake pass for native `bd` dated deferrals.
 *
 * This service never participates in scheduler ranking or session launch. It
 * only turns expired `deferred` rows with a parseable `deferUntil` back into
 * `open`; the guarded `bd` write preserves assignment and every other field.
 */

import type { FactoryIssueDto } from "../../shared/contracts.ts";
import type { FactoryWriteResult } from "../store/runner.ts";
import type { SnapshotView } from "../store/snapshots.ts";
import type { FactoryWriteRequest } from "../store/write-commands.ts";

export const DEFAULT_DEFER_WAKE_INTERVAL_MS = 60_000;
export const MIN_DEFER_WAKE_INTERVAL_MS = 10_000;
export const DEFAULT_DEFER_WAKE_LIMIT = 20;

export interface DeferWakeRow {
  readonly id: string;
  readonly status: string;
  readonly deferUntil?: string;
}

export interface DeferWakeSelection {
  readonly ids: readonly string[];
  readonly invalid: readonly { readonly id: string; readonly value: string }[];
}

/** Select only expired, dated deferrals. Undated archived rows are never included. */
export function selectExpiredDeferrals(
  rows: readonly DeferWakeRow[],
  nowMs: number,
  limit = DEFAULT_DEFER_WAKE_LIMIT,
): DeferWakeSelection {
  const cap = Math.max(0, Math.floor(limit));
  const ids: string[] = [];
  const invalid: { id: string; value: string }[] = [];
  if (cap === 0) return { ids, invalid };

  for (const row of rows) {
    if (row.status !== "deferred" || typeof row.deferUntil !== "string" || !row.deferUntil) {
      continue;
    }
    const wakeAt = Date.parse(row.deferUntil);
    if (!Number.isFinite(wakeAt)) {
      invalid.push({ id: row.id, value: row.deferUntil });
      continue;
    }
    if (wakeAt > nowMs) continue;
    ids.push(row.id);
    if (ids.length === cap) break;
  }
  return { ids, invalid };
}

export interface DeferWakeResult {
  readonly woke: number;
  readonly conflicts: number;
  readonly failed: number;
  readonly skippedNoWriteAccess: number;
  readonly skippedUnhealthy: number;
}

interface DeferWakeTimer {
  readonly signal: AbortSignal;
  schedule(params: {
    readonly id: string;
    readonly everyMs: number;
    readonly delayMs: number;
    readonly run: () => void | Promise<unknown>;
  }): { readonly cancel: () => void; readonly stop: () => Promise<void> };
}

export interface FactoryDeferWakeDeps {
  readonly config: { readonly autoWake: boolean; readonly pollIntervalMs: number };
  readonly workspaceIds: readonly string[];
  readonly canWrite: (workspaceId: string) => boolean;
  readonly readSnapshot: (workspaceId: string) => Promise<SnapshotView>;
  readonly write: (workspaceId: string, request: FactoryWriteRequest) => Promise<FactoryWriteResult>;
  /** Live switch; polling cadence remains the value loaded at registration. */
  readonly enabled?: () => boolean;
  readonly now?: () => number;
  readonly limit?: number;
  readonly log?: (level: "info" | "warn", message: string) => void;
}

export interface FactoryDeferWakeService {
  tick(): Promise<DeferWakeResult>;
  startService(ctx: { readonly scheduler: DeferWakeTimer }): Promise<void>;
  stopService(): Promise<void>;
  readonly registration: {
    readonly id: "factory-defer-wake";
    readonly apiVersion: 2;
    readonly start: (ctx: { readonly scheduler: DeferWakeTimer }) => Promise<void>;
    readonly stop: () => Promise<void>;
  };
}

const EMPTY: DeferWakeResult = {
  woke: 0,
  conflicts: 0,
  failed: 0,
  skippedNoWriteAccess: 0,
  skippedUnhealthy: 0,
};

function rowsOf(view: SnapshotView): readonly FactoryIssueDto[] {
  return [
    ...view.unfiled,
    ...view.boards.flatMap((board) => board.issues),
  ];
}

export function createFactoryDeferWakeService(deps: FactoryDeferWakeDeps): FactoryDeferWakeService {
  const now = deps.now ?? (() => Date.now());
  const limit = Math.max(0, Math.floor(deps.limit ?? DEFAULT_DEFER_WAKE_LIMIT));
  const log = deps.log ?? (() => undefined);
  const reportedWithoutAccess = new Set<string>();
  const reportedInvalid = new Set<string>();
  let timer: { readonly cancel: () => void; readonly stop: () => Promise<void> } | undefined;
  let inFlight: Promise<DeferWakeResult> | undefined;
  let stopped = false;

  const tick = (): Promise<DeferWakeResult> => {
    if (inFlight) return inFlight;
    inFlight = run().finally(() => {
      inFlight = undefined;
    });
    return inFlight;
  };

  const run = async (): Promise<DeferWakeResult> => {
    if (stopped || (deps.enabled ? !deps.enabled() : !deps.config.autoWake)) return { ...EMPTY };

    let woke = 0;
    let conflicts = 0;
    let failed = 0;
    let skippedNoWriteAccess = 0;
    let skippedUnhealthy = 0;
    let remaining = limit;

    for (const workspaceId of deps.workspaceIds) {
      if (remaining <= 0) break;
      if (!deps.canWrite(workspaceId)) {
        skippedNoWriteAccess += 1;
        if (!reportedWithoutAccess.has(workspaceId)) {
          reportedWithoutAccess.add(workspaceId);
          log("warn", `factory defer wake: skipped ${workspaceId} (no write access)`);
        }
        continue;
      }

      let view: SnapshotView;
      try {
        view = await deps.readSnapshot(workspaceId);
      } catch {
        failed += 1;
        continue;
      }
      if (view.health !== "ok") {
        skippedUnhealthy += 1;
        continue;
      }

      const selection = selectExpiredDeferrals(rowsOf(view), now(), remaining);
      for (const invalid of selection.invalid) {
        const key = `${workspaceId}\0${invalid.id}\0${invalid.value}`;
        if (reportedInvalid.has(key)) continue;
        reportedInvalid.add(key);
        log(
          "warn",
          `factory defer wake: ignored ${invalid.id} in ${workspaceId} because defer_until is unparseable`,
        );
      }

      let attempted = false;
      for (const id of selection.ids) {
        attempted = true;
        try {
          const result = await deps.write(workspaceId, { kind: "wake", id });
          if (result.ok) woke += 1;
          else if (result.error.code === "conflict") conflicts += 1;
          else failed += 1;
        } catch {
          failed += 1;
        }
      }
      remaining -= selection.ids.length;

      if (attempted) {
        try {
          await deps.readSnapshot(workspaceId);
        } catch {
          failed += 1;
        }
      }
    }

    const result = { woke, conflicts, failed, skippedNoWriteAccess, skippedUnhealthy };
    if (woke || conflicts || failed || skippedUnhealthy) {
      log(
        "info",
        `factory defer wake: woke ${woke}, conflicts ${conflicts}, failed ${failed}, skipped (no write access) ${skippedNoWriteAccess}`,
      );
    }
    return result;
  };

  const service: FactoryDeferWakeService = {
    tick,
    async startService(ctx) {
      stopped = false;
      timer = ctx.scheduler.schedule({
        id: "factory-defer-wake-tick",
        everyMs: Math.max(MIN_DEFER_WAKE_INTERVAL_MS, Math.floor(deps.config.pollIntervalMs)),
        delayMs: 0,
        run: () => tick(),
      });
    },
    async stopService() {
      stopped = true;
      const handle = timer;
      timer = undefined;
      handle?.cancel();
      await handle?.stop().catch(() => undefined);
      await inFlight?.catch(() => undefined);
    },
    registration: {
      id: "factory-defer-wake",
      apiVersion: 2,
      start: (ctx) => service.startService(ctx),
      stop: () => service.stopService(),
    },
  };
  return service;
}
