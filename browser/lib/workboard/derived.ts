import { classifyAssignee } from "../../../src/shared/assignees.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import { FACTORY_ALL_BOARDS_FILTER, factoryCardBoardId } from "./board-filter.ts";
import { getFactoryLifecycle } from "./lifecycle.ts";
import type {
  FactoryBoardSummary,
  FactoryCard,
  FactoryHealthKey,
  FactoryStatus,
} from "./types.ts";

export function groupFactoryCardsByStatus(
  cards: readonly FactoryCard[],
  statuses: readonly FactoryStatus[],
) {
  const groups = new Map<FactoryStatus, FactoryCard[]>(statuses.map((status) => [status, []]));
  for (const card of cards) {
    groups.get(card.status)?.push(card);
  }
  for (const [status, group] of groups) {
    groups.set(status, orderFactoryCardsByHierarchy(group));
  }
  return groups;
}

/** Maximum nesting depth rendered as an indent; deeper descendants keep the cap. */
export const MAX_FACTORY_NESTING_DEPTH = 4;

export type FactoryCardNesting = {
  /** Depth among ancestors present in the same column, capped for presentation. */
  readonly depth: number;
  /** Parent present in the same column, when this card is indented under it. */
  readonly parentId: string | null;
  /** Parent visible in another column, kept only as a discoverability marker. */
  readonly crossColumnParentId: string | null;
};

/**
 * Native parent id carried by the card, if any. Factory stores the hierarchy in
 * the issue's parent field; the adapter preserves it under metadata.tickets.
 */
export function factoryCardParentId(card: FactoryCard): string | null {
  const parentId = card.metadata?.tickets?.parentId;
  return typeof parentId === "string" && parentId ? parentId : null;
}

type OrderedFactoryCard = { card: FactoryCard; depth: number };

/**
 * Stable pre-order traversal of one column: roots keep their snapshot order, a
 * card whose parent is in the column follows it immediately, and siblings keep
 * their relative order. Cards in a parent cycle are emitted once, in snapshot
 * order, so ordering never loops or loses a card. The returned depth is the
 * rendered nesting level of the traversal itself, so a cycle broken into roots
 * does not indent its remaining edges.
 */
function orderFactoryCardsWithDepth(cards: readonly FactoryCard[]): OrderedFactoryCard[] {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const children = new Map<string, FactoryCard[]>();
  const roots: FactoryCard[] = [];
  for (const card of cards) {
    const parentId = factoryCardParentId(card);
    if (parentId && parentId !== card.id && byId.has(parentId)) {
      const siblings = children.get(parentId);
      if (siblings) {
        siblings.push(card);
      } else {
        children.set(parentId, [card]);
      }
    } else {
      roots.push(card);
    }
  }
  const ordered: OrderedFactoryCard[] = [];
  const visited = new Set<string>();
  const visit = (start: FactoryCard) => {
    const stack = [{ card: start, depth: 0 }];
    while (stack.length) {
      const { card, depth } = stack.pop()!;
      if (visited.has(card.id)) {
        continue;
      }
      visited.add(card.id);
      ordered.push({ card, depth });
      const nested = children.get(card.id);
      if (nested) {
        for (let index = nested.length - 1; index >= 0; index -= 1) {
          const child = nested[index]!;
          if (!visited.has(child.id)) {
            stack.push({ card: child, depth: depth + 1 });
          }
        }
      }
    }
  };
  for (const root of roots) {
    visit(root);
  }
  // A parent cycle has no root; break it at the earliest card in snapshot order.
  for (const card of cards) {
    if (!visited.has(card.id)) {
      visit(card);
    }
  }
  return ordered;
}

export function orderFactoryCardsByHierarchy(cards: readonly FactoryCard[]): FactoryCard[] {
  return orderFactoryCardsWithDepth(cards).map((entry) => entry.card);
}

/**
 * Presentation metadata for a column. Depth comes from the same traversal that
 * orders it, capped for the rendered indent, so a cycle stays flat and
 * self-parenting never indents a card under itself.
 */
export function readFactoryCardNesting(
  cards: readonly FactoryCard[],
  boardCards: readonly FactoryCard[] = cards,
): Map<string, FactoryCardNesting> {
  const columnIds = new Map(cards.map((card) => [card.id, card]));
  const boardIds = new Set(boardCards.map((card) => card.id));
  const depths = new Map(
    orderFactoryCardsWithDepth(cards).map((entry) => [entry.card.id, entry.depth]),
  );
  const nesting = new Map<string, FactoryCardNesting>();
  for (const card of cards) {
    const directParentId = factoryCardParentId(card);
    const depth = Math.min(depths.get(card.id) ?? 0, MAX_FACTORY_NESTING_DEPTH);
    const crossColumnParentId =
      directParentId &&
      directParentId !== card.id &&
      !columnIds.has(directParentId) &&
      boardIds.has(directParentId)
        ? directParentId
        : null;
    nesting.set(card.id, {
      depth,
      parentId: depth > 0 ? directParentId : null,
      crossColumnParentId,
    });
  }
  return nesting;
}

function hasFactoryProofEvidence(card: FactoryCard): boolean {
  return Boolean(
    card.metadata?.proof?.length ||
    card.metadata?.artifacts?.length ||
    card.metadata?.attachments?.length,
  );
}

/** Closed tickets at or below which the board keeps the full closed card. */
export const FACTORY_REDUCED_CLOSED_CARDS_THRESHOLD = 10;

/**
 * Closed tickets in the active board scope, independent of the search and of
 * the status, priority, attention and done-period filters, so the closed
 * column cannot change shape while the operator filters.
 *
 * Board summaries are authoritative for a store that outgrows the loaded page;
 * a board without a summary falls back to the closed cards in the snapshot.
 */
export function countFactoryClosedCards(input: {
  boards: readonly FactoryBoardSummary[];
  cards: readonly FactoryCard[];
  boardFilter: string;
}): number {
  const snapshotClosed = new Map<string, number>();
  for (const card of input.cards) {
    if (card.status !== "closed") {
      continue;
    }
    const boardId = factoryCardBoardId(card);
    snapshotClosed.set(boardId, (snapshotClosed.get(boardId) ?? 0) + 1);
  }
  if (input.boardFilter === FACTORY_ALL_BOARDS_FILTER) {
    let total = 0;
    const summarized = new Set<string>();
    for (const board of input.boards) {
      summarized.add(board.id);
      total += board.byStatus.closed ?? snapshotClosed.get(board.id) ?? 0;
    }
    // A board the summaries do not name still counts from the loaded snapshot.
    for (const [boardId, count] of snapshotClosed) {
      if (!summarized.has(boardId)) {
        total += count;
      }
    }
    return total;
  }
  const summary = input.boards.find((board) => board.id === input.boardFilter);
  return summary?.byStatus.closed ?? snapshotClosed.get(input.boardFilter) ?? 0;
}

/** More than ten closed tickets reduce every closed card on the board surface. */
export function reduceFactoryClosedCards(input: {
  boards: readonly FactoryBoardSummary[];
  cards: readonly FactoryCard[];
  boardFilter: string;
}): boolean {
  return countFactoryClosedCards(input) > FACTORY_REDUCED_CLOSED_CARDS_THRESHOLD;
}

export function factoryCardMatchesHealthKey(
  card: FactoryCard,
  key: FactoryHealthKey,
  sessions: readonly GatewaySessionRow[],
  knownAgentIds: readonly string[] | null = null,
): boolean {
  switch (key) {
    case "nonAgentAssignee":
      return classifyAssignee(card.agentId, knownAgentIds).kind === "run-actor";
    case "stale":
      return Boolean(card.metadata?.stale || getFactoryLifecycle(card, sessions).state === key);
    case "missingProof":
      return card.status === "closed" && !hasFactoryProofEvidence(card);
  }
  return false;
}
