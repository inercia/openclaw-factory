import { expect, it, vi } from "vitest";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { FactoryRepository } from "../store/repository.ts";
import { FactoryReadError } from "../store/runner.ts";
import { readPersistedState } from "./scheduler-state.ts";
import {
  boundDependencyUnblockRecords,
  dependencyUnblockEpisodeId,
  reconcileDependencyUnblocks,
  type DependencyUnblockEpisodeRecord,
} from "./scheduler-dependency-unblock.ts";

const ok = (value: unknown) => ({ ok: true as const, value, durationMs: 1 });

function row(id: string, status = "blocked", assignee = "programador") {
  return {
    id,
    title: id,
    issue_type: "task",
    status,
    priority: 1,
    assignee,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    metadata: {},
  };
}

function comment(id: string, text: string) {
  return { id, text, author: "programador", created_at: "2026-01-01T00:00:01.000Z" };
}

function fixture(options: {
  readonly dependents?: readonly { id: string; blockers: readonly string[] }[];
  readonly targets?: readonly { id: string; status: string }[];
  readonly active?: boolean;
} = {}) {
  const dependents = options.dependents ?? [{ id: "ob-1", blockers: ["ob-2"] }];
  const statuses = new Map(dependents.map((entry) => [entry.id, "blocked"]));
  const targets = new Map((options.targets ?? [{ id: "ob-2", status: "closed" }])
    .map((entry) => [entry.id, entry.status]));
  const comments = new Map(dependents.map((entry) => [entry.id, [
    comment(`${entry.id}-comment`, `PROGRESS: BLOCKED: ON-TICKETS: ${entry.blockers.join(", ")}`),
  ]]));
  const records = new Map<string, DependencyUnblockEpisodeRecord>();
  const readFresh = vi.fn(async (_workspaceId, request) => {
    if (request.command === "comments") return ok(comments.get(request.id) ?? []);
    if (request.command === "show") {
      const status = statuses.get(request.id) ?? targets.get(request.id) ?? "open";
      return ok([row(request.id, status)]);
    }
    if (request.command === "list") {
      return ok([
        ...[...statuses].map(([id, status]) => row(id, status)),
        ...[...targets].map(([id, status]) => row(id, status)),
      ]);
    }
    throw new Error(`unexpected fresh read: ${request.command}`);
  });
  const readComments = vi.fn(async (_workspaceId: string, id: string) => ok(comments.get(id) ?? []));
  const write = vi.fn(async (_workspaceId, request) => {
    if (request.kind === "status") {
      if (statuses.get(request.id) !== request.expectedStatus) {
        return { ok: false as const, error: new FactoryReadError("conflict", "stale"), durationMs: 1 };
      }
      statuses.set(request.id, request.status);
    }
    return ok({});
  });
  const persist = vi.fn(async () => true);
  const repository = { readFresh, write } as unknown as FactoryRepository;
  const cards = dependents.map((entry): PassCard => ({
    id: entry.id,
    title: entry.id,
    status: "blocked",
    createdAt: 0,
  }));
  const run = () => reconcileDependencyUnblocks({
    repository,
    workspaceId: "store",
    scopeCards: cards,
    records,
    persist,
    enabled: () => true,
    isCurrent: () => true,
    readLinks: async () => options.active ? new Map([["link", {
      key: "link",
      hasActiveRun: true,
      link: { workspaceId: "store", ticketId: dependents[0]!.id },
    }]]) : new Map(),
    invalidate: vi.fn(),
    now: () => 1_700_000_000_000,
    log: vi.fn(),
  });
  return { run, records, statuses, targets, comments, readFresh, readComments, write, persist };
}

it("reserves durably, performs one guarded open transition, and records release", async () => {
  const f = fixture();
  const summary = await f.run();
  expect(summary).toMatchObject({ planned: 1, released: 1, failed: 0 });
  expect(f.persist).toHaveBeenCalledTimes(2);
  const status = f.write.mock.calls.map(([, request]) => request).find((request) => request.kind === "status");
  expect(status).toEqual(expect.objectContaining({
    id: "ob-1",
    status: "open",
    expectedStatus: "blocked",
    expectedAssignee: "programador",
  }));
  const id = dependencyUnblockEpisodeId("store", "ob-1", "ob-1-comment");
  expect(f.records.get(id)?.state).toBe("consumed");
  expect(f.write).toHaveBeenCalledWith("store", {
    kind: "comment",
    id: "ob-1",
    text: "PROGRESS: BLOCKED: RELEASED: ob-1-comment",
  });

  await f.run();
  expect(f.write.mock.calls.filter(([, request]) => request.kind === "status")).toHaveLength(1);
});

it("reconciles a reserved episode without a second transition", async () => {
  for (const status of ["open", "blocked"]) {
    const f = fixture();
    const id = dependencyUnblockEpisodeId("store", "ob-1", "ob-1-comment");
    f.records.set(id, {
      id,
      workspaceId: "store",
      ticketId: "ob-1",
      sourceCommentId: "ob-1-comment",
      ticketIds: ["ob-2"],
      state: "reserved",
      reservedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    f.statuses.set("ob-1", status);
    await f.run();
    expect(f.write).not.toHaveBeenCalled();
    expect(f.records.get(id)?.state).toBe(status === "open" ? "consumed" : "unresolved");
  }
});

it("re-reads an uncertain status write before classifying it", async () => {
  const changed = fixture();
  changed.write.mockImplementationOnce(async () => {
    changed.statuses.set("ob-1", "open");
    throw new Error("connection lost after write");
  });
  await changed.run();
  const id = dependencyUnblockEpisodeId("store", "ob-1", "ob-1-comment");
  expect(changed.records.get(id)?.state).toBe("consumed");
  expect(changed.write).toHaveBeenCalledTimes(1);

  const unknown = fixture();
  unknown.write.mockImplementationOnce(async () => {
    throw new Error("connection lost before write confirmation");
  });
  await unknown.run();
  expect(unknown.records.get(id)?.state).toBe("unresolved");
  expect(unknown.statuses.get("ob-1")).toBe("blocked");
});

it("authorizes only distinct fresh comment episodes across a complete loop", async () => {
  const f = fixture();
  await f.run();
  expect(f.statuses.get("ob-1")).toBe("open");

  f.statuses.set("ob-1", "blocked");
  await f.run();
  expect(f.statuses.get("ob-1")).toBe("blocked");
  expect(f.write.mock.calls.filter(([, request]) => request.kind === "status")).toHaveLength(1);

  f.comments.set("ob-1", [
    comment("zz-human-report", "PROGRESS: BLOCKED: TEXT: waiting for a person"),
    comment("ob-1-comment", "PROGRESS: BLOCKED: ON-TICKETS: ob-2"),
  ]);
  await f.run();
  expect(f.statuses.get("ob-1")).toBe("blocked");

  f.comments.set("ob-1", [
    comment("zzz-new-dependency-report", "PROGRESS: BLOCKED: ON-TICKETS: ob-2, OB-2"),
    comment("zz-human-report", "PROGRESS: BLOCKED: TEXT: waiting for a person"),
    comment("ob-1-comment", "PROGRESS: BLOCKED: ON-TICKETS: ob-2"),
  ]);
  await f.run();
  expect(f.statuses.get("ob-1")).toBe("open");
  expect(f.write.mock.calls.filter(([, request]) => request.kind === "status")).toHaveLength(2);
  expect(f.records.get(dependencyUnblockEpisodeId("store", "ob-1", "zzz-new-dependency-report"))?.state)
    .toBe("consumed");
});

it.each(["pinned", "open", "in_progress", "deferred", "missing"])(
  "does not treat a %s blocker as closed",
  async (status) => {
    const f = fixture({ targets: status === "missing" ? [] : [{ id: "ob-2", status }] });
    const summary = await f.run();
    expect(summary.waiting).toBe(1);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.statuses.get("ob-1")).toBe("blocked");
  },
);

it("fails closed when comments, reservation persistence, or the final guard fail", async () => {
  const unreadable = fixture();
  unreadable.readFresh.mockImplementation(async (_workspaceId, request) => {
    if (request.command === "comments") throw new Error("comments unavailable");
    return ok(request.command === "list" ? [] : [row("ob-1")]);
  });
  expect((await unreadable.run()).failed).toBe(1);
  expect(unreadable.write).not.toHaveBeenCalled();

  for (const failure of [false, new Error("state write failed")]) {
    const persistence = fixture();
    if (failure === false) persistence.persist.mockResolvedValueOnce(false);
    else persistence.persist.mockRejectedValueOnce(failure);
    expect((await persistence.run()).failed).toBe(1);
    expect(persistence.write).not.toHaveBeenCalled();
    expect(persistence.records.size).toBe(0);
  }

  const conflicted = fixture();
  conflicted.write.mockImplementationOnce(async () => ({
    ok: false as const,
    error: new FactoryReadError("conflict", "another scheduler won"),
    durationMs: 1,
  }));
  const summary = await conflicted.run();
  expect(summary.conflicted).toBe(1);
  expect(conflicted.statuses.get("ob-1")).toBe("blocked");
  expect(conflicted.write.mock.calls.filter(([, request]) => request.kind === "status")).toHaveLength(1);
});

it("does not retry a confirmed transition when release-comment persistence fails", async () => {
  const f = fixture();
  f.write.mockImplementation(async (_workspaceId, request) => {
    if (request.kind === "status") {
      f.statuses.set(request.id, request.status);
      return ok({});
    }
    return {
      ok: false as const,
      error: new FactoryReadError("write_failed", "release unavailable"),
      durationMs: 1,
    };
  });
  const summary = await f.run();
  expect(summary.released).toBe(1);
  expect(f.records.get(dependencyUnblockEpisodeId("store", "ob-1", "ob-1-comment"))?.state)
    .toBe("consumed");

  f.statuses.set("ob-1", "blocked");
  await f.run();
  expect(f.write.mock.calls.filter(([, request]) => request.kind === "status")).toHaveLength(1);
});

it("does not write for active sessions, cycles, self references, or non-closed targets", async () => {
  const active = fixture({ active: true });
  await active.run();
  expect(active.write).not.toHaveBeenCalled();

  const cyclic = fixture({
    dependents: [
      { id: "ob-1", blockers: ["ob-2"] },
      { id: "ob-2", blockers: ["ob-1"] },
    ],
    targets: [],
  });
  await cyclic.run();
  expect(cyclic.write).not.toHaveBeenCalled();

  for (const value of [
    { blockers: ["ob-1"], target: { id: "ob-2", status: "closed" } },
    { blockers: ["ob-2"], target: { id: "ob-2", status: "open" } },
  ]) {
    const invalid = fixture({
      dependents: [{ id: "ob-1", blockers: value.blockers }],
      targets: [value.target],
    });
    await invalid.run();
    expect(invalid.write).not.toHaveBeenCalled();
  }
});

it("bounds dependency-unblock state records by size while retaining the newest", () => {
  const records: DependencyUnblockEpisodeRecord[] = Array.from({ length: 100 }, (_, index) => ({
    id: dependencyUnblockEpisodeId("store", `ob-${index}`, `comment-${index}`),
    workspaceId: "store",
    ticketId: `ob-${index}`,
    sourceCommentId: `comment-${index}`,
    ticketIds: Array.from({ length: 64 }, (_, id) => `ob-${index}-${id}-${"x".repeat(100)}`),
    state: "consumed",
    reservedAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  }));
  const bounded = boundDependencyUnblockRecords(records);
  expect(bounded.at(-1)?.id).toBe(records.at(-1)!.id);
  expect(new TextEncoder().encode(JSON.stringify(bounded)).byteLength).toBeLessThanOrEqual(16 * 1024);
});

it("round-trips bounded dependency-unblock records in scheduler state", () => {
  const id = dependencyUnblockEpisodeId("store", "ob-1", "comment-1");
  const state = readPersistedState({
    version: 1,
    token: "scheduler:token",
    intent: null,
    tracked: [],
    reservations: [],
    dependencyUnblockRecords: [{
      id,
      workspaceId: "store",
      ticketId: "ob-1",
      sourceCommentId: "comment-1",
      ticketIds: ["ob-2"],
      state: "reserved",
      reservedAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    }],
    updatedAt: "2026-01-01T00:00:00.000Z",
  });
  expect(state?.dependencyUnblockRecords).toEqual([expect.objectContaining({ id, state: "reserved" })]);
});
