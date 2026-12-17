import { describe, expect, it, vi } from "vitest";
import {
  CHILD_READ_CAP,
  DESCENDANT_DEPTH_LIMIT,
  DESCENDANT_RECORD_LIMIT,
  loadDescendantPlan,
  loadScopePlan,
} from "./descendants.ts";

type Children = Record<string, string[]>;

function child(id: string, status = "open") {
  return { id, title: `Title ${id}`, status, issueType: "task", priority: 2 };
}

/** A client that answers the authoritative children read from a tree. */
function treeClient(tree: Children, failures: Record<string, string> = {}) {
  return {
    request: vi.fn(async (method: string, params?: unknown) => {
      if (method !== "factory.cards.children") throw new Error(`Unexpected request: ${method}`);
      const issueId = (params as { issueId?: string } | undefined)?.issueId ?? "";
      if (failures[issueId]) {
        return { children: [], childrenError: { code: failures[issueId] } };
      }
      return { children: (tree[issueId] ?? []).map((id) => child(id)) };
    }),
  };
}

const root = { id: "root", title: "Root", status: "open" } as const;

describe("descendant plan", () => {
  it("walks recursive children of an ordinary parent, not only epics", async () => {
    const client = treeClient({
      root: ["child", "sibling"],
      child: ["grandchild"],
      grandchild: [],
      sibling: [],
    });
    const plan = await loadDescendantPlan(client, root);
    expect(plan.incomplete).toBeUndefined();
    expect(plan.records.map((record) => record.id)).toEqual([
      "child",
      "sibling",
      "grandchild",
    ]);
    expect(plan.records.find((record) => record.id === "grandchild")).toMatchObject({
      depth: 2,
      parentId: "child",
    });
    expect(plan.records.find((record) => record.id === "child")?.childIds).toEqual([
      "grandchild",
    ]);
  });

  it("reports no records for a leaf", async () => {
    const plan = await loadDescendantPlan(treeClient({ root: [] }), root);
    expect(plan.records).toEqual([]);
    expect(plan.incomplete).toBeUndefined();
  });

  it("is incomplete when a descendants read fails", async () => {
    const plan = await loadDescendantPlan(
      treeClient({ root: ["child"], child: [] }, { child: "unavailable" }),
      root,
    );
    expect(plan.incomplete).toBe("unreadable");
    expect(plan.records.map((record) => record.id)).toEqual(["child"]);
  });

  it("detects a cycle instead of walking it forever", async () => {
    const plan = await loadDescendantPlan(
      treeClient({ root: ["child"], child: ["root"] }),
      root,
    );
    expect(plan.incomplete).toBe("cycle");
    expect(plan.records.map((record) => record.id)).toEqual(["child"]);
  });

  it("stops at the depth limit", async () => {
    const tree: Children = { root: ["level-1"] };
    for (let depth = 1; depth <= DESCENDANT_DEPTH_LIMIT + 1; depth += 1) {
      tree[`level-${depth}`] = [`level-${depth + 1}`];
    }
    const plan = await loadDescendantPlan(treeClient(tree), root);
    expect(plan.incomplete).toBe("depth");
    expect(plan.records).toHaveLength(DESCENDANT_DEPTH_LIMIT);
  });

  it("treats a full children page as a truncated read", async () => {
    const client = {
      request: vi.fn(async () => ({
        children: Array.from({ length: CHILD_READ_CAP }, (_, index) => child(`child-${index}`)),
      })),
    };
    const plan = await loadDescendantPlan(client, root);
    expect(plan.incomplete).toBe("truncated");
  });

  it("stops at the record limit", async () => {
    const parents = Array.from({ length: 150 }, (_, index) => `a-${index}`);
    const tree: Children = { root: parents };
    for (const parent of parents) tree[parent] = [`b-${parent}`];
    for (const parent of parents) tree[`b-${parent}`] = [];
    const plan = await loadDescendantPlan(treeClient(tree), root);
    expect(plan.incomplete).toBe("limit");
    expect(plan.records).toHaveLength(DESCENDANT_RECORD_LIMIT);
  });
});

describe("union scope plan", () => {
  it("lists a selected card below another selected card once, at its depth", async () => {
    const client = treeClient({
      parent: ["middle"],
      middle: ["leaf"],
      other: [],
    });
    const plan = await loadScopePlan(client, [
      { id: "parent", title: "Parent", status: "open" },
      { id: "middle", title: "Middle", status: "open" },
      { id: "other", title: "Other", status: "open" },
    ]);
    expect(plan.roots.map((node) => node.id)).toEqual(["parent", "other"]);
    expect(plan.records.map((node) => node.id)).toEqual(["middle", "leaf"]);
    expect(plan.records.find((node) => node.id === "middle")).toMatchObject({
      selected: true,
      depth: 1,
      parentId: "parent",
      childIds: ["leaf"],
    });
    expect(plan.records.find((node) => node.id === "leaf")).toMatchObject({
      selected: false,
      depth: 2,
      parentId: "middle",
    });
    expect(plan.incomplete).toBeUndefined();
  });

  it("keeps the shared record budget for every selected root", async () => {
    const left = Array.from({ length: 120 }, (_, index) => `left-${index}`);
    const right = Array.from({ length: 120 }, (_, index) => `right-${index}`);
    const tree: Children = { left: left, right: right };
    for (const id of [...left, ...right]) tree[id] = [];
    const plan = await loadScopePlan(treeClient(tree), [
      { id: "left", title: "Left", status: "open" },
      { id: "right", title: "Right", status: "open" },
    ]);
    expect(plan.incomplete).toBe("limit");
    expect(plan.records).toHaveLength(DESCENDANT_RECORD_LIMIT);
  });

  it("reports an unreadable subtree anywhere in the selection", async () => {
    const plan = await loadScopePlan(
      treeClient({ parent: ["child"], child: [], other: [] }, { child: "unavailable" }),
      [
        { id: "parent", title: "Parent", status: "open" },
        { id: "other", title: "Other", status: "open" },
      ],
    );
    expect(plan.incomplete).toBe("unreadable");
    expect(plan.records.map((node) => node.id)).toEqual(["child"]);
  });
});
