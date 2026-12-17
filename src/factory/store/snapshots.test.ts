import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FactoryReadError, type FactoryReadRequest, type FactoryReadResult } from "./runner.ts";
import { createCachedFactoryRepository } from "./repository.ts";
import {
  FactorySnapshotService,
  SnapshotServiceClosedError,
  type SnapshotServiceBudgets,
  type SnapshotView,
} from "./snapshots.ts";
import type { ReadySource } from "./ready.ts";
import { WorkspaceRegistry, type FactoryStoreReader } from "./workspaces.ts";
import { repositoryFor } from "../test-support/repository.ts";

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bd-1.3.4");
const LIST = JSON.parse(readFileSync(join(FIXTURES, "list.json"), "utf8")) as unknown;

function listWithAssignee(assignee: string): unknown {
  return (LIST as Array<Record<string, unknown>>).map((row, index) =>
    row.id === "fx-b1.1" ? { ...row, assignee } : row,
  );
}

function listWithStatus(status: string): unknown {
  return (LIST as Array<Record<string, unknown>>).map((row) =>
    row.id === "fx-b1.1" ? { ...row, status, updated_at: "2026-01-02T00:00:00Z" } : row,
  );
}

function issueOf(view: SnapshotView, id: string): Record<string, unknown> | undefined {
  for (const board of view.boards) {
    for (const column of board.columns) {
      const found = column.issues.find((issue) => issue.id === id);
      if (found) return found as unknown as Record<string, unknown>;
    }
  }
  return view.unfiled.find((issue) => issue.id === id) as unknown as
    | Record<string, unknown>
    | undefined;
}

let scratch: string;

function makeRoot(name: string): { root: string; ticketsDir: string } {
  const root = join(scratch, name);
  const ticketsDir = join(root, ".beads");
  mkdirSync(ticketsDir, { recursive: true });
  return { root, ticketsDir };
}

class StubReader implements FactoryStoreReader {
  readonly listCalls: string[] = [];
  /** Every command the service asked for, in order. */
  readonly commands: FactoryReadRequest["command"][] = [];
  readonly roots = new Map<string, string>();
  readonly ticketsDirs = new Map<string, string>();
  readonly projectIds = new Map<string, string>();
  readonly failures = new Map<FactoryReadRequest["command"], FactoryReadError>();
  listImpl: (workspaceId: string) => unknown = () => LIST;
  readyImpl: (workspaceId: string) => unknown = () => LIST;

  async read<T>(workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
    this.commands.push(request.command);
    const wrap = (value: unknown): FactoryReadResult<T> => ({
      ok: true,
      value: value as T,
      durationMs: 1,
    });
    const fail = (code: string, message: string): FactoryReadResult<T> => ({
      ok: false,
      error: new FactoryReadError(code as never, message),
      durationMs: 1,
    });

    const injected = this.failures.get(request.command);
    if (injected) return { ok: false, error: injected, durationMs: 1 };

    const ticketsDir = this.ticketsDirs.get(workspaceId);
    const projectId =
      this.projectIds.get(workspaceId) ?? "abcdef01-1111-4111-8111-111111111111";
    if (!ticketsDir) return fail("unknown_workspace", "missing stub workspace");

    if (request.command === "where") {
      return wrap({
        path: ticketsDir,
        prefix: "fx",
        schema_version: 1,
      });
    }
    if (request.command === "context") {
      return wrap({
        bd_version: "1.3.4",
        beads_dir: ticketsDir,
        dolt_mode: "server",
        is_redirected: false,
        is_worktree: false,
        project_id: projectId,
        schema_version: 1,
      });
    }
    if (request.command === "list") {
      this.listCalls.push(workspaceId);
      try {
        return wrap(await this.listImpl(workspaceId));
      } catch (error) {
        if (error instanceof FactoryReadError) return fail(error.code, error.message);
        return fail("command_failed", String(error));
      }
    }
    if (request.command === "ready") {
      try {
        return wrap(await this.readyImpl(workspaceId));
      } catch (error) {
        if (error instanceof FactoryReadError) return fail(error.code, error.message);
        return fail("command_failed", String(error));
      }
    }
    return fail("invalid_request", "stub does not serve this command");
  }
}

function serviceFor(
  reader: StubReader,
  workspaces: Record<string, string>,
  budgets: Partial<SnapshotServiceBudgets> = {},
  readiness?: ReadySource,
): FactorySnapshotService {
  const registry = WorkspaceRegistry.create({ executable: "bd", workspaces });
  return new FactorySnapshotService({
    registry,
    reader,
    budgets,
    ...(readiness ? { readiness } : {}),
  });
}

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "factory-snapshots-"));
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("snapshot cache", () => {
  it("drops the cached view on invalidate and refetches on the next read", async () => {
    const { root, ticketsDir } = makeRoot("invalidate");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.listImpl = () => listWithAssignee("");
    const service = serviceFor(reader, { ws: root });

    const first = await service.read("ws");
    expect(issueOf(first, "fx-b1.1")?.assignee).toBeUndefined();

    reader.listImpl = () => listWithAssignee("programador");
    service.invalidate("ws");
    const next = await service.read("ws");

    expect(issueOf(next, "fx-b1.1")?.assignee).toBe("programador");
    expect(reader.listCalls).toEqual(["ws", "ws"]);
    await service.stop();
  });

  it("serves the last view as stale while a soft invalidation refreshes", async () => {
    const { root, ticketsDir } = makeRoot("soft-invalidate");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.listImpl = () => listWithAssignee("");
    const service = serviceFor(reader, { ws: root });
    const first = await service.read("ws", "viewer");
    const observer = vi.fn();
    service.observe(observer);

    let release!: (value: unknown) => void;
    reader.listImpl = () => new Promise((resolve) => { release = resolve; });
    service.invalidateSoft("ws");

    const during = await service.read("ws", "viewer");
    expect(during).toMatchObject({
      health: "stale",
      source: "cache",
      generation: first.generation,
      boards: first.boards,
    });
    expect(during.readyIds).toBeUndefined();
    expect(observer).not.toHaveBeenCalled();

    for (let index = 0; index < 50 && !release; index += 1) await Promise.resolve();
    release(listWithAssignee("programador"));
    const live = await service.refresh("ws");
    expect(live).toMatchObject({ health: "ok", source: "live" });
    expect(issueOf(live, "fx-b1.1")?.assignee).toBe("programador");
    expect(observer).toHaveBeenCalledOnce();
    await service.stop();
  });

  it("retries a refresh when another write lands while it is in flight", async () => {
    const { root, ticketsDir } = makeRoot("soft-invalidate-inflight");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.listImpl = () => listWithAssignee("");
    const service = serviceFor(reader, { ws: root });
    await service.read("ws");

    let release!: (value: unknown) => void;
    reader.listImpl = () => new Promise((resolve) => { release = resolve; });
    const refreshing = service.refresh("ws");
    for (let index = 0; index < 50 && !release; index += 1) await Promise.resolve();

    reader.listImpl = () => listWithAssignee("programador");
    service.invalidateSoft("ws");
    release(listWithAssignee(""));

    const live = await refreshing;
    expect(issueOf(live, "fx-b1.1")?.assignee).toBe("programador");
    expect(live).toMatchObject({ health: "ok", source: "live" });
    expect(reader.listCalls).toEqual(["ws", "ws", "ws"]);
    await service.stop();
  });

  it("keeps a watcher-dirtied view when its refresh fails", async () => {
    const { root, ticketsDir } = makeRoot("soft-invalidate-failure");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    const service = serviceFor(reader, { ws: root });
    const good = await service.read("ws");
    service.invalidateSoft("ws");
    reader.listImpl = () => {
      throw new FactoryReadError("timeout", "bd exceeded the budget");
    };

    const stale = await service.refresh("ws");
    expect(stale).toMatchObject({ health: "stale", source: "cache" });
    expect(stale.boards).toEqual(good.boards);
    expect(stale.readyIds).toBeUndefined();
    expect(stale.lastError?.code).toBe("timeout");
    await service.stop();
  });

  it("keeps the last good view when a refresh after a hard invalidation fails", async () => {
    const { root, ticketsDir } = makeRoot("invalidate-failure");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    const service = serviceFor(reader, { ws: root });
    const good = await service.read("ws");
    service.invalidate("ws");
    reader.listImpl = () => {
      throw new FactoryReadError("timeout", "bd exceeded the budget");
    };

    const retained = await service.read("ws");
    expect(retained).toMatchObject({ health: "stale", source: "cache" });
    expect(retained.boards).toEqual(good.boards);
    expect(retained.readyIds).toBeUndefined();
    expect(retained.lastError?.code).toBe("timeout");
    await service.stop();
  });

  it("discards a list read that crossed an invalidate", async () => {
    const { root, ticketsDir } = makeRoot("invalidate-inflight");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    let release!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      release = resolve;
    });
    reader.listImpl = () => deferred;
    const service = serviceFor(reader, { ws: root });

    const pending = service.read("ws");
    for (let index = 0; index < 200 && reader.listCalls.length === 0; index += 1) {
      await Promise.resolve();
    }
    expect(reader.listCalls).toEqual(["ws"]);
    reader.listImpl = () => listWithAssignee("programador");
    service.invalidate("ws");
    release(listWithAssignee(""));

    const view = await pending;
    expect(issueOf(view, "fx-b1.1")?.assignee).toBe("programador");
    expect(reader.listCalls).toEqual(["ws", "ws"]);
    await service.stop();
  });

  it("notifies observers once per published snapshot and isolates failures", async () => {
    const { root, ticketsDir } = makeRoot("observe");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    const service = serviceFor(reader, { ws: root });
    const seen: string[] = [];
    const stopThrowing = service.observe(() => {
      throw new Error("observer failed");
    });
    const stop = service.observe((view) => seen.push(`${view.workspaceId}:${view.generation}`));

    const view = await service.refresh("ws");
    expect(view.generation).toBe(1);
    expect(seen).toEqual(["ws:1"]);

    stop();
    stopThrowing();
    await service.refresh("ws");
    expect(seen).toEqual(["ws:1"]);
    await service.stop();
  });

  it("coalesces concurrent reads into one bd call", async () => {
    const { root, ticketsDir } = makeRoot("coalesce");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    let release!: (value: unknown) => void;
    const deferred = new Promise((resolve) => {
      release = resolve;
    });
    reader.listImpl = () => deferred;

    const service = serviceFor(reader, { ws: root });
    const first = service.read("ws", "viewer-a");
    const second = service.read("ws", "viewer-b");
    await vi.advanceTimersByTimeAsync(0);
    release(LIST);

    const [a, b] = await Promise.all([first, second]);
    expect(reader.listCalls).toEqual(["ws"]);
    expect(a.generation).toBe(1);
    expect(b).toEqual(a);
    await service.stop();
  });

  it("manual refresh bypasses an older repository list still in the cache", async () => {
    const { root, ticketsDir } = makeRoot("fresh-list");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.listImpl = () => listWithStatus("ready_to_integrate");
    const repository = createCachedFactoryRepository(repositoryFor(reader));
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const service = new FactorySnapshotService({ registry, reader: repository });

    await repository.read("ws", { command: "list" });
    await expect(repository.read("ws", { command: "list" })).resolves.toMatchObject({
      value: expect.arrayContaining([expect.objectContaining({
        id: "fx-b1.1",
        status: "ready_to_integrate",
      })]),
    });
    reader.listImpl = () => listWithStatus("closed");

    const [first, second] = await Promise.all([
      service.refresh("ws"),
      service.refresh("ws"),
    ]);

    expect(first).toBe(second);
    expect(first).toMatchObject({ health: "ok", source: "live", generation: 1 });
    expect(issueOf(first, "fx-b1.1")?.status).toBe("closed");
    expect(reader.listCalls).toEqual(["ws", "ws"]);
    await service.stop();
  });

  it("publishes a validated projection with diagnostics attached", async () => {
    const { root, ticketsDir } = makeRoot("publish");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root });
    const view = await service.read("ws");

    expect(view.health).toBe("ok");
    expect(view.generation).toBe(1);
    expect(view.projectId).toBe("abcdef01-1111-4111-8111-111111111111");
    expect(view.counts).toEqual({ open: 3, inProgress: 0 });
    expect(view.boards.map((board) => board.key)).toEqual(["example-board"]);
    expect(view.boards[0]!.issues).toHaveLength(2);
    expect(view.lastError).toBeUndefined();
    await service.stop();
  });

  it("names the resolved root shape in validation diagnostics", async () => {
    const root = join(scratch, "missing-store");
    mkdirSync(root);
    const service = serviceFor(new StubReader(), { ws: root });

    const view = await service.read("ws");

    expect(view.health).toBe("error");
    expect(view.lastError?.message).toContain("resolved root shape: store-root");
    await service.stop();
  });

  it("computes the ready set from the list rows without a ready read", async () => {
    const { root, ticketsDir } = makeRoot("ready");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root });
    const view = await service.read("ws");

    // LIST holds fx-b1 (open), fx-b1.1 (open, child) and fx-b1.2 (open, blocked
    // by fx-b1.1 through a blocks edge).
    expect(view.health).toBe("ok");
    expect(view.readyIds).toEqual(["fx-b1", "fx-b1.1"]);
    expect(view.readyExplanations).toEqual([
      {
        issueId: "fx-b1.2",
        code: "blocked",
        detail: "blocked by fx-b1.1",
        blockers: [{ id: "fx-b1.1", title: "Example task one" }],
      },
    ]);
    expect(view.readyError).toBeUndefined();
    expect(reader.commands).not.toContain("ready");
    expect(reader.commands.filter((command) => command !== "version")).toEqual([
      "where",
      "context",
      "list",
    ]);
    await service.stop();
  });

  it("reports incomplete rows instead of guessing a partial ready set", async () => {
    const { root, ticketsDir } = makeRoot("ready-incomplete");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.listImpl = () => [
      ...(LIST as unknown[]),
      { id: "broken", title: "no status" },
    ];

    const service = serviceFor(reader, { ws: root });
    const view = await service.read("ws");

    expect(view.health).toBe("ok");
    expect(view.readyIds).toBeUndefined();
    expect(view.readyError?.code).toBe("readiness_incomplete");
    await service.stop();
  });

  it("keeps the board readable and reports a failed fallback ready read explicitly", async () => {
    const { root, ticketsDir } = makeRoot("ready-failure");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.readyImpl = () => {
      throw new FactoryReadError("timeout", "bd ready exceeded the budget");
    };

    const service = serviceFor(reader, { ws: root }, {}, "bd");
    const view = await service.read("ws");

    // The board is still a board; selection must not pretend readiness is empty.
    expect(view.health).toBe("ok");
    expect(view.boards.map((board) => board.key)).toEqual(["example-board"]);
    expect(view.readyIds).toBeUndefined();
    expect(view.readyError).toEqual({ code: "timeout", message: expect.any(String) });
    expect(reader.commands).toContain("ready");
    await service.stop();
  });

  it("uses bd ready only when the rollout fallback is selected", async () => {
    const { root, ticketsDir } = makeRoot("ready-fallback");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.readyImpl = () => [(LIST as Array<{ id: string }>)[0]];

    const service = serviceFor(reader, { ws: root }, {}, "bd");
    const view = await service.read("ws");

    expect(view.readyIds).toEqual(["fx-b1"]);
    expect(view.readyError).toBeUndefined();
    await service.stop();
  });

  it("keeps the last good snapshot visible as stale after a failure", async () => {
    const { root, ticketsDir } = makeRoot("stale");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root });
    const good = await service.read("ws");
    reader.listImpl = () => {
      throw new FactoryReadError("timeout", "bd exceeded the budget");
    };

    const stale = await service.refresh("ws");
    expect(stale.health).toBe("stale");
    expect(stale.boards).toEqual(good.boards);
    expect(stale.generation).toBe(good.generation);
    expect(stale.lastError).toEqual({ code: "timeout", message: expect.any(String) });
    await service.stop();
  });

  it("keeps the last good snapshot when store verification times out", async () => {
    const { root, ticketsDir } = makeRoot("stale-verification");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root });
    const good = await service.read("ws");
    reader.failures.set("where", new FactoryReadError("timeout", "bd where exceeded the budget"));

    const stale = await service.refresh("ws");
    expect(stale.health).toBe("stale");
    expect(stale.boards).toEqual(good.boards);
    expect(stale.generation).toBe(good.generation);
    expect(stale.lastError).toEqual({
      code: "timeout",
      message: expect.stringMatching(/timed out; retrying/),
    });
    await service.stop();
  });

  it("reports an invalid store distinctly after a good snapshot", async () => {
    const { root, ticketsDir } = makeRoot("invalid-verification");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root });
    const good = await service.read("ws");
    reader.projectIds.set("ws", "");

    const stale = await service.refresh("ws");
    expect(stale.health).toBe("stale");
    expect(stale.boards).toEqual(good.boards);
    expect(stale.lastError?.code).toBe("invalid_store_payload");
    await service.stop();
  });

  it("reports a first-load failure as an error, not an empty board", async () => {
    const { root, ticketsDir } = makeRoot("first-error");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.listImpl = () => {
      throw new FactoryReadError("row_limit", "too many rows");
    };

    const service = serviceFor(reader, { ws: root });
    const view = await service.read("ws");

    expect(view.health).toBe("error");
    expect(view.boards).toEqual([]);
    expect(view.generation).toBe(0);
    expect(view.lastError?.code).toBe("row_limit");
    await service.stop();
  });

  it("marks a snapshot stale when it ages past the threshold", async () => {
    const { root, ticketsDir } = makeRoot("aged");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root }, { staleAfterMs: 1_000 });
    const fresh = await service.read("ws", "viewer");
    expect(fresh.health).toBe("ok");

    await vi.advanceTimersByTimeAsync(1_500);
    const aged = await service.read("ws", "viewer");
    expect(aged.health).toBe("stale");
    await service.stop();
  });
});

describe("polling and leases", () => {
  it("polls while a lease is held and stops after it expires", async () => {
    const { root, ticketsDir } = makeRoot("poll");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root }, { leaseTtlMs: 120_000 });
    await service.read("ws", "viewer");
    expect(reader.listCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.listCalls).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.listCalls).toHaveLength(3);

    service.release("ws", "viewer");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(reader.listCalls).toHaveLength(3);
    await service.stop();
  });

  it("backs off after a failed poll", async () => {
    const { root, ticketsDir } = makeRoot("backoff");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    let fail = true;
    reader.listImpl = () => {
      if (fail) throw new FactoryReadError("timeout", "timed out");
      return LIST;
    };

    const service = serviceFor(reader, { ws: root }, { leaseTtlMs: 300_000 });
    const first = await service.read("ws", "viewer");
    expect(first.health).toBe("error");

    // First failure doubles the 30 s interval: no call at 30 s, one at 60 s.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.listCalls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(reader.listCalls).toHaveLength(2);

    fail = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(reader.listCalls).toHaveLength(3);
    const recovered = await service.read("ws", "viewer");
    expect(recovered.health).toBe("ok");
    await service.stop();
  });

  it("does not poll without a viewer lease", async () => {
    const { root, ticketsDir } = makeRoot("manual");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);

    const service = serviceFor(reader, { ws: root });
    await service.refresh("ws");
    expect(reader.listCalls).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(reader.listCalls).toHaveLength(1);
    await service.stop();
  });
});

describe("cache boundaries", () => {
  it("clears cached data when the store identity changes", async () => {
    const { root, ticketsDir } = makeRoot("identity");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    reader.projectIds.set("ws", "aaaaaaaa-1111-4111-8111-111111111111");

    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const service = new FactorySnapshotService({ registry, reader });
    const first = await service.read("ws");
    expect(first.generation).toBe(1);

    reader.projectIds.set("ws", "bbbbbbbb-1111-4111-8111-111111111111");
    const second = await service.refresh("ws");
    expect(second.projectId).toBe("bbbbbbbb-1111-4111-8111-111111111111");
    expect(second.generation).toBe(1);

    // After the switch, a failure must not resurrect the previous store's data.
    reader.listImpl = () => {
      throw new FactoryReadError("timeout", "timed out");
    };
    reader.projectIds.set("ws", "cccccccc-1111-4111-8111-111111111111");
    const failed = await service.refresh("ws");
    expect(failed.health).toBe("error");
    expect(failed.boards).toEqual([]);
    await service.stop();
  });

  it("keeps workspaces isolated", async () => {
    const alpha = makeRoot("alpha");
    const beta = makeRoot("beta");
    const reader = new StubReader();
    reader.ticketsDirs.set("alpha", alpha.ticketsDir);
    reader.ticketsDirs.set("beta", beta.ticketsDir);
    reader.projectIds.set("alpha", "aaaaaaaa-1111-4111-8111-111111111111");
    reader.projectIds.set("beta", "bbbbbbbb-1111-4111-8111-111111111111");
    reader.listImpl = (workspaceId) => (workspaceId === "beta" ? [] : LIST);

    const service = serviceFor(reader, { alpha: alpha.root, beta: beta.root });
    const [a, b] = await Promise.all([service.read("alpha"), service.read("beta")]);

    expect(a.boards).toHaveLength(1);
    expect(b.boards).toEqual([]);
    expect(a.generation).toBe(1);
    expect(b.generation).toBe(1);
    expect(reader.listCalls.sort()).toEqual(["alpha", "beta"]);
    await service.stop();
  });

  it("keeps identical ids, board keys and prefixes isolated across repeated refreshes", async () => {
    const alpha = makeRoot("same-alpha");
    const beta = makeRoot("same-beta");
    const reader = new StubReader();
    reader.ticketsDirs.set("alpha", alpha.ticketsDir);
    reader.ticketsDirs.set("beta", beta.ticketsDir);
    reader.projectIds.set("alpha", "aaaaaaaa-1111-4111-8111-111111111111");
    reader.projectIds.set("beta", "bbbbbbbb-1111-4111-8111-111111111111");
    reader.listImpl = (workspaceId) => (LIST as Array<Record<string, unknown>>).map((row) => ({
      ...row,
      title: row.id === "fx-b1.1" ? `${workspaceId} issue` : row.title,
      status: row.id === "fx-b1.1" && workspaceId === "beta" ? "in_progress" : row.status,
    }));

    const service = serviceFor(reader, { alpha: alpha.root, beta: beta.root });
    const alphaFirst = await service.read("alpha");
    const betaFirst = await service.refresh("beta");
    const alphaAgain = await service.refresh("alpha");

    expect(issueOf(alphaFirst, "fx-b1.1")).toMatchObject({ title: "alpha issue", status: "open" });
    expect(issueOf(betaFirst, "fx-b1.1")).toMatchObject({ title: "beta issue", status: "in_progress" });
    expect(issueOf(alphaAgain, "fx-b1.1")).toMatchObject({ title: "alpha issue", status: "open" });
    expect(alphaAgain.projectId).not.toBe(betaFirst.projectId);
    await service.stop();
  });

  it("rejects unknown workspaces and closed service reads", async () => {
    const { root, ticketsDir } = makeRoot("guard");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    const service = serviceFor(reader, { ws: root });

    await expect(service.read("nope")).rejects.toMatchObject({ code: "unknown_workspace" });

    await service.stop();
    await expect(service.read("ws")).rejects.toBeInstanceOf(SnapshotServiceClosedError);
    await expect(service.stop()).resolves.toBeUndefined();
  });
});

describe("snapshot publication under continuous store writes", () => {
  it("publishes after a bounded retry instead of starving behind every burst", async () => {
    const { root, ticketsDir } = makeRoot("bursty");
    const reader = new StubReader();
    reader.ticketsDirs.set("ws", ticketsDir);
    const service = serviceFor(reader, { ws: root });
    const published: SnapshotView[] = [];
    service.observe((view) => published.push(view));

    await service.read("ws");
    published.length = 0;

    // Every read in this refresh crosses a watcher burst, exactly what a busy
    // store does while agents write: the epoch moves after the read began.
    let bursts = 0;
    reader.listImpl = () => {
      if (bursts < 8) {
        bursts += 1;
        service.invalidateSoft("ws");
      }
      return LIST;
    };

    const first = await service.refresh("ws");

    // Bounded: the read retries once and publishes rather than looping behind
    // the write stream, so observers (and the client push hint) still fire.
    expect(bursts).toBe(2);
    expect(published).toHaveLength(1);
    expect(published[0]!.generation).toBe(first.generation);

    reader.listImpl = () => LIST;
    const second = await service.refresh("ws");
    expect(published).toHaveLength(2);
    expect(second.generation).toBeGreaterThan(first.generation);

    await service.stop();
  });
});
