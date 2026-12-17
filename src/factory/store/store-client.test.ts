import { describe, expect, it, vi } from "vitest";

import { createCachedFactoryRepository, createFactoryRepository } from "./repository.ts";
import {
  FactoryReadError,
  type FactoryReadRequest,
  type FactoryReadResult,
  type FactoryReadRunner,
  type FactoryWriteResult,
} from "./runner.ts";
import {
  CLI_STORE_TRANSPORT,
  CliStoreClient,
  createReadOnlyStoreClient,
  describeStoreTransport,
  overrideStoreClient,
  splitStoreClient,
  type FactoryStoreClient,
} from "./store-client.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";

const READ_OK: FactoryReadResult<unknown> = { ok: true, value: [], durationMs: 1 };
const WRITE_OK: FactoryWriteResult = { ok: true, value: null, durationMs: 1 };

function fakeRunner() {
  const read = vi.fn(async <T,>(_workspaceId: string, _request: FactoryReadRequest) =>
    READ_OK as FactoryReadResult<T>);
  const write = vi.fn(async (_workspaceId: string, _request: FactoryWriteRequest) => WRITE_OK);
  const replaceWorkspaces = vi.fn();
  const shutdown = vi.fn(async () => undefined);
  const runner = {
    read,
    write,
    replaceWorkspaces,
    shutdown,
    activeReads: 2,
    queuedReads: 3,
  } as unknown as FactoryReadRunner;
  return { runner, read, write, replaceWorkspaces, shutdown };
}

describe("CliStoreClient", () => {
  it("forwards reads and writes unchanged to the runner", async () => {
    const { runner, read, write } = fakeRunner();
    const client = new CliStoreClient(runner);
    const request: FactoryReadRequest = { command: "show", id: "ob-1" };
    const writeRequest = {
      kind: "status",
      id: "ob-1",
      status: "in_progress",
      expectedStatus: "open",
    } as FactoryWriteRequest;

    await expect(client.read("alpha", request)).resolves.toBe(READ_OK);
    await expect(client.write("alpha", writeRequest)).resolves.toBe(WRITE_OK);
    expect(read).toHaveBeenCalledWith("alpha", request);
    expect(write).toHaveBeenCalledWith("alpha", writeRequest);
  });

  it("reports the CLI transport without claiming a change stream", () => {
    const { runner } = fakeRunner();
    const client = new CliStoreClient(runner);

    expect(client.transport).toEqual(CLI_STORE_TRANSPORT);
    expect(describeStoreTransport(client.transport)).toBe("cli (reads, writes)");
  });

  it("probes the store with the lightweight context call", async () => {
    const { runner, read } = fakeRunner();
    read.mockResolvedValueOnce({
      ok: true,
      value: {
        bd_version: "1.3.4",
        project_id: "aaaaaaaa-1111-4111-8111-111111111111",
        schema_version: 1,
        dolt_mode: "server",
      },
      durationMs: 4,
    } as never);
    const client = new CliStoreClient(runner);

    await expect(client.probe("alpha")).resolves.toEqual({
      ok: true,
      value: {
        version: "1.3.4",
        projectId: "aaaaaaaa-1111-4111-8111-111111111111",
        schemaVersion: 1,
        doltMode: "server",
      },
      durationMs: 4,
    });
    expect(read).toHaveBeenCalledWith("alpha", { command: "context" });
  });

  it("propagates a probe read failure unchanged", async () => {
    const { runner, read } = fakeRunner();
    const failure: FactoryReadResult<unknown> = {
      ok: false,
      error: new FactoryReadError("timeout", "bd timed out"),
      durationMs: 9,
    };
    read.mockResolvedValueOnce(failure as never);
    const client = new CliStoreClient(runner);

    const result = await client.probe("alpha");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe(failure.error);
  });

  it("rejects a context payload without a version", async () => {
    const { runner, read } = fakeRunner();
    read.mockResolvedValueOnce({ ok: true, value: {}, durationMs: 2 } as never);
    const client = new CliStoreClient(runner);

    const result = await client.probe("alpha");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe("invalid_output");
  });

  it("delegates roots, queue counters and shutdown to the runner", async () => {
    const { runner, replaceWorkspaces, shutdown } = fakeRunner();
    const client = new CliStoreClient(runner);
    const roots = new Map([["alpha", "/tmp/alpha"]]);

    client.replaceWorkspaces(roots);
    expect(replaceWorkspaces).toHaveBeenCalledWith(roots);
    expect(client.stats()).toEqual({ active: 2, queued: 3 });
    await client.close();
    expect(shutdown).toHaveBeenCalledTimes(1);
  });
});

describe("overrideStoreClient", () => {
  it("replaces one operation and preserves transport and lifecycle", async () => {
    const { runner, write } = fakeRunner();
    const base = new CliStoreClient(runner);
    const failure: FactoryReadResult<unknown> = {
      ok: false,
      error: new FactoryReadError("queue_timeout", "waited too long"),
      durationMs: 3,
    };
    const read = vi.fn(async () => failure);
    const client = overrideStoreClient(base, { read });

    await expect(client.read("alpha", { command: "list" })).resolves.toBe(failure);
    await client.write("alpha", { kind: "status", id: "ob-1", status: "in_progress" } as FactoryWriteRequest);
    expect(read).toHaveBeenCalledWith("alpha", { command: "list" });
    expect(write).toHaveBeenCalledTimes(1);
    expect(client.transport).toBe(base.transport);
    expect(client.stats?.()).toEqual({ active: 2, queued: 3 });
  });
});

describe("repository over a store client", () => {
  const client = (): FactoryStoreClient & {
    read: ReturnType<typeof vi.fn>;
    write: ReturnType<typeof vi.fn>;
  } => {
    const read = vi.fn(async () => READ_OK);
    const write = vi.fn(async () => WRITE_OK);
    return {
      transport: CLI_STORE_TRANSPORT,
      read: read as unknown as FactoryStoreClient["read"],
      write: write as unknown as FactoryStoreClient["write"],
      probe: vi.fn(async () => ({ ok: true as const, value: { version: "1.3.4" }, durationMs: 1 })),
    } as never;
  };

  it("reaches the store only through the interface", async () => {
    const fake = client();
    const repository = createFactoryRepository({ client: fake });

    await repository.read("alpha", { command: "list" });
    await repository.body("alpha", "ob-1");
    await repository.comments("alpha", "ob-1");
    await repository.children("alpha", "ob-1");
    await repository.write("alpha", { kind: "status", id: "ob-1", status: "in_progress" } as FactoryWriteRequest);

    expect(fake.read.mock.calls).toEqual([
      ["alpha", { command: "list" }],
      ["alpha", { command: "show", id: "ob-1" }],
      ["alpha", { command: "comments", id: "ob-1" }],
      ["alpha", { command: "children", id: "ob-1" }],
    ]);
    expect(fake.write).toHaveBeenCalledTimes(1);
  });

  it("can be cached straight from a client", async () => {
    const fake = client();
    const repository = createCachedFactoryRepository(fake);

    await repository.body("alpha", "ob-1");
    await repository.body("alpha", "ob-1");

    expect(fake.read).toHaveBeenCalledTimes(1);
  });
});

describe("write transport and the read-only boundary", () => {
  function client(kind: "cli" | "http", capabilities: { reads: boolean; writes: boolean }) {
    const read = vi.fn(async <T,>(_workspaceId: string, _request: FactoryReadRequest) =>
      READ_OK as FactoryReadResult<T>);
    const write = vi.fn(async (_workspaceId: string, _request: FactoryWriteRequest) => WRITE_OK);
    const close = vi.fn(async () => undefined);
    const replaceWorkspaces = vi.fn();
    const value = {
      transport: {
        kind,
        capabilities: { ...capabilities, changeStream: false, concurrentAccess: false },
      },
      read: read as unknown as FactoryStoreClient["read"],
      write: write as unknown as FactoryStoreClient["write"],
      probe: vi.fn(async () => ({ ok: true as const, value: { version: "1.3.4" }, durationMs: 1 })),
      replaceWorkspaces,
      stats: vi.fn(() => ({ active: 0, queued: 0 })),
      close,
    } as FactoryStoreClient;
    return { value, read, write, close, replaceWorkspaces };
  }

  it("routes reads and writes to their own transport", async () => {
    const reader = client("http", { reads: true, writes: true });
    const writer = client("cli", { reads: true, writes: true });
    const composed = splitStoreClient(reader.value, writer.value);

    await composed.read("alpha", { command: "list" });
    await composed.write("alpha", { kind: "comment", id: "ob-1", text: "hi" } as FactoryWriteRequest);

    expect(reader.read).toHaveBeenCalledTimes(1);
    expect(reader.write).not.toHaveBeenCalled();
    expect(writer.write).toHaveBeenCalledTimes(1);
    expect(writer.read).not.toHaveBeenCalled();
    expect(composed.transport).toMatchObject({ kind: "http", writeKind: "cli" });
    expect(describeStoreTransport(composed.transport)).toBe("http reads/cli writes (reads, writes)");
  });

  it("closes both transports once and adopts roots for both", async () => {
    const reader = client("http", { reads: true, writes: true });
    const writer = client("cli", { reads: true, writes: true });
    const composed = splitStoreClient(reader.value, writer.value);

    composed.replaceWorkspaces?.(new Map([["alpha", "/store"]]));
    await composed.close?.();

    expect(reader.replaceWorkspaces).toHaveBeenCalledTimes(1);
    expect(writer.replaceWorkspaces).toHaveBeenCalledTimes(1);
    expect(reader.close).toHaveBeenCalledTimes(1);
    expect(writer.close).toHaveBeenCalledTimes(1);
  });

  it("refuses every write without reaching the transport when writes are off", async () => {
    const inner = client("http", { reads: true, writes: true });
    const readOnly = createReadOnlyStoreClient(inner.value);

    const result = await readOnly.write("alpha", {
      kind: "comment",
      id: "ob-1",
      text: "PROGRESS: CHECK: abc: OK",
    } as FactoryWriteRequest);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.code).toBe("invalid_request");
      expect(result.error.message).toContain("disabled");
    }
    expect(inner.write).not.toHaveBeenCalled();
    expect(readOnly.transport.capabilities.writes).toBe(false);
    expect(readOnly.transport.kind).toBe("http");
  });

  it("keeps reads, the probe and the queue counters working in read-only mode", async () => {
    const inner = client("http", { reads: true, writes: true });
    const readOnly = createReadOnlyStoreClient(inner.value);

    await readOnly.read("alpha", { command: "list" });
    await readOnly.probe("alpha");

    expect(inner.read).toHaveBeenCalledTimes(1);
    expect(readOnly.stats?.()).toEqual({ active: 0, queued: 0 });
  });
});