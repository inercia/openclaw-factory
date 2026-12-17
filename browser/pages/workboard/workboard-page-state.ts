import type { DashboardPromptAction } from "../../lib/factory/dashboard-settings.ts";
import { effectiveActions } from "../../lib/factory/prompt-settings.ts";
import { resetDraftState } from "../../lib/workboard/card-state.ts";
import type {
  FactoryCard,
  FactoryStoreSummary,
  FactoryUiState,
} from "../../lib/workboard/types.ts";
import {
  MAX_COLLAPSED_EPIC_BOARDS,
  type PersistedEpicChoices,
} from "../../lib/workboard/view-persistence.ts";

/** Effective card actions: a dashboard override replaces the plugin defaults. */
export function promptActionsFor(
  stores: readonly FactoryStoreSummary[] | undefined,
  workspaceId: string | null | undefined,
  fallback: readonly DashboardPromptAction[] | undefined,
) {
  return effectiveActions(
    stores?.find((entry) => entry.id === workspaceId)?.dashboard,
    fallback ? { actions: fallback } : undefined,
  );
}

/** Closes transient card UI that no longer belongs to the visible scope. */
export function reconcileCardOverlays(
  state: FactoryUiState,
  visible: (card: FactoryCard) => boolean,
): void {
  const remainsVisible = (id: string) =>
    state.cards.some((card) => card.id === id && visible(card));
  if (state.detailCardId && !remainsVisible(state.detailCardId)) {
    state.detailCardId = null;
    state.detailCommentBody = "";
  }
  if (!state.draftSaving && state.editingCardId && !remainsVisible(state.editingCardId)) {
    resetDraftState(state);
  }
}

/** Updates one board's bounded collapsed/expanded epic preference. */
export function withEpicChoice(
  choices: PersistedEpicChoices,
  board: string,
  ids: readonly string[],
): PersistedEpicChoices {
  const current = choices[board] ?? [];
  if (current.length === ids.length && ids.every((id) => current.includes(id))) {
    return choices;
  }
  const next = Object.fromEntries(
    Object.entries(choices).filter(([key]) => key !== board),
  );
  if (ids.length) next[board] = [...ids];
  const boards = Object.keys(next);
  while (boards.length > MAX_COLLAPSED_EPIC_BOARDS) {
    const oldest = boards.shift();
    if (oldest !== undefined) delete next[oldest];
  }
  return next;
}
