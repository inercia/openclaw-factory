import type { FactoryCard, FactoryUiState } from "./types.ts";

export const FACTORY_ALL_BOARDS_FILTER = "__all__";

export function factoryCardBoardId(card: FactoryCard): string {
  return (
    card.metadata?.tickets?.boardId?.trim() ||
    card.metadata?.automation?.boardId?.trim() ||
    "default"
  );
}

export function matchesBoardFilter(
  card: FactoryCard,
  filter: FactoryUiState["boardFilter"],
): boolean {
  return filter === FACTORY_ALL_BOARDS_FILTER || factoryCardBoardId(card) === filter;
}
