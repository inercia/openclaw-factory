import { describe, expect, it } from "vitest";

import {
  EndpointAllocator,
  type EndpointIdentity,
  type EndpointKeyedStore,
} from "./endpoint-allocator.ts";

function memoryStore(data = new Map<string, unknown>()): EndpointKeyedStore {
  return {
    lookup: async (key) => data.get(key),
    register: async (key, value) => void data.set(key, value),
    delete: async (key) => void data.delete(key),
    entries: async () => [...data].map(([key, value]) => ({ key, value })),
  };
}

const idA: EndpointIdentity = { workspaceId: "a", projectId: "pa", beadsDir: "/w/a/.beads" };
const idB: EndpointIdentity = { workspaceId: "b", projectId: "pb", beadsDir: "/w/b/.beads" };

/** Fake loopback: port -> context served there (absent = free). */
function fakeNet(listening: Record<number, Record<string, unknown> | "foreign">) {
  const portOf = (url: string): number => Number(new URL(url).port);
  return {
    probe: async (_h: string, port: number) => port in listening,
    fetchImpl: (async (url: string) => {
      const entry = listening[portOf(url)];
      if (entry === undefined || entry === "foreign") return new Response("nope", { status: 404 });
      return new Response(JSON.stringify(entry), { status: 200 });
    }) as unknown as typeof fetch,
  };
}

describe("EndpointAllocator", () => {
  it("gives two workspaces distinct ports and reuses them after reload", async () => {
    const data = new Map<string, unknown>();
    const first = new EndpointAllocator({ store: memoryStore(data), portBase: 9000, portWindow: 5, ...fakeNet({}) });
    const a = await first.allocate(idA);
    const b = await first.allocate(idB);
    expect(a).toMatchObject({ kind: "allocated", port: 9000 });
    expect(b).toMatchObject({ kind: "allocated", port: 9001 });
    const reloaded = new EndpointAllocator({ store: memoryStore(data), portBase: 9000, portWindow: 5, ...fakeNet({}) });
    expect(await reloaded.allocate(idB)).toMatchObject({ kind: "persisted-reused", port: 9001 });
    expect(await reloaded.allocate(idA)).toMatchObject({ kind: "persisted-reused", port: 9000 });
  });

  it("skips an occupied unrelated port and a mismatching identity", async () => {
    const net = fakeNet({
      9000: "foreign",
      9001: { project_id: "other", beads_dir: "/w/a/.beads" },
    });
    const allocator = new EndpointAllocator({ store: memoryStore(), portBase: 9000, portWindow: 5, ...net });
    expect(await allocator.allocate(idA)).toMatchObject({ kind: "allocated", port: 9002, adopted: false });
  });

  it("adopts a live endpoint only when the context matches", async () => {
    const net = fakeNet({ 9000: { project_id: "pa", schema_version: 1, beads_dir: "/w/a/.beads" } });
    const allocator = new EndpointAllocator({ store: memoryStore(), portBase: 9000, portWindow: 5, ...net });
    expect(await allocator.allocate({ ...idA, schemaVersion: 1 })).toMatchObject({
      kind: "allocated",
      port: 9000,
      adopted: true,
    });
  });

  it("reports a conflict when the persisted port now serves another store", async () => {
    const data = new Map<string, unknown>();
    await new EndpointAllocator({ store: memoryStore(data), portBase: 9000, portWindow: 5, ...fakeNet({}) }).allocate(idA);
    const net = fakeNet({ 9000: { project_id: "zzz", beads_dir: "/x/.beads" } });
    const result = await new EndpointAllocator({ store: memoryStore(data), portBase: 9000, portWindow: 5, ...net }).allocate(idA);
    expect(result.kind).toBe("conflict");
  });

  it("invalidates an assignment when the project identity changes", async () => {
    const data = new Map<string, unknown>();
    const alloc = new EndpointAllocator({ store: memoryStore(data), portBase: 9000, portWindow: 5, ...fakeNet({}) });
    await alloc.allocate(idA);
    await alloc.allocate({ ...idA, projectId: "new" });
    expect(data.size).toBe(1);
    expect([...data.keys()][0]).toContain("new");
  });

  it("reports exhaustion when every port in the window is taken", async () => {
    const net = fakeNet({ 9000: "foreign", 9001: "foreign" });
    const allocator = new EndpointAllocator({ store: memoryStore(), portBase: 9000, portWindow: 2, ...net });
    expect(await allocator.allocate(idA)).toEqual({ kind: "exhausted", portBase: 9000, portWindow: 2 });
  });

  it("lets an explicit base URL win without touching the store", async () => {
    const data = new Map<string, unknown>();
    const allocator = new EndpointAllocator({ store: memoryStore(data), ...fakeNet({}) });
    expect(await allocator.allocate(idA, "http://127.0.0.1:7331")).toEqual({
      kind: "explicit",
      baseUrl: "http://127.0.0.1:7331",
    });
    expect(data.size).toBe(0);
  });

  it("keeps a reserved record after interruption and confirms it", async () => {
    const data = new Map<string, unknown>();
    const a1 = new EndpointAllocator({ store: memoryStore(data), portBase: 9000, portWindow: 5, ...fakeNet({}) });
    await a1.allocate(idA);
    expect([...data.values()][0]).toMatchObject({ state: "reserved" });
    await a1.confirm(idA);
    expect([...data.values()][0]).toMatchObject({ state: "verified" });
  });

  it("caps the window at 1000", () => {
    expect(() => new EndpointAllocator({ store: memoryStore(), portBase: 65_000, portWindow: 5000 })).toThrow();
  });
});
