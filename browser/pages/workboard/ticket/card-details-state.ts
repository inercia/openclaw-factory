import { t } from "../../../i18n/index.ts";
import { detachedCard, toCard } from "../../../lib/factory/adapter.ts";
import { fetchTicketRow } from "../../../lib/factory/body.ts";
import { formatUiError } from "../../../lib/format-error.ts";
import type { FactoryCard, FactoryUiState } from "../../../lib/workboard/types.ts";
import type { FactoryInlineText } from "../view-inline-properties.tsx";
import type { FactoryProps } from "../view-helpers.tsx";

export const detailEditors = new WeakMap<FactoryUiState, Set<FactoryInlineText>>();
export const inlineDiscardOpen = new WeakMap<FactoryUiState, () => void>();
export const inlineDiscardCancel = new WeakMap<FactoryUiState, () => void>();

/** Applies a detail navigation through the same pending-save/draft guard as in-drawer links. */
export function requestFactoryDetailTransition(
  state: FactoryUiState,
  transition: () => void,
  onRequestUpdate?: () => void,
  onCancel?: () => void,
): boolean {
  const editors = detailEditors.get(state) ?? new Set<FactoryInlineText>();
  if ([...editors].some((editor) => editor.pendingSave)) return false;
  if ([...editors].some((editor) => editor.hasUnsavedChanges)) {
    inlineDiscardOpen.set(state, transition);
    if (onCancel) inlineDiscardCancel.set(state, onCancel);
    else inlineDiscardCancel.delete(state);
    onRequestUpdate?.();
    return false;
  }
  transition();
  return true;
}


export function openCardDetails(state: FactoryUiState, card: FactoryCard) {
  inlineDiscardOpen.delete(state);
  state.detailCardId = card.id;
  state.detailFallbackCard = null;
  state.detailTab = "overview";
  state.detailCommentBody = state.detailCommentDrafts.get(card.id) ?? "";
}

/**
 * factory: opening a ticket from a link. A child of the open epic may sit outside the
 * current board (another board, or filtered out), and the drawer reads from the
 * snapshot, so the link would dead-end. The child row already carries identity,
 * state and priority, so it becomes a standalone card instead of a second read.
 */
export function openLinkedTicketDetails(
  state: FactoryUiState,
  child: { id: string; title: string; status: string; issueType: string; priority: number },
) {
  const known = state.cards.find((entry) => entry.id === child.id);
  if (known) {
    openCardDetails(state, known);
    return;
  }
  const card = toCard(
    {
      id: child.id,
      title: child.title,
      issueType: child.issueType,
      status: child.status,
      priority: child.priority,
      labels: [],
      dependencyCount: 0,
      dependentCount: 0,
      commentCount: 0,
      createdAt: "",
      updatedAt: "",
    },
    0,
  );
  openLinkedCard(state, card);
}

/**
 * factory: opening a ticket by id (ob-3i5.40).
 *
 * Relations and the parent reference name factory the snapshot may not carry: a
 * relation can live on another board, and a parent usually sits above the current
 * one. A card built from the link itself would have to invent its status and
 * priority, so the store is asked once and the answer becomes the card. A read
 * that fails leaves the open ticket untouched and reports why.
 *
 * Late answers are dropped: two links clicked in a row must land on the second,
 * whatever order the reads come back in.
 */
const navigationTokens = new WeakMap<FactoryUiState, number>();

/** Invalidates a pending ticket read when the route becomes unsafe to display. */
export function cancelTicketReference(state: FactoryUiState): void {
  navigationTokens.set(state, (navigationTokens.get(state) ?? 0) + 1);
}

export async function openTicketReference(
  state: FactoryUiState,
  client: FactoryProps["client"],
  issueId: string,
): Promise<boolean> {
  const token = (navigationTokens.get(state) ?? 0) + 1;
  navigationTokens.set(state, token);
  const stale = () => navigationTokens.get(state) !== token;

  const known = state.cards.find((entry) => entry.id === issueId);
  if (known) {
    openCardDetails(state, known);
    return true;
  }
  if (!client) {
    state.error = t("factory.openTicketFailed");
    return false;
  }
  try {
    const row = await fetchTicketRow(client, issueId);
    if (stale()) return false;
    openLinkedCard(state, detachedCard(row));
    return true;
  } catch (error) {
    if (stale()) return false;
    state.error = formatUiError(error, t("factory.openTicketFailed"));
    return false;
  }
}

/** Opens a card the snapshot does not own; the drawer reads its body by id. */
function openLinkedCard(state: FactoryUiState, card: FactoryCard) {
  inlineDiscardOpen.delete(state);
  state.detailCardId = card.id;
  state.detailFallbackCard = card;
  state.detailTab = "overview";
  state.detailCommentBody = state.detailCommentDrafts.get(card.id) ?? "";
}

export function closeFactoryCardDetails(state: FactoryUiState) {
  inlineDiscardOpen.delete(state);
  state.detailCardId = null;
  state.detailFallbackCard = null;
  state.detailTab = "overview";
  state.detailCommentBody = "";
}

export function getVisibleDetailCard(state: FactoryUiState): FactoryCard | null {
  if (!state.detailCardId || state.draftOpen) {
    return null;
  }
  const card =
    state.cards.find((entry) => entry.id === state.detailCardId) ??
    (state.detailFallbackCard?.id === state.detailCardId ? state.detailFallbackCard : null);
  if (card?.metadata?.archivedAt && !state.showArchived) {
    const editors = detailEditors.get(state);
    const hasDraft = [...(editors ?? [])].some(
      (editor) =>
        editor.draftCardId === card.id && (editor.hasUnsavedChanges || editor.pendingSave),
    );
    if (!hasDraft) {
      return null;
    }
  }
  return card;
}


export const factoryCardDetailDrawerId = "factory-card-detail-drawer";
