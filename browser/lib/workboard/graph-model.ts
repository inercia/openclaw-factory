import type { FactoryCard } from "./types.ts";
import { ancestorEpicOf } from "./epic-color.ts";

export type FactoryGraphEntry = {
  /** Stable ticket id, shared by ticket nodes and epic containers. */
  readonly id: string;
  readonly card: FactoryCard;
  /** Direct authoritative parent when that parent is also visible. */
  readonly parentId: string | null;
  /** Loaded epic that owns this entry; null for roots and missing epics. */
  readonly containerId: string | null;
  /** Nearest loaded epic, used for restrained subtree color accents. */
  readonly epicId: string | null;
  readonly hiddenRelationCount: number;
  /** The graph keeps a filtered epic as a container, but not as a ticket. */
  readonly filteredOut: boolean;
  readonly hiddenParent: boolean;
};

export type FactoryGraphEdge = {
  readonly id: string;
  readonly sourceId: string;
  readonly targetId: string;
  /** Lossless source relationship type, including unknown values. */
  readonly type: string;
};

export type FactoryFilteredGraph = {
  readonly nodes: readonly FactoryGraphEntry[];
  readonly containers: readonly FactoryGraphEntry[];
  readonly edges: readonly FactoryGraphEdge[];
  readonly hiddenRelationCount: number;
  readonly hiddenParentCount: number;
};

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isEpic(card: FactoryCard): boolean {
  return card.metadata?.tickets?.type === "epic";
}

function relationKey(sourceId: string, targetId: string, type: string): string {
  return `relation:${JSON.stringify([sourceId, targetId, type])}`;
}

function relationEndpoints(issueId: string, dependsOnId: string, type: string) {
  // Beads stores a blocker relation on the blocked issue: issueId depends on
  // dependsOnId. Present the arrow from the blocker toward the blocked ticket.
  // Other relation kinds retain the authoritative record direction; their
  // meaning must not be inferred from a known subset of bd vocabulary.
  return type === "blocks" || type === "conditional-blocks"
    ? { sourceId: dependsOnId, targetId: issueId }
    : { sourceId: issueId, targetId: dependsOnId };
}

/**
 * Build a deterministic graph projection from the already-filtered card set.
 * Loaded cards provide relation evidence for hidden counts and filtered epic
 * containers, but only filtered non-epics become graph ticket nodes.
 */
export function deriveFactoryFilteredGraph(input: {
  loaded: readonly FactoryCard[];
  filtered: readonly FactoryCard[];
}): FactoryFilteredGraph {
  const loadedById = new Map(input.loaded.map((card) => [card.id, card]));
  const visibleById = new Map(input.filtered.map((card) => [card.id, card]));
  const hiddenRelations = new Map<string, number>();
  const relationByKey = new Map<string, FactoryGraphEdge>();
  let hiddenRelationCount = 0;

  for (const card of input.loaded) {
    for (const relation of card.metadata?.tickets?.dependencies ?? []) {
      const sourceId = relation.issueId;
      const targetId = relation.dependsOnId;
      const type = relation.type;
      const sourceVisible = visibleById.has(sourceId);
      const targetVisible = visibleById.has(targetId);
      const key = relationKey(sourceId, targetId, type);
      if (relationByKey.has(key)) {
        continue;
      }
      if (sourceVisible && targetVisible) {
        if (type !== "parent-child") {
          relationByKey.set(key, {
            id: key,
            ...relationEndpoints(sourceId, targetId, type),
            type,
          });
        }
      } else if (sourceVisible || targetVisible) {
        hiddenRelationCount += 1;
        const visibleId = sourceVisible ? sourceId : targetId;
        hiddenRelations.set(visibleId, (hiddenRelations.get(visibleId) ?? 0) + 1);
        // Mark the relation as seen without putting a hidden endpoint in the graph.
        relationByKey.set(key, { id: key, sourceId, targetId, type });
      }
    }
  }

  let hiddenParentCount = 0;
  const entryFor = (card: FactoryCard, filteredOut = false): FactoryGraphEntry => {
    const declaredParentId = card.metadata?.tickets?.parentId;
    const parentId =
      declaredParentId && declaredParentId !== card.id && visibleById.has(declaredParentId)
        ? declaredParentId
        : null;
    const loadedParent = declaredParentId ? loadedById.get(declaredParentId) : undefined;
    const hiddenParent = Boolean(
      declaredParentId && declaredParentId !== card.id && !loadedParent,
    );
    if (hiddenParent) {
      hiddenParentCount += 1;
    }
    return {
      id: card.id,
      card,
      parentId,
      containerId: loadedParent && isEpic(loadedParent) ? loadedParent.id : null,
      epicId: ancestorEpicOf(card, loadedById) ?? null,
      hiddenRelationCount: hiddenRelations.get(card.id) ?? 0,
      filteredOut,
      hiddenParent,
    };
  };

  const sorted = [...input.filtered].sort((left, right) => compareText(left.id, right.id));
  const nodes = sorted.filter((card) => !isEpic(card)).map((card) => entryFor(card));
  const visibleEpicIds = new Set(sorted.filter(isEpic).map((card) => card.id));
  const referencedEpicIds = new Set(
    nodes.flatMap((entry) => entry.containerId ? [entry.containerId] : []),
  );
  const containerCards = new Map<string, FactoryCard>();
  for (const card of sorted) {
    if (visibleEpicIds.has(card.id) || referencedEpicIds.has(card.id)) {
      containerCards.set(card.id, card);
    }
  }
  for (const id of referencedEpicIds) {
    const card = loadedById.get(id);
    if (card && isEpic(card)) containerCards.set(id, card);
  }
  const containers = [...containerCards.values()]
    .sort((left, right) => compareText(left.id, right.id))
    .map((card) => entryFor(card, !visibleEpicIds.has(card.id)));
  const edges = [...relationByKey.values()]
    .filter((edge) => visibleById.has(edge.sourceId) && visibleById.has(edge.targetId))
    .filter((edge) => edge.type !== "parent-child")
    .sort(
      (left, right) =>
        compareText(left.sourceId, right.sourceId) ||
        compareText(left.targetId, right.targetId) ||
        compareText(left.type, right.type),
    );

  return { nodes, containers, edges, hiddenRelationCount, hiddenParentCount };
}
