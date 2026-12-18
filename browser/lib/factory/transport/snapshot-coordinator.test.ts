import { describe, expect, it, vi } from "vitest";
import { PROMPT_TEMPLATE_KEYS } from "../../../../src/shared/dashboard-prompt-keys.ts";
import { createSnapshotTransport } from "../transport.ts";
import type { ViewerSnapshot } from "../types.ts";
import { row, snapshot, harness } from "./fixtures.test-support.ts";

describe("snapshot transport", () => {
  it("bypasses a live cache hit when a pushed revision invalidates the board", async () => {
    let generation = 1;
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        return { workspaces: [{ id: "alpha" }] };
      }
      if (method === "factory.viewer.snapshot.read") {
        return { ...snapshot(generation), source: "live" };
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 60_000 });
    await transport.request("factory.cards.list");
    generation = 2;
    const cached = await transport.request("factory.cards.list") as { generation: number };
    const pushed = await transport.request("factory.cards.list", {
      sinceRevision: { epoch: "cards", revision: 1 },
    }) as { generation: number };

    expect(cached.generation).toBe(1);
    expect(pushed.generation).toBe(2);
    expect(call.mock.calls.filter(([method]) => method === "factory.viewer.snapshot.read"))
      .toHaveLength(2);
  });

  it("refreshes once for a newer snapshot event and disposes the event source", async () => {
    const state = harness();
    let eventListener: ((payload: unknown) => void) | undefined;
    let connectionListener: (() => void) | undefined;
    let connected = true;
    const stopEvents = vi.fn();
    const stopConnection = vi.fn();
    const transport = createSnapshotTransport({
      call: state.call,
      ttlMs: 60_000,
      events: {
        subscribe(listener) {
          eventListener = listener;
          return stopEvents;
        },
        connected: () => connected,
        subscribeConnection(listener) {
          connectionListener = listener;
          return stopConnection;
        },
      },
    });
    const changed = vi.fn();
    const dispose = transport.subscribeSnapshotChanges(changed);
    await transport.request("factory.cards.list", {});
    expect(state.call.mock.calls.filter(([method]) => method === "factory.viewer.snapshot.read")).toHaveLength(1);

    eventListener?.({
      workspaceId: "beta",
      generation: 8,
      capturedAt: "2026-11-17T10:00:01Z",
    });
    eventListener?.({
      workspaceId: "alpha",
      generation: 1,
      capturedAt: "2026-11-17T10:00:00Z",
    });
    await Promise.resolve();
    expect(changed).not.toHaveBeenCalled();

    state.bump();
    eventListener?.({
      workspaceId: "alpha",
      generation: 2,
      capturedAt: "2026-11-17T10:00:02Z",
    });
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(state.call.mock.calls.filter(([method]) => method === "factory.viewer.snapshot.read")).toHaveLength(2);

    eventListener?.({
      workspaceId: "alpha",
      generation: 2,
      capturedAt: "2026-11-17T10:00:02Z",
    });
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(1);

    connected = false;
    connectionListener?.();
    connected = true;
    connectionListener?.();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    connectionListener?.();
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(2);

    dispose();
    expect(stopEvents).toHaveBeenCalledOnce();
    expect(stopConnection).toHaveBeenCalledOnce();
    state.bump();
    eventListener?.({
      workspaceId: "alpha",
      generation: 3,
      capturedAt: "2026-11-17T10:00:03Z",
    });
    await Promise.resolve();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("coalesces identical in-flight delivery status reads", async () => {
    let release: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const deliveryCall = vi.fn(async () => {
      await pending;
      return { headSha: "abc", blockers: [], diagnostics: [], legacy: false };
    });
    const transport = createSnapshotTransport({
      call: async (method, params) => {
        if (method === "factory.viewer.workspaces.list") {
          return { workspaces: [{ id: "alpha" }] };
        }
        if (method === "factory.viewer.delivery.status") return deliveryCall(params);
        throw new Error(`unexpected ${method}`);
      },
    });

    const reads = Array.from({ length: 8 }, () =>
      transport.request("factory.cards.deliveryStatus", { id: "a1" }),
    );
    await vi.waitFor(() => expect(deliveryCall).toHaveBeenCalledTimes(1));
    release!();
    await Promise.all(reads);
  });

  it("holds a settled delivery rejection briefly so remounts cannot form a loop", async () => {
    let clock = 1_000;
    const deliveryCall = vi.fn(async () => {
      throw Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" });
    });
    const transport = createSnapshotTransport({
      now: () => clock,
      call: async (method) => {
        if (method === "factory.viewer.workspaces.list") {
          return { workspaces: [{ id: "alpha" }] };
        }
        if (method === "factory.viewer.delivery.status") return deliveryCall();
        throw new Error(`unexpected ${method}`);
      },
    });

    await expect(transport.request("factory.cards.deliveryStatus", { id: "a1" })).rejects.toMatchObject({ code: "BUSY" });
    for (let index = 0; index < 20; index += 1) {
      await expect(transport.request("factory.cards.deliveryStatus", { id: "a1" })).rejects.toMatchObject({ code: "BUSY" });
    }
    expect(deliveryCall).toHaveBeenCalledTimes(1);

    clock += 1_000;
    await expect(transport.request("factory.cards.deliveryStatus", { id: "a1" })).rejects.toMatchObject({ code: "BUSY" });
    expect(deliveryCall).toHaveBeenCalledTimes(2);
  });

  it("retains settled delivery reads until a new store generation is observed", async () => {
    let clock = 1_000;
    let generation = 1;
    const statusCall = vi.fn(async () => ({ headSha: `status-${generation}` }));
    const previewCall = vi.fn(async () => ({ implementationAlreadyPresent: false }));
    const transport = createSnapshotTransport({
      now: () => clock,
      call: async (method) => {
        if (method === "factory.viewer.workspaces.list") {
          return { workspaces: [{ id: "alpha" }] };
        }
        if (method === "factory.viewer.snapshot.read") return snapshot(generation);
        if (method === "factory.viewer.delivery.status") return statusCall();
        if (method === "factory.viewer.delivery.integration.preview") return previewCall();
        throw new Error(`unexpected ${method}`);
      },
    });

    await transport.request("factory.cards.list", {});
    await Promise.all(Array.from({ length: 6 }, async () => {
      await transport.request("factory.cards.deliveryStatus", { id: "a1" });
      await transport.request("factory.cards.integrationPreview", { id: "a1" });
    }));
    clock += 5_000;
    await transport.request("factory.cards.deliveryStatus", { id: "a1" });
    await transport.request("factory.cards.integrationPreview", { id: "a1" });
    expect(statusCall).toHaveBeenCalledTimes(1);
    expect(previewCall).toHaveBeenCalledTimes(1);

    generation += 1;
    clock += 15_001;
    await transport.request("factory.cards.list", {});
    await transport.request("factory.cards.deliveryStatus", { id: "a1" });
    await transport.request("factory.cards.integrationPreview", { id: "a1" });
    expect(statusCall).toHaveBeenCalledTimes(2);
    expect(previewCall).toHaveBeenCalledTimes(2);
  });

  it("coalesces pending and rejected integration preview reads", async () => {
    let clock = 1_000;
    let release: (() => void) | undefined;
    const previewCall = vi.fn(async () => {
      await new Promise<void>((resolve) => { release = resolve; });
      throw Object.assign(new Error("The board is busy; retrying"), { code: "BUSY" });
    });
    const transport = createSnapshotTransport({
      now: () => clock,
      call: async (method) => {
        if (method === "factory.viewer.workspaces.list") {
          return { workspaces: [{ id: "alpha" }] };
        }
        if (method === "factory.viewer.delivery.integration.preview") return previewCall();
        throw new Error(`unexpected ${method}`);
      },
    });

    const pending = Array.from({ length: 8 }, () =>
      transport.request("factory.cards.integrationPreview", { id: "a1" }),
    );
    clock += 2_000;
    const remounted = transport.request(
      "factory.cards.integrationPreview",
      { id: "a1" },
    );
    await vi.waitFor(() => expect(previewCall).toHaveBeenCalledTimes(1));
    release!();
    await Promise.allSettled([...pending, remounted]);
    expect(previewCall).toHaveBeenCalledTimes(1);

    for (let index = 0; index < 20; index += 1) {
      await expect(
        transport.request("factory.cards.integrationPreview", { id: "a1" }),
      ).rejects.toMatchObject({ code: "BUSY" });
    }
    expect(previewCall).toHaveBeenCalledTimes(1);

    clock += 1_000;
    const refreshed = transport.request("factory.cards.integrationPreview", { id: "a1" });
    await vi.waitFor(() => expect(previewCall).toHaveBeenCalledTimes(2));
    release!();
    await expect(refreshed).rejects.toMatchObject({ code: "BUSY" });
  });

  it("caps concurrent delivery status reads", async () => {
    let active = 0;
    let maximum = 0;
    const releases: Array<() => void> = [];
    const transport = createSnapshotTransport({
      deliveryConcurrency: 2,
      call: async (method) => {
        if (method === "factory.viewer.workspaces.list") {
          return { workspaces: [{ id: "alpha" }] };
        }
        if (method === "factory.viewer.delivery.status") {
          active += 1;
          maximum = Math.max(maximum, active);
          await new Promise<void>((resolve) => releases.push(() => {
            active -= 1;
            resolve();
          }));
          return { headSha: "abc", blockers: [], diagnostics: [], legacy: false };
        }
        throw new Error(`unexpected ${method}`);
      },
    });

    const reads = ["a1", "a2", "a3", "a4"].map((id) =>
      transport.request("factory.cards.deliveryStatus", { id }),
    );
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    expect(maximum).toBe(2);
    while (releases.length) releases.shift()!();
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    while (releases.length) releases.shift()!();
    await Promise.all(reads);
    expect(maximum).toBe(2);
  });

  it("answers the ported list call from the viewer snapshot", async () => {
    const { call } = harness();
    const transport = createSnapshotTransport({ call });

    const payload = (await transport.request("factory.cards.list", {})) as {
      cards: { id: string }[];
      statuses: string[];
      boards: { id: string }[];
    };

    expect(payload.cards.map((card) => card.id)).toEqual(["a1"]);
    expect(payload.boards.map((board) => board.id)).toEqual(["board-a"]);
    expect(payload.statuses).toContain("open");
    expect(transport.workspaceId()).toBe("alpha");
  });

  it("resolves the workspace once and caches the snapshot", async () => {
    const { call, calls } = harness();
    const transport = createSnapshotTransport({ call, now: () => 1_000 });

    await transport.request("factory.cards.list");
    await transport.request("factory.cards.list");

    expect(calls.filter((method) => method === "factory.viewer.workspaces.list")).toHaveLength(1);
    expect(calls.filter((method) => method === "factory.viewer.snapshot.read")).toHaveLength(1);
  });

  it("refetches after the cache expires or is invalidated", async () => {
    let clock = 1_000;
    const { call, calls, bump } = harness();
    const transport = createSnapshotTransport({ call, ttlMs: 100, now: () => clock });

    await transport.request("factory.cards.list");
    clock += 500;
    bump();
    const payload = (await transport.request("factory.cards.list")) as { generation: number };
    expect(payload.generation).toBe(2);

    transport.invalidate();
    await transport.request("factory.cards.list");
    expect(calls.filter((method) => method === "factory.viewer.snapshot.read")).toHaveLength(3);
  });

  it("deduplicates concurrent snapshot reads", async () => {
    const { call, calls } = harness();
    const transport = createSnapshotTransport({ call });

    await Promise.all([
      transport.request("factory.cards.list"),
      transport.request("factory.cards.list"),
      transport.request("factory.defaultBoard"),
    ]);

    expect(calls.filter((method) => method === "factory.viewer.snapshot.read")).toHaveLength(1);
  });

  it("does not cache a snapshot read that overlapped a write", async () => {
    let generation = 1;
    let reading = true;
    let release: (() => void) | undefined;
    let began: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const calls: string[] = [];
    const call = vi.fn(async (method: string) => {
      calls.push(method);
      if (method === "factory.viewer.workspaces.list") {
        return { schemaVersion: 1, workspaces: [{ id: "alpha" }], writes: { enabled: true } };
      }
      if (method === "factory.viewer.snapshot.read") {
        if (reading) {
          reading = false;
          // A poll that began before the write; it answers with the old board.
          began?.();
          return new Promise((resolve) => {
            release = () => resolve(snapshot(generation));
          });
        }
        return snapshot(generation);
      }
      if (method.startsWith("factory.write.")) return { ok: true };
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 60_000 });

    const primed = transport.request("factory.cards.list", {});
    await started;
    await transport.request("factory.cards.comment", { id: "a1", body: "PROGRESS: moved" });
    generation = 2;
    release?.();
    await primed;

    // The write already invalidated the board; the old read must not put its
    // pre-write rows back into the cache the next guard reads (ob-3i5.78).
    const payload = (await transport.request("factory.cards.list", {})) as { generation: number };
    expect(payload.generation).toBe(2);
    expect(calls.filter((method) => method === "factory.viewer.snapshot.read")).toHaveLength(2);
  });

  it("asks the store to re-read before a manual refresh lists cards", async () => {
    const { call, calls } = harness();
    const transport = createSnapshotTransport({ call, now: () => 1_000 });

    await transport.request("factory.cards.list");
    await transport.request("factory.cards.list", { refresh: true });

    expect(calls.filter((method) => method === "factory.viewer.snapshot.refresh")).toHaveLength(1);
    // The forced read cannot be answered from the snapshot cached a moment ago.
    expect(calls.filter((method) => method === "factory.viewer.snapshot.read")).toHaveLength(2);
    const relevant = calls.filter(
      (method) =>
        method === "factory.viewer.snapshot.refresh" || method === "factory.viewer.snapshot.read",
    );
    expect(relevant.at(-2)).toBe("factory.viewer.snapshot.refresh");
    expect(relevant.at(-1)).toBe("factory.viewer.snapshot.read");
  });

  it("returns the first board as the default board", async () => {
    const { call } = harness();
    const transport = createSnapshotTransport({ call });
    await expect(transport.request("factory.defaultBoard")).resolves.toEqual({ id: "board-a" });
  });

  it("refuses every mutation with a typed error", async () => {
    const { call } = harness();
    const transport = createSnapshotTransport({ call });

    for (const method of [
      "factory.cards.create",
      "factory.cards.update",
      "factory.cards.move",
      "factory.cards.delete",
      "factory.cards.comment",
      "factory.cards.start",
      "factory.cards.dispatch",
    ]) {
      await expect(transport.request(method)).rejects.toMatchObject({
        code: "WRITES_DISABLED",
        method,
      });
    }
  });

  it("fails clearly when no workspace is configured", async () => {
    const transport = createSnapshotTransport({
      call: async () => ({ workspaces: [] }),
    });
    await expect(transport.workspaces()).resolves.toEqual([]);
    await expect(transport.capabilities()).resolves.toMatchObject({
      enabled: false,
      create: false,
    });
    await expect(transport.request("factory.cards.list")).rejects.toMatchObject({
      code: "NO_WORKSPACE",
    });
  });
});

describe("optional columns", () => {
  function harness(columns?: {
    hidePinnedAndHookedWhenEmpty?: boolean;
    autoCollapseEmpty?: boolean;
  }) {
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{ id: "alpha" }],
          writes: { enabled: false },
          ...(columns ? { columns } : {}),
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          boards: [
            {
              key: "board-a",
              epicId: "a0",
              columns: [{ status: "open", issues: [row("a1")] }],
            },
          ],
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    return createSnapshotTransport({ call, ttlMs: 0 });
  }

  it("drops Pinned and Hooked while they are empty, by default", async () => {
    const transport = harness();
    const payload = (await transport.request("factory.cards.list", {})) as { statuses: string[] };
    expect(payload.statuses).not.toContain("pinned");
    expect(payload.statuses).not.toContain("hooked");
    expect(payload.statuses).toEqual([
      "open",
      "in_progress",
      "ready_to_integrate",
      "blocked",
      "deferred",
      "closed",
    ]);
  });

  it("advertises autoCollapseEmpty, off by default", async () => {
    const off = await harness().capabilities();
    expect(off.columns?.autoCollapseEmpty).toBe(false);
    const on = await harness({ hidePinnedAndHookedWhenEmpty: true, autoCollapseEmpty: true }).capabilities();
    expect(on.columns?.autoCollapseEmpty).toBe(true);
  });

  it("prefers the selected store's resolved presentation flags", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [{
            id: "alpha",
            columns: { hideEmpty: false, autoCollapseEmpty: true },
          }],
          columns: { hidePinnedAndHookedWhenEmpty: true, autoCollapseEmpty: false },
          writes: { enabled: false },
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call });
    const capability = await transport.capabilities();
    expect(capability.columns).toEqual({
      hidePinnedAndHookedWhenEmpty: false,
      autoCollapseEmpty: true,
    });
  });

  it("keeps them when the setting is off", async () => {
    const transport = harness({ hidePinnedAndHookedWhenEmpty: false });
    const payload = (await transport.request("factory.cards.list", {})) as { statuses: string[] };
    expect(payload.statuses).toContain("pinned");
    expect(payload.statuses).toContain("hooked");
  });

  it("keeps a column as soon as it holds a ticket", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        return { schemaVersion: 1, workspaces: [{ id: "alpha" }], writes: { enabled: false } };
      }
      if (method === "factory.viewer.snapshot.read") {
        return {
          ...snapshot(),
          boards: [
            {
              key: "board-a",
              epicId: "a0",
              columns: [
                { status: "open", issues: [row("a1")] },
                { status: "pinned", issues: [row("a2", { status: "pinned" })] },
              ],
            },
          ],
        };
      }
      throw new Error(`unexpected ${method}`);
    });
    const payload = (await createSnapshotTransport({ call, ttlMs: 0 }).request(
      "factory.cards.list",
      {},
    )) as { statuses: string[] };
    expect(payload.statuses).toContain("pinned");
    expect(payload.statuses).not.toContain("hooked");
  });
});

describe("store selection", () => {
  it("preserves every shared prompt through global and per-store transport", async () => {
    const prompts = Object.fromEntries(PROMPT_TEMPLATE_KEYS.map((key) => [key, `global ${key}`]));
    const storePrompts = Object.fromEntries(PROMPT_TEMPLATE_KEYS.map((key) => [key, `store ${key}`]));
    const transport = createSnapshotTransport({
      call: vi.fn(async (method: string) => {
        if (method === "factory.viewer.workspaces.list") {
          return {
            workspaces: [{
              id: "alpha",
              dashboard: {
                prompts: storePrompts,
                sources: Object.fromEntries(PROMPT_TEMPLATE_KEYS.map((key) => [`prompts.${key}`, "store"])),
              },
            }],
            prompts,
          };
        }
        throw new Error(`unexpected ${method}`);
      }),
    });

    expect((await transport.capabilities()).prompts).toMatchObject(prompts);
    expect((await transport.workspaces())[0]?.dashboard).toMatchObject({
      prompts: storePrompts,
      sources: { "prompts.discuss": "store", "prompts.deliveryNudge": "store" },
    });
  });

  /**
   * Two stores with distinguishable rows: every read answers from the store the
   * caller selected, so a leak would show up as the other store's card id.
   */
  function harness() {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      const input = (params ?? {}) as Record<string, unknown>;
      calls.push({ method, params: input });
      if (method === "factory.viewer.workspaces.list") {
        return {
          schemaVersion: 1,
          workspaces: [
            { id: "alpha", name: "Alpha store", description: "Primary" },
            { id: "beta", name: "Beta store", icon: "kanban" },
          ],
          writes: { enabled: true, allowDelete: false, create: true },
          sessions: { worktree: { mode: "off" } },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        const workspaceId = String(input.workspaceId);
        return {
          ...snapshot(),
          workspaceId,
          boards: [
            {
              key: `board-${workspaceId}`,
              epicId: "a0",
              columns: [
                {
                  status: "open",
                  issues: [{ ...row(`${workspaceId}-1`), assignee: "programador" }],
                },
              ],
            },
          ],
        };
      }
      if (method === "factory.viewer.snapshot.refresh") {
        return { schemaVersion: 1, workspaceId: input.workspaceId, generation: 2 };
      }
      if (method === "factory.viewer.issues.read") {
        return { issue: { ...row(`${String(input.workspaceId)}-1`), assignee: "programador" } };
      }
      if (method === "factory.viewer.issues.comments") return { comments: [] };
      if (method === "factory.viewer.issues.children") return { children: [] };
      if (method === "factory.viewer.boards.list") return { boards: [] };
      if (method === "sessions.list") return { sessions: [] };
      if (method === "factory.write.issue.start") return { claimed: true };
      if (method === "factory.write.ticket.phaseDispatch") return {
        state: "accepted", sessionKey: "agent:programador:new", resolution: "created",
      };
      if (method === "sessions.create") return { sessionKey: "agent:programador:new" };
      if (method === "sessions.pluginPatch") return { ok: true };
      if (method === "chat.send") return { ok: true };
      if (method === "factory.write.issue.comment") return { ok: true };
      return { ok: true };
    });
    return { call, calls };
  }

  it("lists the stores with their display metadata", async () => {
    const { call } = harness();
    const transport = createSnapshotTransport({ call });
    await expect(transport.workspaces()).resolves.toEqual([
      { id: "alpha", name: "Alpha store", description: "Primary" },
      { id: "beta", name: "Beta store", icon: "kanban" },
    ]);
    // Reading the list is not a selection.
    expect(transport.workspaceId()).toBeUndefined();
  });

  it("refuses to read several stores without an explicit choice", async () => {
    const { call, calls } = harness();
    const transport = createSnapshotTransport({ call });
    await expect(transport.request("factory.cards.list", {})).rejects.toMatchObject({
      code: "WORKSPACE_UNSET",
    });
    expect(calls.some((entry) => entry.method === "factory.viewer.snapshot.read")).toBe(false);
  });

  it("routes every later read to the selected store", async () => {
    const { call, calls } = harness();
    const transport = createSnapshotTransport({ call });
    await transport.workspaces();
    transport.selectWorkspace("beta");

    const list = (await transport.request("factory.cards.list", {})) as {
      workspaceId: string;
      cards: { id: string }[];
    };
    expect(list.workspaceId).toBe("beta");
    expect(list.cards.map((card) => card.id)).toEqual(["beta-1"]);

    await transport.request("factory.cards.get", { issueId: "beta-1" });
    await transport.request("factory.cards.comments", { issueId: "beta-1" });
    await transport.request("factory.cards.children", { issueId: "beta-1" });

    const scoped = calls.filter(
      (entry) => entry.method.startsWith("factory.viewer.") && entry.method !== "factory.viewer.workspaces.list",
    );
    expect(scoped.length).toBeGreaterThan(0);
    for (const entry of scoped) {
      expect(entry.params.workspaceId, entry.method).toBe("beta");
    }
  });

  it("drops the previous store's cache when the selection changes", async () => {
    const { call } = harness();
    const transport = createSnapshotTransport({ call, ttlMs: 60_000 });
    await transport.workspaces();
    transport.selectWorkspace("alpha");
    const alpha = (await transport.request("factory.cards.list", {})) as { cards: { id: string }[] };
    expect(alpha.cards[0]?.id).toBe("alpha-1");

    transport.selectWorkspace("beta");
    const beta = (await transport.request("factory.cards.list", {})) as {
      workspaceId: string;
      cards: { id: string }[];
    };
    expect(beta.workspaceId).toBe("beta");
    expect(beta.cards.map((card) => card.id)).toEqual(["beta-1"]);
  });

  it("refuses a store the gateway did not list", async () => {
    const { call } = harness();
    const transport = createSnapshotTransport({ call });
    await transport.workspaces();
    expect(() => transport.selectWorkspace("gamma")).toThrow(/Unknown Factory workspace/);
  });

  it("starts work in the selected store, not the first one", async () => {
    const { call, calls } = harness();
    const transport = createSnapshotTransport({ call });
    await transport.workspaces();
    transport.selectWorkspace("beta");

    const result = (await transport.request("factory.cards.start", { id: "beta-1" })) as {
      sessionKey: string;
    };
    expect(result.sessionKey).toBe("agent:programador:new");

    // The launch performs no ticket lifecycle write in either store.
    expect(calls.some((entry) => entry.method === "factory.write.issue.start")).toBe(false);
    expect(calls.some((entry) => entry.method === "factory.write.issue.status")).toBe(false);
    expect(calls.find((entry) => entry.method === "factory.write.ticket.phaseDispatch")?.params).toMatchObject({
      workspaceId: "beta", ticketId: "beta-1",
    });
    expect(calls.some((entry) => entry.method === "sessions.create")).toBe(false);
  });

  it("keeps a single configured store working without a selection", async () => {
    const call = vi.fn(async (method: string) => {
      if (method === "factory.viewer.workspaces.list") {
        return { schemaVersion: 1, workspaces: [{ id: "alpha", name: "Only store" }] };
      }
      if (method === "factory.viewer.snapshot.read") return snapshot();
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call });
    const payload = (await transport.request("factory.cards.list", {})) as { cards: { id: string }[] };
    expect(payload.cards.map((card) => card.id)).toEqual(["a1"]);
    expect(transport.workspaceId()).toBe("alpha");
  });

  it("selects the sole remaining store and detaches stale snapshot state", async () => {
    let workspaces = ["alpha", "beta"];
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "factory.viewer.workspaces.list") {
        return { workspaces: workspaces.map((id) => ({ id })) };
      }
      if (method === "factory.viewer.snapshot.read") {
        const workspaceId = (params as { workspaceId: string }).workspaceId;
        return { ...snapshot(), workspaceId, boards: [] };
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 60_000 });
    await transport.workspaces();
    transport.selectWorkspace("beta");
    await transport.request("factory.cards.list", {});

    workspaces = ["alpha"];
    await transport.workspaces({ refresh: true });
    await transport.request("factory.cards.list", {});

    expect(transport.workspaceId()).toBe("alpha");
    expect(call.mock.calls.filter(([method]) => method === "factory.viewer.snapshot.read")
      .map(([, params]) => (params as { workspaceId: string }).workspaceId))
      .toEqual(["beta", "alpha"]);
  });

  it("clears a removed active store when several alternatives remain", async () => {
    let workspaces = ["alpha", "beta", "gamma"];
    const read = vi.fn(async (method: string, params?: unknown) => {
      if (method === "factory.viewer.workspaces.list") {
        return {
          workspaces: workspaces.map((id) => ({ id })),
          writes: { enabled: true },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        return { ...snapshot(), workspaceId: (params as { workspaceId: string }).workspaceId };
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call: read, ttlMs: 60_000 });
    await transport.workspaces();
    transport.selectWorkspace("beta");
    await transport.request("factory.cards.list", {});

    workspaces = ["alpha", "gamma"];
    await transport.workspaces({ refresh: true });

    expect(transport.workspaceId()).toBeUndefined();
    await expect(transport.request("factory.cards.list", {})).rejects.toMatchObject({
      code: "WORKSPACE_UNSET",
    });
    await expect(transport.request("factory.cards.comment", {
      id: "beta-1",
      body: "must not be written",
    })).rejects.toMatchObject({ code: "WORKSPACE_UNSET" });
    expect(read.mock.calls.filter(([method]) => method === "factory.viewer.snapshot.read"))
      .toHaveLength(1);
    expect(read.mock.calls.filter(([method]) => method.startsWith("factory.write.")))
      .toHaveLength(0);
  });
});

describe("all stores", () => {
  const storeSnapshot = (workspaceId: string): ViewerSnapshot => ({
    ...snapshot(),
    workspaceId,
    boards: [{
      key: "shared",
      epicId: "epic",
      columns: [{ status: "open", issues: [row("issue")] }],
    }],
  });

  it("qualifies duplicate board and card ids by store", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "factory.viewer.workspaces.list") {
        return { workspaces: [{ id: "alpha" }, { id: "beta" }] };
      }
      if (method === "factory.viewer.snapshot.read") {
        return storeSnapshot((params as { workspaceId: string }).workspaceId);
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });
    transport.selectWorkspace("__all_stores__");

    const payload = (await transport.request("factory.cards.list")) as {
      cards: { id: string; metadata: { tickets: { boardId: string } } }[];
      boards: { id: string; total: number }[];
    };

    expect(payload.cards.map((card) => card.id)).toEqual(["alpha/issue", "beta/issue"]);
    expect(payload.cards.map((card) => card.metadata.tickets.boardId)).toEqual([
      "alpha/shared",
      "beta/shared",
    ]);
    expect(payload.boards.map((board) => [board.id, board.total])).toEqual([
      ["alpha/shared", 1],
      ["beta/shared", 1],
    ]);
  });

  it("keeps successful stores visible when another store fails", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "factory.viewer.workspaces.list") {
        return { workspaces: [{ id: "alpha" }, { id: "beta" }] };
      }
      if (method === "factory.viewer.snapshot.read") {
        const workspaceId = (params as { workspaceId: string }).workspaceId;
        if (workspaceId === "beta") throw new Error("beta is offline");
        return storeSnapshot(workspaceId);
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });
    transport.selectWorkspace("__all_stores__");

    const payload = (await transport.request("factory.cards.list")) as {
      cards: { id: string }[];
      partialError: string;
    };
    expect(payload.cards.map((card) => card.id)).toEqual(["alpha/issue"]);
    expect(payload.partialError).toContain("beta: beta is offline");
  });

  it("bounds a slow store so another store still renders", async () => {
    const call = vi.fn(async (method: string, params?: unknown) => {
      if (method === "factory.viewer.workspaces.list") {
        return { workspaces: [{ id: "alpha" }, { id: "beta" }] };
      }
      if (method === "factory.viewer.snapshot.read") {
        const workspaceId = (params as { workspaceId: string }).workspaceId;
        if (workspaceId === "beta") return new Promise(() => undefined);
        return storeSnapshot(workspaceId);
      }
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0, aggregateTimeoutMs: 5 });
    transport.selectWorkspace("__all_stores__");

    const payload = (await transport.request("factory.cards.list")) as {
      cards: { id: string }[];
      partialError: string;
    };
    expect(payload.cards.map((card) => card.id)).toEqual(["alpha/issue"]);
    expect(payload.partialError).toContain("beta: Store beta timed out");
  });

  it("routes writes by the card's qualified identity", async () => {
    const calls: { method: string; params: Record<string, unknown> }[] = [];
    const call = vi.fn(async (method: string, params?: unknown) => {
      calls.push({ method, params: (params ?? {}) as Record<string, unknown> });
      if (method === "factory.viewer.workspaces.list") {
        return {
          workspaces: [{ id: "alpha" }, { id: "beta" }],
          writes: { enabled: true },
        };
      }
      if (method === "factory.viewer.snapshot.read") {
        return storeSnapshot((params as { workspaceId: string }).workspaceId);
      }
      if (method === "factory.viewer.issues.read") {
        return { issue: row("issue", { status: "open" }) };
      }
      if (method === "factory.write.issue.update") return { result: null };
      if (method === "factory.viewer.snapshot.refresh") return { ok: true };
      throw new Error(`unexpected ${method}`);
    });
    const transport = createSnapshotTransport({ call, ttlMs: 0 });
    transport.selectWorkspace("__all_stores__");

    const result = (await transport.request("factory.cards.update", {
      id: "beta/issue",
      patch: { title: "Updated" },
      expectedStatus: "open",
    })) as { card: { id: string } };

    expect(result.card.id).toBe("beta/issue");
    expect(calls.find((entry) => entry.method === "factory.write.issue.update")?.params)
      .toMatchObject({ workspaceId: "beta", issueId: "issue" });
    expect(calls.filter((entry) => entry.method === "factory.viewer.issues.read").every(
      (entry) => entry.params.workspaceId === "beta" && entry.params.issueId === "issue",
    )).toBe(true);
  });
});
