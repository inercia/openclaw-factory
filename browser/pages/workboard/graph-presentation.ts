import type { ElementDefinition } from "cytoscape";
import type { FactoryFilteredGraph, FactoryGraphEntry } from "../../lib/workboard/graph-model.ts";
import { formatPriorityLabel, formatStatusLabel } from "./view-helpers.tsx";

const relationLabels: Readonly<Record<string, string>> = {
  blocks: "Blocks",
  "conditional-blocks": "Conditionally blocks",
  related: "Related",
  "relates-to": "Relates to",
};

export function factoryGraphRelationLabel(type: string): string {
  return relationLabels[type] ?? type;
}

function compactLabel(entry: FactoryGraphEntry): string[] {
  const { card } = entry;
  const metadata = [
    formatStatusLabel(card.status),
    card.priority === "normal" ? null : formatPriorityLabel(card.priority),
    card.agentId?.trim() || null,
  ].filter((value): value is string => Boolean(value));
  const notices = [
    entry.hiddenRelationCount > 0
      ? `${entry.hiddenRelationCount} hidden relation${entry.hiddenRelationCount === 1 ? "" : "s"}`
      : null,
    entry.hiddenParent ? "Parent not loaded" : null,
  ].filter((value): value is string => Boolean(value));
  return [card.id, card.title, metadata.join(" · "), notices.join(" · ")].filter(Boolean);
}

function ticketClasses(entry: FactoryGraphEntry): string {
  return [
    "factory-ticket",
    `status-${entry.card.status}`,
    `priority-${entry.card.priority}`,
    entry.card.metadata?.archivedAt ? "is-archived" : "",
  ].filter(Boolean).join(" ");
}

/** Convert the canonical filtered graph into Cytoscape presentation data. */
export function presentFactoryGraph(graph: FactoryFilteredGraph): {
  nodes: ElementDefinition[];
  edges: ElementDefinition[];
} {
  const nodes: ElementDefinition[] = [
    ...graph.containers.map((entry) => ({
      data: {
        id: entry.id,
        label: [
          `EPIC${entry.filteredOut ? " · FILTERED" : ""}`,
          entry.card.title,
          entry.card.id,
        ].join("\n"),
        kind: "epic",
        filtered: entry.filteredOut,
        status: entry.card.status,
      },
      classes: [
        "factory-epic",
        entry.filteredOut ? "is-filtered" : "",
      ].filter(Boolean).join(" "),
    })),
    ...graph.nodes.map((entry) => ({
      data: {
        id: entry.id,
        label: compactLabel(entry).join("\n"),
        parent: entry.containerId ?? undefined,
        kind: "ticket",
        status: entry.card.status,
        priority: entry.card.priority,
        filtered: false,
      },
      classes: ticketClasses(entry),
    })),
  ];
  const edges: ElementDefinition[] = graph.edges.map((edge) => ({
    data: {
      id: edge.id,
      source: edge.sourceId,
      target: edge.targetId,
      label: factoryGraphRelationLabel(edge.type),
      relationType: edge.type,
    },
    classes: relationLabels[edge.type] ? "is-known" : "is-unknown",
  }));
  return { nodes, edges };
}

/** Stable topology identity; card copy and status edits need no graph re-layout. */
export function factoryGraphTopologyKey(graph: FactoryFilteredGraph): string {
  return JSON.stringify({
    nodes: [...graph.nodes, ...graph.containers]
      .map((entry) => [entry.id, entry.containerId, entry.filteredOut])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
    edges: graph.edges
      .map((edge) => [edge.id, edge.sourceId, edge.targetId, edge.type])
      .sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))),
  });
}
