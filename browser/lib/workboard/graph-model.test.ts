import { describe, expect, it } from "vitest";
import { createFactoryCard } from "./test/index-helpers.ts";
import { deriveFactoryFilteredGraph } from "./graph-model.ts";
import type { FactoryCard } from "./types.ts";

function card(
  id: string,
  options: {
    type?: string;
    parentId?: string;
    dependencies?: readonly { type: string; issueId: string; dependsOnId: string }[];
  } = {},
): FactoryCard {
  return createFactoryCard({
    id,
    title: id,
    metadata: {
      tickets: {
        status: "open",
        type: options.type ?? "task",
        ...(options.parentId ? { parentId: options.parentId } : {}),
        ...(options.dependencies ? { dependencies: options.dependencies } : {}),
        dependencyCount: options.dependencies?.length ?? 0,
        dependentCount: 0,
        commentCount: 0,
      },
    },
  });
}

describe("filtered Factory graph model", () => {
  it("uses visible epics for authoritative containment and keeps filtered epics hidden", () => {
    const epic = card("epic", { type: "epic" });
    const filteredEpic = card("filtered-epic", { type: "epic" });
    const child = card("child", { parentId: "epic" });
    const stranded = card("stranded", { parentId: "filtered-epic" });
    const orphan = card("orphan", { parentId: "missing-epic" });
    const graph = deriveFactoryFilteredGraph({
      loaded: [stranded, filteredEpic, orphan, child, epic],
      filtered: [stranded, orphan, child, epic],
    });

    expect(graph.containers.map((entry) => [entry.id, entry.filteredOut])).toEqual([
      ["epic", false],
      ["filtered-epic", true],
    ]);
    expect(graph.nodes.map((entry) => [entry.id, entry.containerId])).toEqual([
      ["child", "epic"],
      ["orphan", null],
      ["stranded", "filtered-epic"],
    ]);
    expect(graph.hiddenParentCount).toBe(1);
    expect(graph.nodes.find((entry) => entry.id === "stranded")?.hiddenParent).toBe(false);
    expect(graph.nodes.find((entry) => entry.id === "orphan")?.hiddenParent).toBe(true);
  });

  it("preserves visible relation types, omits parent-child edges and counts hidden endpoints", () => {
    const a = card("a", {
      dependencies: [
        { type: "custom-unknown", issueId: "a", dependsOnId: "b" },
        { type: "blocks", issueId: "a", dependsOnId: "epic" },
        { type: "blocks", issueId: "a", dependsOnId: "hidden" },
        { type: "parent-child", issueId: "a", dependsOnId: "epic" },
      ],
    });
    const b = card("b");
    const hidden = card("hidden", {
      dependencies: [{ type: "related", issueId: "hidden", dependsOnId: "b" }],
    });
    const epic = card("epic", { type: "epic" });
    const graph = deriveFactoryFilteredGraph({
      loaded: [hidden, b, epic, a],
      filtered: [b, epic, a],
    });

    expect(graph.edges).toEqual([
      {
        id: 'relation:["a","b","custom-unknown"]',
        sourceId: "a",
        targetId: "b",
        type: "custom-unknown",
      },
      {
        id: 'relation:["a","epic","blocks"]',
        sourceId: "epic",
        targetId: "a",
        type: "blocks",
      },
    ]);
    expect(graph.hiddenRelationCount).toBe(2);
    expect(graph.nodes.find((entry) => entry.id === "a")?.hiddenRelationCount).toBe(1);
    expect(graph.nodes.find((entry) => entry.id === "b")?.hiddenRelationCount).toBe(1);
    expect(graph.edges.some((edge) => edge.type === "parent-child")).toBe(false);
  });

  it("draws blocking relations from the blocker to the blocked ticket", () => {
    const blocked = card("blocked", {
      dependencies: [
        { type: "blocks", issueId: "blocked", dependsOnId: "blocker" },
        { type: "conditional-blocks", issueId: "blocked", dependsOnId: "conditional" },
        { type: "related", issueId: "blocked", dependsOnId: "neighbor" },
      ],
    });
    const graph = deriveFactoryFilteredGraph({
      loaded: [blocked, card("blocker"), card("conditional"), card("neighbor")],
      filtered: [blocked, card("blocker"), card("conditional"), card("neighbor")],
    });

    expect(graph.edges.map(({ sourceId, targetId, type }) => ({ sourceId, targetId, type }))).toEqual([
      { sourceId: "blocked", targetId: "neighbor", type: "related" },
      { sourceId: "blocker", targetId: "blocked", type: "blocks" },
      { sourceId: "conditional", targetId: "blocked", type: "conditional-blocks" },
    ]);
  });

  it("deduplicates relation evidence and returns stable identifiers and ordering", () => {
    const relation = { type: "relates-to", issueId: "z", dependsOnId: "a" };
    const z = card("z", { dependencies: [relation] });
    const a = card("a", { dependencies: [relation] });
    const first = deriveFactoryFilteredGraph({ loaded: [z, a], filtered: [z, a] });
    const second = deriveFactoryFilteredGraph({ loaded: [a, z], filtered: [a, z] });

    expect(first).toEqual(second);
    expect(first.nodes.map((entry) => entry.id)).toEqual(["a", "z"]);
    expect(first.edges).toHaveLength(1);
    expect(first.edges[0]?.id).toBe('relation:["z","a","relates-to"]');
  });

  it("retains cross-epic relations while grouping each endpoint", () => {
    const epicA = card("epic-a", { type: "epic" });
    const epicB = card("epic-b", { type: "epic" });
    const a = card("a", {
      parentId: epicA.id,
      dependencies: [{ type: "blocks", issueId: "a", dependsOnId: "b" }],
    });
    const b = card("b", { parentId: epicB.id });
    const graph = deriveFactoryFilteredGraph({
      loaded: [epicA, epicB, a, b],
      filtered: [epicA, epicB, a, b],
    });

    expect(graph.nodes.map(({ id, containerId }) => ({ id, containerId }))).toEqual([
      { id: "a", containerId: "epic-a" },
      { id: "b", containerId: "epic-b" },
    ]);
    expect(graph.edges).toEqual([
      expect.objectContaining({ sourceId: "b", targetId: "a", type: "blocks" }),
    ]);
  });

  it("returns an empty graph for an empty visible set without exposing loaded tickets", () => {
    const graph = deriveFactoryFilteredGraph({ loaded: [card("hidden")], filtered: [] });
    expect(graph).toEqual({
      nodes: [],
      containers: [],
      edges: [],
      hiddenRelationCount: 0,
      hiddenParentCount: 0,
    });
  });
});
