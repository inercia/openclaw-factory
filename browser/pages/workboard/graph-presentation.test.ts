import { describe, expect, it } from "vitest";
import { deriveFactoryFilteredGraph } from "../../lib/workboard/graph-model.ts";
import { createFactoryCard } from "../../lib/workboard/test/index-helpers.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import {
  factoryGraphRelationLabel,
  factoryGraphTopologyKey,
  presentFactoryGraph,
} from "./graph-presentation.ts";

function card(id: string, options: {
  type?: string;
  parentId?: string;
  priority?: FactoryCard["priority"];
  status?: FactoryCard["status"];
  dependencies?: readonly { type: string; issueId: string; dependsOnId: string }[];
} = {}): FactoryCard {
  return createFactoryCard({
    id,
    title: `Title ${id}`,
    priority: options.priority ?? "normal",
    status: options.status ?? "open",
    metadata: {
      tickets: {
        status: options.status ?? "open",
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

describe("Factory graph presentation", () => {
  it("renders compact cards, filtered epic containers and lossless relation labels", () => {
    const epic = card("epic", { type: "epic" });
    const a = card("a", {
      parentId: epic.id,
      status: "in_progress",
      priority: "urgent",
      dependencies: [
        { type: "blocks", issueId: "a", dependsOnId: "b" },
        { type: "custom-wire", issueId: "a", dependsOnId: "outside" },
      ],
    });
    const b = card("b");
    const c = card("c", {
      dependencies: [{ type: "custom-wire", issueId: "c", dependsOnId: "a" }],
    });
    const graph = deriveFactoryFilteredGraph({ loaded: [epic, a, b, c], filtered: [a, b, c] });
    const presentation = presentFactoryGraph(graph);

    const container = presentation.nodes.find((node) => node.data?.id === "epic")!;
    expect(container.classes).toContain("is-filtered");
    expect(container.data?.label).toContain("EPIC · FILTERED");
    const ticket = presentation.nodes.find((node) => node.data?.id === "a")!;
    expect(ticket.data?.parent).toBe("epic");
    expect(ticket.data?.label).toContain("Title a");
    expect(ticket.data?.label).toContain("In progress");
    expect(ticket.data?.label).toContain("Urgent");
    expect(ticket.classes).toContain("status-in_progress");
    expect(ticket.classes).toContain("priority-urgent");
    expect(presentation.edges.map((edge) => edge.data?.label)).toEqual([
      "Blocks",
      "custom-wire",
    ]);
    expect(factoryGraphRelationLabel("relates-to")).toBe("Relates to");
    expect(factoryGraphRelationLabel("vendor-special")).toBe("vendor-special");
  });

  it("keeps topology stable across card-copy refreshes but notices cross-epic changes", () => {
    const epicA = card("epic-a", { type: "epic" });
    const epicB = card("epic-b", { type: "epic" });
    const a = card("a", { parentId: epicA.id });
    const b = card("b", { parentId: epicB.id });
    const cards = [epicA, epicB, a, b];
    const before = deriveFactoryFilteredGraph({ loaded: cards, filtered: cards });
    const copy = deriveFactoryFilteredGraph({
      loaded: cards.map((entry) => ({ ...entry, title: `${entry.title} refreshed` })),
      filtered: cards.map((entry) => ({ ...entry, title: `${entry.title} refreshed` })),
    });
    const changed = deriveFactoryFilteredGraph({
      loaded: cards,
      filtered: [epicA, epicB, { ...a, metadata: { ...a.metadata, tickets: {
        ...a.metadata?.tickets!, parentId: epicB.id,
      } } }, b],
    });

    expect(factoryGraphTopologyKey(copy)).toBe(factoryGraphTopologyKey(before));
    expect(factoryGraphTopologyKey(changed)).not.toBe(factoryGraphTopologyKey(before));
  });

  it("presents large graphs without truncating node or relation identity", () => {
    const epic = card("large-epic", { type: "epic" });
    const tickets = Array.from({ length: 120 }, (_, index) => card(`task-${index}`, {
      parentId: epic.id,
      dependencies: index
        ? [{ type: "blocks", issueId: `task-${index}`, dependsOnId: `task-${index - 1}` }]
        : undefined,
    }));
    const cards = [epic, ...tickets];
    const graph = deriveFactoryFilteredGraph({ loaded: cards, filtered: cards });
    const presentation = presentFactoryGraph(graph);

    expect(presentation.nodes).toHaveLength(121);
    expect(presentation.edges).toHaveLength(119);
    expect(new Set(presentation.nodes.map((node) => node.data?.id)).size).toBe(121);
    expect(new Set(presentation.edges.map((edge) => edge.data?.id)).size).toBe(119);
  });
});
