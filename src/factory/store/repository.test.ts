import { describe, expect, it, vi } from "vitest";

import {
  createFactoryRepository,
  createCachedFactoryRepository,
  type FactoryBodyResult,
  type FactoryRepository,
} from "./repository.ts";
import {
  FactoryReadError,
  type FactoryReadRequest,
  type FactoryReadResult,
  type FactoryWriteResult,
} from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";
import type { StoreChange, StoreChangeSignal } from "./store-signal.ts";
import type { FactoryStoreReader } from "./workspaces.ts";
import { storeClientFor } from "../test-support/store-client.ts";

function readerReturning(result: FactoryReadResult<unknown>): FactoryStoreReader {
  return { read: vi.fn(async () => result) } as unknown as FactoryStoreReader;
}

function writerReturning(result: FactoryWriteResult) {
  return { write: vi.fn(async () => result) };
}

const SHOW_OK: FactoryReadResult<unknown> = {
  ok: true,
  value: [{ id: "ob-1", updated_at: "2026-11-19T10:00:00Z" }],
  durationMs: 1,
};
const READ_OK: FactoryReadResult<unknown> = { ok: true, value: [], durationMs: 1 };

function bodyResult(overrides: Partial<FactoryBodyResult> = {}): FactoryBodyResult {
  return { show: SHOW_OK, ...overrides };
}

function fakeRepository(): FactoryRepository {
  return {
    read: vi.fn(async () => READ_OK),
    body: vi.fn(async () => bodyResult()),
    comments: vi.fn(async () => READ_OK),
    children: vi.fn(async () => READ_OK),
    write: vi.fn(async () => ({ ok: true, value: null, durationMs: 1 })),
    observeSnapshot: vi.fn(),
    cacheStats: vi.fn(() => []),
  } as unknown as FactoryRepository;
}

describe("FactoryRepository", () => {
  it("forwards one read with the same workspace and request", async () => {
    const result: FactoryReadResult<unknown> = {
      ok: true,
      value: { issues: [] },
      durationMs: 3,
    };
    const reader = readerReturning(result);
    const writer = writerReturning({ ok: true, value: null, durationMs: 1 });
    const repository = createFactoryRepository({
      client: storeClientFor(reader, writer.write),
    });
    const request: FactoryReadRequest = { command: "show", id: "ob-1" };

    await expect(repository.read("alpha", request)).resolves.toBe(result);
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(reader.read).toHaveBeenCalledWith("alpha", request);
  });

  it("reads only the show row for the body", async () => {
    const reader = {
      read: vi.fn(async () => ({ ok: true, value: [], durationMs: 1 })),
    } as unknown as FactoryStoreReader;
    const repository = createFactoryRepository({
      client: storeClientFor(reader),
    });

    await repository.body("alpha", "ob-1");
    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(reader.read).toHaveBeenCalledWith("alpha", { command: "show", id: "ob-1" });
  });

  it("reads comments and children separately", async () => {
    const reader = {
      read: vi.fn(async () => ({ ok: true, value: [], durationMs: 1 })),
    } as unknown as FactoryStoreReader;
    const repository = createFactoryRepository({
      client: storeClientFor(reader),
    });

    await repository.comments("alpha", "ob-1");
    await repository.children("alpha", "ob-1");
    expect(reader.read).toHaveBeenNthCalledWith(1, "alpha", { command: "comments", id: "ob-1" });
    expect(reader.read).toHaveBeenNthCalledWith(2, "alpha", { command: "children", id: "ob-1" });
  });

  it("forwards one write with the same workspace and request", async () => {
    const result: FactoryWriteResult = { ok: true, value: { id: "ob-1" }, durationMs: 2 };
    const writer = writerReturning(result);
    const repository = createFactoryRepository({
      client: storeClientFor(readerReturning(READ_OK), writer.write),
    });
    const request = {
      kind: "status",
      id: "ob-1",
      status: "in_progress",
      expectedStatus: "open",
    } as FactoryWriteRequest;

    await expect(repository.write("alpha", request)).resolves.toBe(result);
    expect(writer.write).toHaveBeenCalledTimes(1);
    expect(writer.write).toHaveBeenCalledWith("alpha", request);
  });

  it("propagates a failed read unchanged", async () => {
    const failure: FactoryReadResult<unknown> = {
      ok: false,
      error: new FactoryReadError("not_found", "Issue not found"),
      durationMs: 0,
    };
    const repository = createFactoryRepository({
      client: storeClientFor(readerReturning(failure)),
    });

    await expect(
      repository.read("alpha", { command: "show", id: "ob-missing" }),
    ).resolves.toBe(failure);
  });
});

describe("cached FactoryRepository", () => {
  it("caches and coalesces every command shape through the repository", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const read = vi.fn(async () => {
      await gate;
      return READ_OK;
    });
    const base = fakeRepository();
    vi.mocked(base.read).mockImplementation(read);
    const repository = createCachedFactoryRepository(base);

    const reads = Array.from({ length: 100 }, () =>
      repository.read("alpha", { command: "config" }),
    );
    expect(base.read).toHaveBeenCalledTimes(1);
    release!();
    await Promise.all(reads);
    await repository.read("alpha", { command: "config" });

    expect(base.read).toHaveBeenCalledTimes(1);
    expect(repository.cacheStats()[0]).toMatchObject({ hits: 1, misses: 1, coalesced: 99 });
  });

  it("bypasses a stale list cache for authoritative reads", async () => {
    const oldList: FactoryReadResult<unknown> = {
      ok: true,
      value: [{ id: "ob-1", status: "ready_to_integrate" }],
      durationMs: 1,
    };
    const freshList: FactoryReadResult<unknown> = {
      ok: true,
      value: [{ id: "ob-1", status: "closed" }],
      durationMs: 1,
    };
    const read = vi.fn()
      .mockResolvedValueOnce(oldList)
      .mockResolvedValue(freshList);
    const repository = createCachedFactoryRepository({
      read,
      write: vi.fn(),
    } as unknown as Parameters<typeof createCachedFactoryRepository>[0]);

    await expect(repository.read("alpha", { command: "list" })).resolves.toBe(oldList);
    await expect(repository.read("alpha", { command: "list" })).resolves.toBe(oldList);
    await expect(repository.readFresh("alpha", { command: "list" })).resolves.toBe(freshList);

    expect(read).toHaveBeenCalledTimes(2);
  });

  it("invalidates command results on a write but keeps them across a publication", async () => {
    const base = fakeRepository();
    vi.mocked(base.read).mockResolvedValue(READ_OK);
    const repository = createCachedFactoryRepository(base);

    await repository.read("alpha", { command: "statuses" });
    await repository.read("alpha", { command: "statuses" });
    await repository.write("alpha", {
      kind: "config",
      action: "set",
      key: "custom.delivery.targetBranch",
      value: "main",
    });
    await repository.read("alpha", { command: "statuses" });
    repository.observeSnapshot({ workspaceId: "alpha", versions: new Map() });
    await repository.read("alpha", { command: "statuses" });

    expect(base.read).toHaveBeenCalledTimes(2);
  });

  it("re-reads comments when only the comment count changed", async () => {
    const base = fakeRepository();
    const first = { ok: true, value: [{ text: "a" }], durationMs: 1 } as FactoryReadResult<unknown>;
    const second = { ok: true, value: [{ text: "a" }, { text: "b" }], durationMs: 1 } as FactoryReadResult<unknown>;
    vi.mocked(base.comments).mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const repository = createCachedFactoryRepository(base);

    await repository.body("alpha", "ob-1");
    await expect(repository.comments("alpha", "ob-1")).resolves.toBe(first);
    await expect(repository.comments("alpha", "ob-1")).resolves.toBe(first);
    expect(base.comments).toHaveBeenCalledTimes(1);

    // A bd comment does not change updated_at; the composite version does.
    repository.observeSnapshot({
      workspaceId: "alpha",
      versions: new Map([["ob-1", "2026-11-19T10:00:00Z|2"]]),
    });
    await expect(repository.comments("alpha", "ob-1")).resolves.toBe(second);
    expect(base.comments).toHaveBeenCalledTimes(2);
  });

  it.each([
    { command: "where" } as const,
    { command: "context" } as const,
    { command: "config" } as const,
    { command: "statuses" } as const,
    { command: "list" } as const,
    { command: "ready" } as const,
    { command: "blocked" } as const,
    { command: "show", id: "ob-1" } as const,
    { command: "comments", id: "ob-1" } as const,
    { command: "children", id: "ob-1" } as const,
  ])("spawns one read for repeated $command calls", async (request) => {
    const base = fakeRepository();
    vi.mocked(base.read).mockResolvedValue(READ_OK);
    const repository = createCachedFactoryRepository(base);

    await Promise.all(Array.from({ length: 100 }, () => repository.read("alpha", request)));
    expect(base.read).toHaveBeenCalledTimes(1);
    repository.observeSnapshot({ workspaceId: "alpha", versions: new Map() });
    await repository.read("alpha", request);
    expect(base.read).toHaveBeenCalledTimes(1);
  });

  it("coalesces a flood of delivery status and preview computations", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base, { deliveryTtlMs: 60_000 });
    const gitInspect = vi.fn(async () => ({ headSha: "head", targetSha: "target" }));
    const bdRead = vi.fn(async () => READ_OK);
    const status = () => repository.delivery("alpha", "ob-1", "delivery.status", async () => {
      const [bd, git] = await Promise.all([
        bdRead(),
        gitInspect(),
      ]);
      return { bd, git };
    }, (value) => `${value.git.headSha}\u0000${value.git.targetSha}`);
    const preview = () => repository.delivery("alpha", "ob-1", "integration.preview", async () => {
      const value = await status();
      return { ...value, preview: true };
    }, (value) => `${value.git.headSha}\u0000${value.git.targetSha}`);

    await Promise.all(Array.from({ length: 1000 }, (_, index) =>
      index % 2 === 0 ? status() : preview(),
    ));

    expect(bdRead).toHaveBeenCalledTimes(1);
    expect(gitInspect).toHaveBeenCalledTimes(1);
  });

  it("serves a second body read from the cache", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base);

    const first = await repository.body("alpha", "ob-1");
    const second = await repository.body("alpha", "ob-1");

    expect(second).toBe(first);
    expect(base.body).toHaveBeenCalledTimes(1);
    expect(repository.cacheStats()).toEqual([
      {
        workspaceId: "alpha",
        entries: 1,
        hits: 1,
        misses: 1,
        stale: 0,
        coalesced: 0,
        evictions: 0,
        invalidations: 0,
      },
    ]);
  });

  it("coalesces concurrent reads for the same ticket", async () => {
    let release: (value: FactoryBodyResult) => void = () => undefined;
    const base = fakeRepository();
    vi.mocked(base.body).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const repository = createCachedFactoryRepository(base);

    const first = repository.body("alpha", "ob-1");
    const second = repository.body("alpha", "ob-1");
    release(bodyResult());

    await expect(first).resolves.toBeDefined();
    await expect(second).resolves.toBeDefined();
    expect(base.body).toHaveBeenCalledTimes(1);
    expect(repository.cacheStats()[0]?.coalesced).toBe(1);
  });

  it("keeps derived delivery reads across a store publication", async () => {
    const base = fakeRepository();
    let now = 1_000;
    const repository = createCachedFactoryRepository(base, {
      now: () => now,
      deliveryTtlMs: 60_000,
    });
    let headSha = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const load = vi.fn(async () => ({ headSha }));
    const read = () => repository.delivery(
      "alpha",
      "ob-1",
      "delivery.status",
      load,
      (value) => value.headSha,
    );

    await Promise.all(Array.from({ length: 20 }, read));
    expect(load).toHaveBeenCalledTimes(1);
    now += 60_001;
    headSha = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    await expect(read()).resolves.toEqual({ headSha });
    expect(load).toHaveBeenCalledTimes(2);

    repository.observeSnapshot({ workspaceId: "alpha", versions: new Map() });
    await read();
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("keeps the store delivery policy across publications without a config read", async () => {
    const base = fakeRepository();
    let now = 1_000;
    const repository = createCachedFactoryRepository(base, {
      now: () => now,
      deliveryTtlMs: 60_000,
    });
    const load = vi.fn(async () => ({ ok: true, revision: "v1:one" }));
    const read = () => repository.delivery(
      "alpha",
      "__store__",
      "config.delivery-policy",
      load,
      (value) => value.revision,
      { usable: (value) => value.ok },
    );

    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toBeUndefined();
    await read();
    for (let index = 0; index < 25; index += 1) {
      now += 10;
      repository.observeSnapshot({
        workspaceId: "alpha",
        versions: new Map([["ob-1", "2026-11-19T10:00:" + String(index) + "Z"]]),
      });
      await read();
    }

    expect(load).toHaveBeenCalledTimes(1);
    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toEqual({ ok: true, revision: "v1:one" });
  });

  it("serves the last policy while its revalidation is in flight", async () => {
    const base = fakeRepository();
    let now = 1_000;
    const repository = createCachedFactoryRepository(base, {
      now: () => now,
      deliveryTtlMs: 60_000,
    });
    type PolicyRead = { ok: boolean; revision: string };
    const load = vi.fn(async (): Promise<PolicyRead> => ({ ok: true, revision: "v1:one" }));
    const read = () => repository.delivery(
      "alpha",
      "__store__",
      "config.delivery-policy",
      load,
      (value) => value.revision,
      { usable: (value) => value.ok },
    );

    await read();
    now += 60_001;
    let release: ((value: PolicyRead) => void) | undefined;
    load.mockImplementationOnce(
      () => new Promise<PolicyRead>((resolve) => { release = resolve; }),
    );
    const pending = read();
    const coalesced = read();

    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toEqual({ ok: true, revision: "v1:one" });
    expect(repository.peekDeliveryState("alpha", "__store__", "config.delivery-policy"))
      .toEqual({ stale: true });
    expect(load).toHaveBeenCalledTimes(2);

    release!({ ok: true, revision: "v1:two" });
    await expect(pending).resolves.toEqual({ ok: true, revision: "v1:two" });
    await coalesced;
    expect(repository.peekDeliveryState("alpha", "__store__", "config.delivery-policy"))
      .toEqual({ stale: false });
  });

  it("keeps the previous policy when a revalidation fails", async () => {
    const base = fakeRepository();
    let now = 1_000;
    const repository = createCachedFactoryRepository(base, {
      now: () => now,
      deliveryTtlMs: 60_000,
    });
    type PolicyRead =
      | { ok: true; revision: string }
      | { ok: false; code: "read_failed"; message: string };
    const usable = vi.fn(async (): Promise<PolicyRead> => ({ ok: true, revision: "v1:one" }));
    const read = (load: () => Promise<PolicyRead>) => repository.delivery(
      "alpha",
      "__store__",
      "config.delivery-policy",
      load,
      (value) => value.ok ? value.revision : "failed",
      { usable: (value) => value.ok, failure: (value) => value.ok ? undefined : value.message },
    );

    await read(usable);
    now += 60_001;
    await read(async () => ({ ok: false, code: "read_failed", message: "bd config failed" }));

    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toEqual({ ok: true, revision: "v1:one" });
    expect(repository.peekDeliveryState("alpha", "__store__", "config.delivery-policy"))
      .toEqual({ stale: true, lastError: "bd config failed" });
  });

  it("clears the store policy when the store identity changes", async () => {
    const repository = createCachedFactoryRepository(fakeRepository());
    const load = vi.fn(async () => "v1:one");
    repository.observeSnapshot({
      workspaceId: "alpha",
      projectId: "project-a",
      versions: new Map(),
    });
    await repository.delivery(
      "alpha", "__store__", "config.delivery-policy", load, (value) => value,
    );
    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toBe("v1:one");

    repository.observeSnapshot({
      workspaceId: "alpha",
      projectId: "project-b",
      versions: new Map(),
    });
    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toBeUndefined();
  });

  it("clears the store policy only for writes that change delivery configuration", async () => {
    const repository = createCachedFactoryRepository(fakeRepository());
    const load = vi.fn(async () => "v1:one");
    const read = () => repository.delivery(
      "alpha", "__store__", "config.delivery-policy", load, (value) => value,
    );
    await read();

    await repository.write("alpha", {
      kind: "status",
      id: "ob-1",
      status: "in_progress",
      expectedStatus: "open",
    } as FactoryWriteRequest);
    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toBe("v1:one");

    await repository.write("alpha", {
      kind: "config",
      action: "set",
      key: "custom.delivery.targetBranch",
      value: "main",
    });
    expect(repository.peekDelivery("alpha", "__store__", "config.delivery-policy"))
      .toBeUndefined();
  });

  it("drops a ticket's delivery parts when its version changes", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base, { deliveryTtlMs: 60_000 });
    await repository.body("alpha", "ob-1");
    const load = vi.fn(async () => ({ headSha: "aaaaaaaa" }));
    const read = () => repository.delivery(
      "alpha", "ob-1", "delivery.status", load, (value) => value.headSha,
    );
    await read();

    repository.observeSnapshot({
      workspaceId: "alpha",
      versions: new Map([["ob-1", "2026-11-20T00:00:00Z"]]),
    });
    await read();

    expect(load).toHaveBeenCalledTimes(2);
  });
  it("drops the entry on a write and reloads the next body", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base);
    await repository.body("alpha", "ob-1");

    await repository.write("alpha", {
      kind: "status",
      id: "ob-1",
      status: "in_progress",
      expectedStatus: "open",
    } as FactoryWriteRequest);
    await repository.body("alpha", "ob-1");

    expect(base.body).toHaveBeenCalledTimes(2);
    expect(repository.cacheStats()[0]?.invalidations).toBe(1);
  });

  it("invalidates only the ticket whose snapshot version changed", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base);
    await repository.body("alpha", "ob-1");
    await repository.body("alpha", "ob-2");

    repository.observeSnapshot({
      workspaceId: "alpha",
      projectId: "project-a",
      versions: new Map([
        ["ob-1", "2026-11-19T11:00:00Z|0"],
        ["ob-2", "2026-11-19T10:00:00Z|0"],
      ]),
    });
    await repository.body("alpha", "ob-1");
    await repository.body("alpha", "ob-2");

    expect(vi.mocked(base.body).mock.calls.map(([, id]) => id)).toEqual([
      "ob-1",
      "ob-2",
      "ob-1",
    ]);
  });

  it("clears the workspace cache when the store project changes", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base);
    repository.observeSnapshot({
      workspaceId: "alpha",
      projectId: "project-a",
      versions: new Map(),
    });
    await repository.body("alpha", "ob-1");

    repository.observeSnapshot({
      workspaceId: "alpha",
      projectId: "project-b",
      versions: new Map(),
    });
    await repository.body("alpha", "ob-1");

    expect(base.body).toHaveBeenCalledTimes(2);
  });

  it("serves a stale body while it refreshes in the background", async () => {
    let now = 1_000;
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base, { ttlMs: 100, now: () => now });
    const first = await repository.body("alpha", "ob-1");

    now += 500;
    const stale = await repository.body("alpha", "ob-1");
    expect(stale).toBe(first);
    await Promise.resolve();
    await Promise.resolve();

    expect(base.body).toHaveBeenCalledTimes(2);
    expect(repository.cacheStats()[0]?.stale).toBe(1);
  });

  it("does not cache a failed comments read", async () => {
    const base = fakeRepository();
    vi.mocked(base.comments).mockResolvedValue({
      ok: false,
      error: new FactoryReadError("timeout", "slow"),
      durationMs: 1,
    });
    const repository = createCachedFactoryRepository(base);

    await repository.body("alpha", "ob-1");
    await repository.comments("alpha", "ob-1");
    await repository.comments("alpha", "ob-1");
    expect(base.comments).toHaveBeenCalledTimes(2);
  });

  it("evicts the least recently used entry beyond the bound", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base, { maxEntriesPerWorkspace: 1 });
    await repository.body("alpha", "ob-1");
    await repository.body("alpha", "ob-2");
    await repository.body("alpha", "ob-1");

    expect(base.body).toHaveBeenCalledTimes(3);
    expect(repository.cacheStats()[0]?.evictions).toBe(2);
  });

  it("keeps entries isolated per workspace", async () => {
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base);
    await repository.body("alpha", "ob-1");
    await repository.body("beta", "ob-1");

    expect(base.body).toHaveBeenCalledTimes(2);
    expect(repository.cacheStats().map((entry) => entry.workspaceId)).toEqual([
      "alpha",
      "beta",
    ]);
  });

  it("keeps identical ticket ids and writes isolated across workspaces", async () => {
    const bodies = new Map([
      ["alpha", bodyResult({ show: { ok: true, value: [{ id: "same-1", title: "Alpha" }], durationMs: 1 } })],
      ["beta", bodyResult({ show: { ok: true, value: [{ id: "same-1", title: "Beta" }], durationMs: 1 } })],
    ]);
    const base = fakeRepository();
    vi.mocked(base.body).mockImplementation(async (workspaceId) => bodies.get(workspaceId)!);
    const repository = createCachedFactoryRepository(base);

    await expect(repository.body("alpha", "same-1")).resolves.toMatchObject({
      show: { value: [expect.objectContaining({ title: "Alpha" })] },
    });
    await expect(repository.body("beta", "same-1")).resolves.toMatchObject({
      show: { value: [expect.objectContaining({ title: "Beta" })] },
    });
    await repository.write("beta", {
      kind: "status",
      id: "same-1",
      status: "in_progress",
      expectedStatus: "open",
    });
    await expect(repository.body("alpha", "same-1")).resolves.toMatchObject({
      show: { value: [expect.objectContaining({ title: "Alpha" })] },
    });

    expect(base.body).toHaveBeenCalledTimes(2);
    expect(base.write).toHaveBeenCalledWith("beta", expect.objectContaining({ id: "same-1" }));
  });

  it("follows a change signal per workspace and detaches cleanly", async () => {
    const listeners = new Map<string, (change: StoreChange) => void>();
    const signal: StoreChangeSignal = {
      subscribe: (workspaceId, listener) => {
        listeners.set(workspaceId, listener);
        return () => listeners.delete(workspaceId);
      },
      generation: () => undefined,
      close: () => undefined,
    };
    const base = fakeRepository();
    const repository = createCachedFactoryRepository(base);
    const stop = repository.observeChanges(signal, ["alpha", "beta"]);
    await repository.body("alpha", "ob-1");

    // A change in another workspace must not drop this entry.
    listeners.get("beta")?.({
      workspaceId: "beta",
      versions: new Map([["ob-1", "2026-11-19T11:00:00Z"]]),
      generation: 1,
      changedAt: "2026-11-19T11:00:00Z",
    });
    await repository.body("alpha", "ob-1");
    expect(base.body).toHaveBeenCalledTimes(1);

    listeners.get("alpha")?.({
      workspaceId: "alpha",
      versions: new Map([["ob-1", "2026-11-19T12:00:00Z"]]),
      generation: 2,
      changedAt: "2026-11-19T12:00:00Z",
    });
    await repository.body("alpha", "ob-1");
    expect(base.body).toHaveBeenCalledTimes(2);

    stop();
    expect(listeners.size).toBe(0);
  });
});
