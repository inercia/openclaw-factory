import { t } from "../../i18n/index.ts";
import type { FactoryBoardSummary } from "./types.ts";

export function factoryBoardName(board: Pick<FactoryBoardSummary, "id" | "name">): string {
  const name = board.name?.trim();
  return name || (board.id === "default" ? t("factory.defaultBoard") : board.id);
}

export function factoryBoardLabel(board: Pick<FactoryBoardSummary, "id" | "name">): string {
  const explicitName = board.name?.trim();
  return explicitName && explicitName !== board.id
    ? `${explicitName} (${board.id})`
    : factoryBoardName(board);
}
