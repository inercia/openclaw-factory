import { describe, expect, it } from "vitest";

import type { FactoryIssueDto } from "../../shared/contracts.ts";
import {
  createFactoryDeferWakeService,
  selectExpiredDeferrals,
  type FactoryDeferWakeDeps,
} from "./defer-wake.ts";
import { FactoryReadError, type FactoryWriteResult } from "../store/runner.ts";
import type { SnapshotView } from "../store/snapshots.ts";

const NOW = Date.parse("2026-11-24T00:00:00Z");

function issue(id: string, status: string, deferUntil?: string): FactoryIssueDto {
  return {
    id,
    title: id,
    issueType: "task",
    status,
    priority: 2,
    labels: [],
    dependencyCount: 0,
    dependentCount: 0,
    commentCount: 0,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    ...(deferUntil ? { deferUntil } : {}),
  };
}

function view(issues: readonly FactoryIssueDto[], health: SnapshotView["health"] = "ok"): SnapshotView {
  return {
    workspaceId: "dev",
    generation: 1,
    capturedAt: new Date(NOW).toISOString(),
    refreshedAt: new Date(NOW).toISOString(),
    health,
    boards: [],
    unfiled: issues,
    diagnostics: [],
  };
}

function deps(overrides: Partial<FactoryDeferWakeDeps> = {}): FactoryDeferWakeDeps {
  return {
    config: { autoWake: true, pollIntervalMs: 60_000 },
    workspaceIds: ["dev"],
    canWrite: () => true,
    readSnapshot: async () => view([]),
    write: async () => ({ ok: true, value: {}, durationMs: 1 }),
    now: () => NOW,
    ...overrides,
  };
}

function conflict(): FactoryWriteResult {
  return {
    ok: false,
    error: new FactoryReadError("conflict", "guard mismatch"),
    durationMs: 1,
  };
}

describe("expired deferral selection", () => {
  it("wakes only expired dated defers", () => {
    const result = selectExpiredDeferrals([
      issue("expired", "deferred", "2026-11-23T23:59:59Z"),
      issue("equal", "deferred", "2026-11-24T00:00:00Z"),
      issue("future", "deferred", "2026-11-24T00:00:01Z"),
      issue("archived", "deferred"),
      issue("open", "open", "2026-11-23T00:00:00Z"),
    ], NOW);
    expect(result.ids).toEqual(["expired", "equal"]);
    expect(result.invalid).toEqual([]);
  });

  it("diagnoses unparseable dates, ignores them, and caps candidates", () => {
    const result = selectExpiredDeferrals([
      issue("invalid", "deferred", "tomorrow-ish"),
      ...Array.from({ length: 25 }, (_, index) =>
        issue(`ob-${index}`, "deferred", "2026-11-23T00:00:00Z")),
    ], NOW, 20);
    expect(result.invalid).toEqual([{ id: "invalid", value: "tomorrow-ish" }]);
    expect(result.ids).toHaveLength(20);
  });
});

describe("Factory defer wake service", () => {
  it("writes exact wake requests, never claims or launches, and refreshes afterward", async () => {
    const reads: string[] = [];
    const writes: Array<{ workspace: string; request: unknown }> = [];
    const service = createFactoryDeferWakeService(deps({
      readSnapshot: async (workspace) => {
        reads.push(workspace);
        return view([issue("ob-1", "deferred", "2026-11-23T00:00:00Z")]);
      },
      write: async (workspace, request) => {
        writes.push({ workspace, request });
        return { ok: true, value: {}, durationMs: 1 };
      },
    }));

    await expect(service.tick()).resolves.toMatchObject({ woke: 1, conflicts: 0, failed: 0 });
    expect(writes).toEqual([{ workspace: "dev", request: { kind: "wake", id: "ob-1" } }]);
    expect(reads).toEqual(["dev", "dev"]);
  });

  it("counts guard conflicts and failures without retrying in the tick", async () => {
    const writes: string[] = [];
    const service = createFactoryDeferWakeService(deps({
      readSnapshot: async () => view([
        issue("conflict", "deferred", "2026-11-23T00:00:00Z"),
        issue("failure", "deferred", "2026-11-23T00:00:00Z"),
      ]),
      write: async (_workspace, request) => {
        if (request.kind === "wake") writes.push(request.id);
        return request.kind === "wake" && request.id === "conflict"
          ? conflict()
          : {
              ok: false,
              error: new FactoryReadError("command_failed", "failed"),
              durationMs: 1,
            };
      },
    }));

    await expect(service.tick()).resolves.toMatchObject({ woke: 0, conflicts: 1, failed: 1 });
    expect(writes).toEqual(["conflict", "failure"]);
  });

  it("stops when the live auto-wake switch is off", async () => {
    let enabled = true;
    let writes = 0;
    const service = createFactoryDeferWakeService(deps({
      enabled: () => enabled,
      readSnapshot: async () => view([issue("ob-1", "deferred", "2026-11-23T00:00:00Z")]),
      write: async () => {
        writes += 1;
        return { ok: true, value: {}, durationMs: 1 };
      },
    }));
    await service.tick();
    expect(writes).toBe(1);
    enabled = false;
    await service.tick();
    expect(writes).toBe(1);
  });

  it("skips workspaces without write access and reports the condition once", async () => {
    const logs: string[] = [];
    let reads = 0;
    const service = createFactoryDeferWakeService(deps({
      canWrite: () => false,
      readSnapshot: async () => { reads += 1; return view([]); },
      log: (_level, message) => logs.push(message),
    }));
    await expect(service.tick()).resolves.toMatchObject({ skippedNoWriteAccess: 1 });
    await service.tick();
    expect(reads).toBe(0);
    expect(logs.filter((line) => line.includes("no write access"))).toHaveLength(1);
  });

  it("skips unhealthy snapshots", async () => {
    let writes = 0;
    const service = createFactoryDeferWakeService(deps({
      readSnapshot: async () => view([issue("ob-1", "deferred", "2026-11-23T00:00:00Z")], "stale"),
      write: async () => { writes += 1; return { ok: true, value: {}, durationMs: 1 }; },
    }));
    await expect(service.tick()).resolves.toMatchObject({ skippedUnhealthy: 1, woke: 0 });
    expect(writes).toBe(0);
  });

  it("schedules independently and uses the configured polling interval", async () => {
    const scheduled: Array<{ id: string; everyMs: number; delayMs: number; run: () => unknown }> = [];
    const service = createFactoryDeferWakeService(deps());
    await service.startService({
      scheduler: {
        signal: new AbortController().signal,
        schedule: (params) => {
          scheduled.push(params as typeof scheduled[number]);
          return { cancel: () => undefined, stop: async () => undefined };
        },
      },
    });
    expect(scheduled[0]).toMatchObject({
      id: "factory-defer-wake-tick",
      everyMs: 60_000,
      delayMs: 0,
    });
    await service.stopService();
  });
});
