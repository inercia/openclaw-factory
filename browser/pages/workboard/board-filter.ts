import { t } from "../../i18n/index.ts";
import {
  matchesBoardFilter,
  factoryCardBoardId,
  FACTORY_ALL_BOARDS_FILTER,
} from "../../lib/workboard/board-filter.ts";
import { factoryBoardLabel } from "../../lib/workboard/board-presentation.ts";
import type { FactoryBoardSummary, FactoryCard } from "../../lib/workboard/types.ts";
import type { FactorySelectOption } from "./workboard-select.ts";

export { matchesBoardFilter, FACTORY_ALL_BOARDS_FILTER };

function boardDescription(board: FactoryBoardSummary): string {
  if (board.kind === "sessions") {
    return t("factory.sessionsBoard.kind");
  }
  const params = { active: String(board.active), total: String(board.total) };
  return board.archivedAt
    ? t("factory.boardFilterArchivedSummary", params)
    : t("factory.boardFilterSummary", params);
}

export function buildBoardFilterOptions(
  boards: readonly FactoryBoardSummary[],
  cards: readonly FactoryCard[],
  cardsComplete = true,
): FactorySelectOption[] {
  const uniqueBoards = new Map<string, FactoryBoardSummary>();
  for (const board of boards) {
    const id = board.id.trim();
    if (id && !uniqueBoards.has(id)) {
      uniqueBoards.set(id, {
        ...board,
        id,
        total: cardsComplete ? 0 : board.total,
        active: cardsComplete ? 0 : board.active,
        archived: cardsComplete ? 0 : board.archived,
        byStatus: cardsComplete ? {} : board.byStatus,
      });
    }
  }
  const summarizedBoardIds = new Set(uniqueBoards.keys());
  for (const card of cards) {
    const id = factoryCardBoardId(card);
    // A page cannot replace or be added to the full-store summary.
    if (!cardsComplete && summarizedBoardIds.has(id)) {
      continue;
    }
    const board: FactoryBoardSummary = uniqueBoards.get(id) ?? {
      id,
      total: 0,
      active: 0,
      archived: 0,
      byStatus: {},
    };
    board.total += 1;
    if (card.metadata?.archivedAt) {
      board.archived += 1;
    } else {
      board.active += 1;
    }
    board.byStatus[card.status] = (board.byStatus[card.status] ?? 0) + 1;
    uniqueBoards.set(id, board);
  }
  const sortedBoards = [...uniqueBoards.values()].toSorted((left, right) => {
    if (left.id === "default") {
      return -1;
    }
    if (right.id === "default") {
      return 1;
    }
    return factoryBoardLabel(left).localeCompare(factoryBoardLabel(right));
  });
  return [
    { value: FACTORY_ALL_BOARDS_FILTER, label: t("factory.allBoards") },
    ...sortedBoards.map((board) => ({
      value: board.id,
      label: factoryBoardLabel(board),
      description: boardDescription(board),
      boardId: board.id,
      icon: board.icon,
      color: board.color,
    })),
  ];
}
