import { describe, expect, it } from "vitest";
import { createFactoryCard, createFactoryTestClient } from "./test/index-helpers.ts";
import {
  applyArchivePlan,
  applyDeletePlan,
  applyDeleteScope,
  applyMovePlan,
  applyMoveScope,
  type CascadeContext,
} from "./scope-cascade.ts";
import type { DescendantPlan, ScopePlan } from "./descendants.ts";
import type { FactoryDescendantRecord, FactoryStatus } from "./types.ts";
import { factoryTestHost } from "../../test/host.setup.ts";

const WORKSPACE = "ws";

function planOf(
  records: Array<Partial<FactoryDescendantRecord> & { id: string }>,
  rootStatus: FactoryStatus = "open",
): DescendantPlan {
  return {
    root: { id: "root", title: "Root", status: rootStatus },
    records: records.map((record) => ({
      title: record.id,
      status: "open" as FactoryStatus,
      depth: 1,
      parentId: "root",
      childIds: [],
      ...record,
    })),
  };
}

function bulkPlan(
  options: { childStatus?: FactoryStatus; secondStatus?: FactoryStatus } = {},
): ScopePlan {
  return {
    roots: [
      {
        id: "p1",
        title: "P1",
        status: "open",
        depth: 0,
        childIds: ["c1"],
        selected: true,
        observedUpdatedAt: 10,
      },
      {
        id: "p2",
        title: "P2",
        status: options.secondStatus ?? "open",
        depth: 0,
        childIds: [],
        selected: true,
        observedUpdatedAt: 11,
      },
    ],
    records: [
      {
        id: "c1",
        title: "C1",
        status: options.childStatus ?? "open",
        depth: 1,
        parentId: "p1",
        childIds: [],
        selected: false,
      },
    ],
  };
}

function context(client: unknown, sessions: readonly unknown[] = []): CascadeContext {
  return {
    host: factoryTestHost().host as never,
    client: client as never,
    sessions,
    workspaceId: WORKSPACE,
  };
}

function activeSession(ticketId: string) {
  return {
    key: `agent:main:${ticketId}`,
    status: "running",
    pluginExtensions: [
      {
        pluginId: "factory",
        namespace: "ticket",
        value: {
          schemaVersion: 1,
          workspaceId: WORKSPACE,
          ticketId,
          launchSource: "manual",
          startedAt: "2026-01-01T00:00:00Z",
        },
      },
    ],
  };
}

function treeClient(tree: Record<string, string[]>, onWrite?: (method: string, id: string) => void) {
  return createFactoryTestClient((method, params) => {
    if (method === "factory.cards.children") {
      const issueId = (params as { issueId: string }).issueId;
      return {
        children: (tree[issueId] ?? []).map((id) => ({
          id,
          title: id,
          status: "open",
          issueType: "task",
          priority: 2,
        })),
      };
    }
    if (method === "factory.cards.move") {
      const id = (params as { id: string }).id;
      onWrite?.(method, id);
      return { card: null };
    }
    if (method === "factory.cards.delete") {
      const id = (params as { id: string }).id;
      onWrite?.(method, id);
      return { deleted: true };
    }
    throw new Error(`Unexpected request: ${method}`);
  });
}

function conflictError(id: string) {
  return Object.assign(new Error("The ticket changed while the request was in flight"), {
    code: "factory_conflict",
    gatewayCode: "CONFLICT",
    details: {
      type: "factory_card_conflict",
      card: createFactoryCard({ id, updatedAt: 9 }),
    },
  });
}

describe("move scope", () => {
  it("moves descendants that differ and leaves already-target records alone", async () => {
    const writes: string[] = [];
    const client = createFactoryTestClient((method, params) => {
      expect(method).toBe("factory.cards.move");
      writes.push((params as { id: string }).id);
      return { card: null };
    });
    const report = await applyMoveScope(
      context(client),
      planOf([
        { id: "a" },
        { id: "b", status: "in_progress" },
        { id: "a1", depth: 2, parentId: "a" },
      ]),
      "in_progress",
      { includeDescendants: true },
    );
    expect(report.moved).toEqual(["a", "a1", "root"]);
    expect(report.unchanged).toEqual(["b"]);
    expect(writes).toEqual(["a", "a1", "root"]);
  });

  it("closes leaves before the parent and never force-closes a blocked record", async () => {
    const writes: string[] = [];
    const client = createFactoryTestClient((method, params) => {
      writes.push((params as { id: string }).id);
      return { card: null };
    });
    const report = await applyMoveScope(
      context(client),
      planOf([{ id: "a" }, { id: "a1", depth: 2, parentId: "a" }, { id: "b", status: "blocked" }]),
      "closed",
      { includeDescendants: true },
    );
    expect(writes).toEqual(["a1", "a"]);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { id: "b", reason: "blocked" },
        { id: "root", reason: "descendant-left-behind" },
      ]),
    );
    expect(report.moved).toEqual(["a1", "a"]);
  });

  it("skips an active descendant and reports it", async () => {
    const client = treeClient({ root: ["a", "b"], a: [], b: [] });
    const report = await applyMoveScope(
      context(client, [activeSession("b")]),
      planOf([{ id: "a" }, { id: "b" }]),
      "in_progress",
      { includeDescendants: true },
    );
    expect(report.moved).toEqual(["a", "root"]);
    expect(report.skipped).toEqual([{ id: "b", reason: "active" }]);
  });

  it("moves only the confirmed root when descendants are excluded", async () => {
    const writes: string[] = [];
    const client = createFactoryTestClient((_method, params) => {
      writes.push((params as { id: string }).id);
      return { card: null };
    });
    await applyMoveScope(context(client), planOf([{ id: "a" }]), "in_progress", {
      includeDescendants: false,
    });
    expect(writes).toEqual(["root"]);
  });
});

describe("delete scope", () => {
  it("deletes leaves first and retains ancestors of skipped descendants", async () => {
    const writes: string[] = [];
    const client = treeClient(
      { root: ["a", "b"], a: ["a1"], a1: [], b: [] },
      (method, id) => writes.push(`${method}:${id}`),
    );
    const report = await applyDeleteScope(
      context(client, [activeSession("b")]),
      planOf([
        { id: "a", childIds: ["a1"] },
        { id: "b" },
        { id: "a1", depth: 2, parentId: "a" },
      ]),
      { includeDescendants: true },
    );
    expect(report.deleted).toEqual(["a1", "a"]);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { id: "b", reason: "active" },
        { id: "root", reason: "descendant-left-behind" },
      ]),
    );
    expect(writes).toEqual([
      "factory.cards.move:a1",
      "factory.cards.delete:a1",
      "factory.cards.move:a",
      "factory.cards.delete:a",
    ]);
  });

  it("retains a parent when a descendant delete fails", async () => {
    const client = createFactoryTestClient((method, params) => {
      if (method === "factory.cards.children") {
        const issueId = (params as { issueId: string }).issueId;
        const tree: Record<string, string[]> = { root: ["a"], a: ["a1"], a1: [] };
        return {
          children: (tree[issueId] ?? []).map((id) => ({
            id,
            title: id,
            status: "open",
            issueType: "task",
            priority: 2,
          })),
        };
      }
      if (method === "factory.cards.move") return { card: null };
      if (method === "factory.cards.delete") {
        throw new Error("The ticket could not be deleted");
      }
      throw new Error(`Unexpected request: ${method}`);
    });
    const report = await applyDeleteScope(
      context(client),
      planOf([{ id: "a", childIds: ["a1"] }, { id: "a1", depth: 2, parentId: "a" }]),
      { includeDescendants: true },
    );
    expect(report.deleted).toEqual([]);
    expect(report.failed.map((entry) => entry.id)).toEqual(["a1"]);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { id: "a", reason: "descendant-left-behind" },
        { id: "root", reason: "descendant-left-behind" },
      ]),
    );
  });

  it("writes nothing when the hierarchy changed after the confirmation", async () => {
    const writes: string[] = [];
    const client = treeClient({ root: ["a", "new"], a: [] }, (method, id) =>
      writes.push(`${method}:${id}`),
    );
    const report = await applyDeleteScope(context(client), planOf([{ id: "a" }]), {
      includeDescendants: true,
    });
    expect(report.conflicts).toEqual([{ id: "root", message: "children-changed" }]);
    expect(report.deleted).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("reports a guard conflict and keeps the record and its ancestors", async () => {
    const client = createFactoryTestClient((method, params) => {
      if (method === "factory.cards.children") {
        const issueId = (params as { issueId: string }).issueId;
        const tree: Record<string, string[]> = { root: ["a"], a: ["a1"], a1: [] };
        return {
          children: (tree[issueId] ?? []).map((id) => ({
            id,
            title: id,
            status: "open",
            issueType: "task",
            priority: 2,
          })),
        };
      }
      if (method === "factory.cards.move") {
        const id = (params as { id: string }).id;
        if (id === "a1") throw conflictError(id);
        return { card: null };
      }
      if (method === "factory.cards.delete") return { deleted: true };
      throw new Error(`Unexpected request: ${method}`);
    });
    const report = await applyDeleteScope(
      context(client),
      planOf([{ id: "a", childIds: ["a1"] }, { id: "a1", depth: 2, parentId: "a" }]),
      { includeDescendants: true },
    );
    expect(report.deleted).toEqual([]);
    expect(report.conflicts.map((entry) => entry.id)).toEqual(["a1"]);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { id: "a", reason: "descendant-left-behind" },
        { id: "root", reason: "descendant-left-behind" },
      ]),
    );
  });

  it("deletes only the root when descendants are excluded", async () => {
    const writes: string[] = [];
    const client = treeClient({ root: ["a"], a: [] }, (method, id) =>
      writes.push(`${method}:${id}`),
    );
    const report = await applyDeleteScope(context(client), planOf([{ id: "a" }]), {
      includeDescendants: false,
    });
    expect(report.deleted).toEqual(["root"]);
    expect(writes).toEqual(["factory.cards.delete:root"]);
  });
});

describe("bulk scope apply", () => {
  it("moves the union once, descendants before their selected roots", async () => {
    const calls: Array<{ id: string; expectedStatus?: string; expectedUpdatedAt?: number }> = [];
    const client = createFactoryTestClient((method, params) => {
      expect(method).toBe("factory.cards.move");
      calls.push(params as { id: string });
      return { card: null };
    });
    const report = await applyMovePlan(context(client), bulkPlan(), "in_progress", {
      includeDescendants: true,
    });
    expect(report.moved).toEqual(["c1", "p1", "p2"]);
    expect(calls.map((call) => call.id)).toEqual(["c1", "p1", "p2"]);
    expect(calls[0]).toMatchObject({ status: "in_progress", expectedStatus: "open" });
    expect(calls[1]).toMatchObject({ expectedUpdatedAt: 10 });
    expect(calls[2]).toMatchObject({ expectedUpdatedAt: 11 });
  });

  it("keeps a blocked descendant and its own root in place", async () => {
    const calls: string[] = [];
    const client = createFactoryTestClient((_method, params) => {
      calls.push((params as { id: string }).id);
      return { card: null };
    });
    const report = await applyMovePlan(
      context(client),
      bulkPlan({ childStatus: "blocked" }),
      "closed",
      { includeDescendants: true },
    );
    expect(report.moved).toEqual(["p2"]);
    expect(calls).toEqual(["p2"]);
    expect(report.skipped).toEqual(
      expect.arrayContaining([
        { id: "c1", reason: "blocked" },
        { id: "p1", reason: "descendant-left-behind" },
      ]),
    );
  });

  it("archives descendants and selected roots with their own guards", async () => {
    const calls: Array<{ id: string; expectedStatus?: string; expectedUpdatedAt?: number }> = [];
    const client = createFactoryTestClient((method, params) => {
      expect(method).toBe("factory.cards.archive");
      calls.push(params as { id: string });
      return { card: createFactoryCard({ id: (params as { id: string }).id }) };
    });
    const report = await applyArchivePlan(context(client), bulkPlan({ secondStatus: "deferred" }), {
      includeDescendants: true,
    });
    expect(report.archived).toEqual(["c1", "p1"]);
    expect(report.unchanged).toEqual(["p2"]);
    expect(calls.map((call) => call.id)).toEqual(["c1", "p1"]);
    expect(calls[0]).toMatchObject({ archived: true, expectedStatus: "open" });
    expect(calls[1]).toMatchObject({ expectedUpdatedAt: 10 });
  });

  it("deletes a multi-root union leaf-first with a guarded write per record", async () => {
    const writes: string[] = [];
    const client = treeClient(
      { p1: ["c1"], c1: [], p2: [] },
      (method, id) => writes.push(`${method}:${id}`),
    );
    const report = await applyDeletePlan(context(client), bulkPlan(), {
      includeDescendants: true,
    });
    expect(report.deleted).toEqual(["c1", "p1", "p2"]);
    expect(writes).toEqual([
      "factory.cards.move:c1",
      "factory.cards.delete:c1",
      "factory.cards.move:p1",
      "factory.cards.delete:p1",
      "factory.cards.move:p2",
      "factory.cards.delete:p2",
    ]);
  });

  it("deletes only selected cards, still leaf-first, when descendants are excluded", async () => {
    const writes: string[] = [];
    const client = treeClient(
      { p1: ["c1"], c1: [] },
      (method, id) => writes.push(`${method}:${id}`),
    );
    const plan: ScopePlan = {
      roots: [
        {
          id: "p1",
          title: "P1",
          status: "open",
          depth: 0,
          childIds: ["c1"],
          selected: true,
          observedUpdatedAt: 10,
        },
      ],
      records: [
        {
          id: "c1",
          title: "C1",
          status: "open",
          depth: 1,
          parentId: "p1",
          childIds: [],
          selected: true,
          observedUpdatedAt: 12,
        },
      ],
    };
    const report = await applyDeletePlan(context(client), plan, { includeDescendants: false });
    expect(report.deleted).toEqual(["c1", "p1"]);
    expect(writes).toEqual(["factory.cards.delete:c1", "factory.cards.delete:p1"]);
  });

  it("moves a selected card below another selected card when descendants are excluded", async () => {
    const writes: string[] = [];
    const client = createFactoryTestClient((method, params) => {
      expect(method).toBe("factory.cards.move");
      writes.push((params as { id: string }).id);
      return { card: null };
    });
    const plan: ScopePlan = {
      roots: [
        {
          id: "p1",
          title: "P1",
          status: "open",
          depth: 0,
          childIds: ["c1"],
          selected: true,
          observedUpdatedAt: 10,
        },
      ],
      records: [
        {
          id: "c1",
          title: "C1",
          status: "open",
          depth: 1,
          parentId: "p1",
          childIds: [],
          selected: true,
          observedUpdatedAt: 12,
        },
      ],
    };
    const report = await applyMovePlan(context(client), plan, "in_progress", {
      includeDescendants: false,
    });
    expect(report.moved).toEqual(["c1", "p1"]);
    expect(writes).toEqual(["c1", "p1"]);
  });

  it("archives a selected card below another selected card when descendants are excluded", async () => {
    const writes: string[] = [];
    const client = createFactoryTestClient((method, params) => {
      expect(method).toBe("factory.cards.archive");
      writes.push((params as { id: string }).id);
      return { card: createFactoryCard({ id: (params as { id: string }).id }) };
    });
    const plan: ScopePlan = {
      roots: [
        {
          id: "p1",
          title: "P1",
          status: "open",
          depth: 0,
          childIds: ["c1"],
          selected: true,
          observedUpdatedAt: 10,
        },
      ],
      records: [
        {
          id: "c1",
          title: "C1",
          status: "open",
          depth: 1,
          parentId: "p1",
          childIds: [],
          selected: true,
          observedUpdatedAt: 12,
        },
      ],
    };
    const report = await applyArchivePlan(context(client), plan, {
      includeDescendants: false,
    });
    expect(report.archived).toEqual(["c1", "p1"]);
    expect(writes).toEqual(["c1", "p1"]);
  });

  it("revalidates a bulk move and writes nothing when a hierarchy changed", async () => {
    const writes: string[] = [];
    const client = treeClient(
      { p1: ["c1", "new"], c1: [], p2: [] },
      (method, id) => writes.push(`${method}:${id}`),
    );
    const report = await applyMovePlan(context(client), bulkPlan(), "in_progress", {
      includeDescendants: true,
      revalidate: true,
    });
    expect(report.conflicts).toEqual([{ id: "p1", message: "children-changed" }]);
    expect(report.moved).toEqual([]);
    expect(writes).toEqual([]);
  });

  it("writes nothing when any union hierarchy changed after the confirmation", async () => {
    const writes: string[] = [];
    const client = treeClient(
      { p1: ["c1", "new"], c1: [], p2: [] },
      (method, id) => writes.push(`${method}:${id}`),
    );
    const report = await applyDeletePlan(context(client), bulkPlan(), {
      includeDescendants: true,
    });
    expect(report.conflicts).toEqual([{ id: "p1", message: "children-changed" }]);
    expect(report.deleted).toEqual([]);
    expect(writes).toEqual([]);
  });
});
