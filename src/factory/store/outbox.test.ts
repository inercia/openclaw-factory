import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

import { FactoryOutboxRepository, type FactoryOutboxRecord } from "./outbox.ts";
import type { FactoryRepository } from "./repository.ts";
import { FactoryReadError, type FactoryReadResult } from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";

type Row = Record<string, unknown>;

function baseRepository(options: {
  row?: Row;
  comments?: readonly unknown[];
  write: (request: FactoryWriteRequest) => Promise<Awaited<ReturnType<FactoryRepository["write"]>>>;
}) {
  const row = options.row ?? {};
  const read = vi.fn(async (_workspaceId: string, request: { command: string }) => {
    if (request.command === "show") {
      return { ok: true, value: [row], durationMs: 1 } as FactoryReadResult<unknown>;
    }
    if (request.command === "comments") {
      return { ok: true, value: options.comments ?? [], durationMs: 1 } as FactoryReadResult<unknown>;
    }
    return { ok: true, value: [], durationMs: 1 } as FactoryReadResult<unknown>;
  });
  const write = vi.fn(options.write);
  const repository = {
    read,
    body: vi.fn(async () => ({ show: await read("ws", { command: "show" }) })),
    comments: vi.fn(async () => read("ws", { command: "comments" })),
    children: vi.fn(async () => read("ws", { command: "children" })),
    write,
    observeSnapshot: () => undefined,
    observeChanges: () => () => undefined,
    cacheStats: () => [],
  } as unknown as FactoryRepository;
  return { repository, read, write };
}

function fileInTemp(): string {
  return join(mkdtempSync(join(tmpdir(), "factory-outbox-")), "outbox.jsonl");
}

function lines(file: string): FactoryOutboxRecord[] {
  try {
    return readFileSync(file, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as FactoryOutboxRecord);
  } catch {
    return [];
  }
}

function intent(request: FactoryWriteRequest, state: FactoryOutboxRecord["state"] = "intent"): FactoryOutboxRecord {
  return {
    v: 1,
    opId: "op-1",
    state,
    workspaceId: "ws",
    request,
    payloadHash: "hash",
    createdAt: "2026-11-19T10:00:00Z",
  };
}

const STATUS: FactoryWriteRequest = {
  kind: "status",
  id: "ob-1",
  status: "in_progress",
  expectedStatus: "open",
};
const UPDATE: FactoryWriteRequest = {
  kind: "update",
  id: "ob-1",
  expectedStatus: "open",
  patch: { title: "New", notes: "note" },
};
const COMMENT: FactoryWriteRequest = { kind: "comment", id: "ob-1", text: "hello" };

const okWrite = async () => ({ ok: true as const, value: null, durationMs: 1 });

describe("durable write outbox", () => {
  it("records an intent and a confirmation, then prunes them on restart", async () => {
    const file = fileInTemp();
    const base = baseRepository({ write: okWrite });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    await expect(outbox.write("ws", STATUS)).resolves.toMatchObject({ ok: true });
    expect(lines(file).map((record) => record.state)).toEqual(["intent", "confirmed"]);
    await outbox.close();

    const reopened = new FactoryOutboxRepository(base.repository, { file });
    await reopened.ready;
    expect(base.write).toHaveBeenCalledTimes(1);
    expect(lines(file)).toEqual([]);
    await reopened.close();
  });

  it("confirms a crashed intent whose write already landed", async () => {
    const file = fileInTemp();
    writeFileSync(file, `${JSON.stringify(intent(STATUS))}\n`);
    const base = baseRepository({
      row: { status: "in_progress", assignee: "" },
      write: okWrite,
    });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    expect(base.write).not.toHaveBeenCalled();
    expect(lines(file)).toEqual([]);
    await outbox.close();
  });

  it("replays a crashed intent that never landed, once", async () => {
    const file = fileInTemp();
    writeFileSync(file, `${JSON.stringify(intent(STATUS))}\n`);
    const base = baseRepository({ row: { status: "open", assignee: "" }, write: okWrite });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    expect(base.write).toHaveBeenCalledTimes(1);
    expect(base.write).toHaveBeenCalledWith("ws", STATUS);
    expect(lines(file)).toEqual([]);
    await outbox.close();
  });

  it("stops on an ambiguous status instead of overwriting", async () => {
    const file = fileInTemp();
    writeFileSync(file, `${JSON.stringify(intent(STATUS))}\n`);
    const base = baseRepository({ row: { status: "blocked" }, write: okWrite });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    expect(base.write).not.toHaveBeenCalled();
    const records = lines(file);
    expect(records).toHaveLength(1);
    expect(records[0]?.state).toBe("reconcile");
    await outbox.close();
  });

  it("reconciles a partially applied update", async () => {
    const file = fileInTemp();
    writeFileSync(file, `${JSON.stringify(intent(UPDATE))}\n`);
    const base = baseRepository({
      row: { status: "open", title: "New", notes: "old" },
      write: okWrite,
    });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    expect(base.write).not.toHaveBeenCalled();
    expect(lines(file)[0]?.state).toBe("reconcile");
    await outbox.close();
  });

  it("does not duplicate a comment that already landed", async () => {
    const file = fileInTemp();
    writeFileSync(file, `${JSON.stringify(intent(COMMENT))}\n`);
    const base = baseRepository({
      comments: [{ text: "hello", created_at: "2026-11-19T10:01:00Z" }],
      write: okWrite,
    });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    expect(base.write).not.toHaveBeenCalled();
    expect(lines(file)).toEqual([]);
    await outbox.close();
  });

  it("replays a comment that is absent", async () => {
    const file = fileInTemp();
    writeFileSync(file, `${JSON.stringify(intent(COMMENT))}\n`);
    const base = baseRepository({ comments: [], write: okWrite });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    expect(base.write).toHaveBeenCalledTimes(1);
    await outbox.close();
  });

  it("does not record creates, which have no id to verify", async () => {
    const file = fileInTemp();
    const base = baseRepository({ write: okWrite });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    await outbox.write("ws", {
      kind: "create",
      title: "New ticket",
      status: "open",
    } as FactoryWriteRequest);
    expect(base.write).toHaveBeenCalledTimes(1);
    expect(lines(file)).toEqual([]);
    await outbox.close();
  });

  it("marks an unknown failure for reconciliation rather than retrying it", async () => {
    const file = fileInTemp();
    const failure = {
      ok: false as const,
      error: new FactoryReadError("timeout", "slow"),
      durationMs: 1,
    };
    const base = baseRepository({ write: async () => failure });
    const outbox = new FactoryOutboxRepository(base.repository, { file });
    await outbox.ready;

    await expect(outbox.write("ws", STATUS)).resolves.toBe(failure);
    expect(lines(file).map((record) => record.state)).toEqual(["intent", "reconcile"]);
    await outbox.close();
  });

  it("marks a deterministic refusal as rejected and prunes it", async () => {
    const file = fileInTemp();
    const failure = {
      ok: false as const,
      error: new FactoryReadError("conflict", "status changed"),
      durationMs: 1,
    };
    const base = baseRepository({ write: async () => failure });
    const outbox = new FactoryOutboxRepository(base.repository, { file, maxEntries: 1 });
    await outbox.ready;

    await outbox.write("ws", STATUS);
    // The terminal append reaches the bound and compacts the file.
    expect(lines(file)).toEqual([]);
    await outbox.close();

    const reopened = new FactoryOutboxRepository(base.repository, { file });
    await reopened.ready;
    expect(base.write).toHaveBeenCalledTimes(1);
    await reopened.close();
  });
});
