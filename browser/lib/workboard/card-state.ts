import { normalizeUniqueTrimmedStringList } from "openclaw/plugin-sdk/string-coerce-runtime";
import type {
  FactoryCard,
  FactoryDependencyState,
  FactoryMetadata,
  FactoryStatus,
  FactoryUiState,
} from "./types.ts";
import { isAllStoresWorkspace, resolveStoreId } from "../store-identity.ts";

export function isActiveFactoryCard(card: FactoryCard): boolean {
  return !card.metadata?.archivedAt;
}

export function nextFactoryCardPosition(
  cards: readonly FactoryCard[],
  card: FactoryCard,
  status: FactoryStatus,
): number {
  const boardId = card.metadata?.automation?.boardId?.trim() || "default";
  const positions = cards
    .filter(
      (candidate) =>
        candidate.id !== card.id &&
        candidate.status === status &&
        (candidate.metadata?.automation?.boardId?.trim() || "default") === boardId,
    )
    .map((candidate) => candidate.position);
  // Archived cards still own their persisted positions in the canonical store.
  return Math.max(0, ...positions) + 1000;
}

export function selectedFactoryBoardParams(
  state: Pick<FactoryUiState, "boards" | "boardFilter" | "workspaceId" | "stores">,
  workspaceId?: string,
): { boardId?: string } {
  const boardId = state.boards.find((board) => board.id === state.boardFilter)?.id;
  if (!boardId || boardId === "unfiled") return {};
  if (!workspaceId || !isAllStoresWorkspace(state.workspaceId)) {
    return { boardId };
  }
  const resolved = resolveStoreId(boardId, state.stores);
  if (resolved && resolved.workspaceId !== workspaceId) {
    throw Object.assign(
      new Error(`The selected board belongs to store ${resolved.workspaceId}, not ${workspaceId}`),
      { code: "STORE_SCOPE_MISMATCH" },
    );
  }
  return { boardId: resolved?.localId ?? boardId };
}

export function setFactoryCards(state: FactoryUiState, cards: FactoryCard[]) {
  state.cards = cards;
  // A card opened from a link becomes a snapshot card as soon as the store
  // lists it. Keeping the fallback would leave a second, older copy of the
  // ticket in the drawer's reach (ob-3i5.74).
  const fallback = state.detailFallbackCard;
  if (fallback && cards.some((card) => card.id === fallback.id)) state.detailFallbackCard = null;
  const selectableIds = new Set(cards.filter(isActiveFactoryCard).map((card) => card.id));
  for (const id of state.selectedCardIds) {
    if (!selectableIds.has(id)) {
      state.selectedCardIds.delete(id);
    }
  }
  const dialog = state.bulkDialog;
  if (dialog) {
    // A confirmed scope keeps its report after its cards leave the board; only
    // an edit or an unanswered scope still follows the live selection.
    const settledScope =
      dialog.kind !== "edit" && dialog.stage !== "reading" && dialog.stage !== "confirm";
    if (!settledScope) {
      dialog.cardIds = dialog.cardIds.filter((id) => state.selectedCardIds.has(id));
      if (!dialog.cardIds.length) {
        state.bulkDialog = null;
      }
    }
  }
}

export function replaceCard(state: FactoryUiState, card: FactoryCard) {
  const next = state.cards.filter((existing) => existing.id !== card.id);
  next.push(card);
  setFactoryCards(
    state,
    next.toSorted((left, right) => left.position - right.position),
  );
}

/** Where a card was visible when a mutation started, so a failure restores it. */
export type FactoryCardSnapshot = {
  readonly card: FactoryCard;
  readonly inCards: boolean;
};

export function captureFactoryCard(
  state: FactoryUiState,
  cardId: string,
): FactoryCardSnapshot | undefined {
  const card = state.cards.find((candidate) => candidate.id === cardId);
  if (card) return { card, inCards: true };
  if (state.detailFallbackCard?.id === cardId) {
    return { card: state.detailFallbackCard, inCards: false };
  }
  return undefined;
}

/**
 * Applies a mutation's expected result to the visible card before bd answers.
 * The optimistic value keeps the old identity and timestamps: the confirmed
 * payload replaces it, and a failure restores the captured snapshot.
 */
export function patchVisibleFactoryCard(
  state: FactoryUiState,
  cardId: string,
  patch: Partial<FactoryCard>,
): void {
  const index = state.cards.findIndex((candidate) => candidate.id === cardId);
  if (index >= 0) {
    const current = state.cards[index]!;
    replaceCard(state, { ...current, ...patch });
    return;
  }
  if (state.detailFallbackCard?.id === cardId) {
    state.detailFallbackCard = { ...state.detailFallbackCard, ...patch };
  }
}

/** Restores the exact card a failed mutation started from. */
export function restoreFactoryCard(state: FactoryUiState, snapshot: FactoryCardSnapshot): void {
  if (snapshot.inCards) {
    replaceCard(state, snapshot.card);
    return;
  }
  // A fallback was never part of the list; do not leave the optimistic copy there.
  const remaining = state.cards.filter((card) => card.id !== snapshot.card.id);
  if (remaining.length !== state.cards.length) setFactoryCards(state, remaining);
  state.detailFallbackCard = snapshot.card;
}

function parentDependencyIds(card: FactoryCard): string[] {
  return normalizeUniqueTrimmedStringList(
    card.metadata?.links?.filter((link) => link.type === "parent").map((link) => link.targetCardId),
  );
}

// Card writers replace the canonical array; retain its card references for fresh field reads.
const dependencyCardsById = new WeakMap<
  readonly FactoryCard[],
  ReadonlyMap<string, FactoryCard>
>();

export function getFactoryDependencyState(
  card: FactoryCard,
  cards: readonly FactoryCard[],
  complete = true,
): FactoryDependencyState {
  const parentIds = parentDependencyIds(card);
  if (!parentIds.length) {
    return { parents: [], blockedParents: [] };
  }
  let cardsById = dependencyCardsById.get(cards);
  if (!cardsById) {
    cardsById = new Map(cards.map((entry) => [entry.id, entry]));
    dependencyCardsById.set(cards, cardsById);
  }
  const parents = parentIds.map((id) => {
    const parent = cardsById.get(id);
    return {
      id,
      title: parent?.title ?? id,
      status: parent?.status,
      done: parent?.status === "closed",
      missing: !parent && complete,
    };
  });
  return {
    parents,
    blockedParents: parents.filter(
      (parent) => !parent.done && (parent.status !== undefined || parent.missing),
    ),
  };
}

export function removeCardAndReferences(
  cards: readonly FactoryCard[],
  cardId: string,
): FactoryCard[] {
  const nextCards: FactoryCard[] = [];
  for (const card of cards) {
    if (card.id === cardId) {
      continue;
    }
    const links = card.metadata?.links;
    if (!links?.some((link) => link.targetCardId === cardId)) {
      nextCards.push(card);
      continue;
    }
    const nextLinks = links.filter((link) => link.targetCardId !== cardId);
    const metadata: FactoryMetadata = { ...card.metadata, links: nextLinks };
    if (nextLinks.length === 0) {
      delete metadata.links;
    }
    nextCards.push(
      Object.keys(metadata).length ? { ...card, metadata } : { ...card, metadata: undefined },
    );
  }
  return nextCards;
}

export const FACTORY_DRAFT_DEFAULTS = {
  draftOpen: false,
  draftDiscardOpen: false,
  draftWorkspaceId: "",
  editingCardId: null,
  editingCardBase: null,
  draftTitle: "",
  draftDescriptionBase: "",
  draftDescription: "",
  draftNotes: "",
  draftStatus: "open",
  draftPriority: "normal",
  draftLabels: "",
  draftAgentId: "",
  draftSessionKey: "",
  draftRepository: "",
  draftWorktreeMode: "managed",
  draftIntegrationChoice: "",
  draftRequireVerification: null,
  draftRequireIntegration: null,
  draftWorktree: "",
  draftWorktreeBranch: "",
  draftTemplateId: "",
  draftCommentBody: "",
} satisfies Partial<FactoryUiState>;

export function resetDraftState(state: FactoryUiState) {
  const resolveStaleEdit = state.loaded && state.mutationReadiness === "stale_edit_draft";
  Object.assign(state, FACTORY_DRAFT_DEFAULTS);
  if (resolveStaleEdit) {
    state.mutationReadiness = "ready";
  }
}

export function normalizeDraftLabels(value: string): string[] {
  return normalizeUniqueTrimmedStringList(value.split(",")).slice(0, 12);
}

export function draftPayload(state: FactoryUiState) {
  return {
    title: state.draftTitle,
    notes: state.draftNotes,
    status: state.draftStatus,
    priority: state.draftPriority,
    labels: normalizeDraftLabels(state.draftLabels),
    agentId: state.draftAgentId,
    sessionKey: state.draftSessionKey,
    repository: state.draftRepository.trim(),
    worktreeMode: state.draftWorktreeMode,
    integrationChoice: state.draftIntegrationChoice,
    // null clears the override: the ticket inherits its board and store defaults.
    requireVerification: state.draftRequireVerification,
    requireIntegration: state.draftRequireIntegration,
    ...(state.draftTemplateId ? { templateId: state.draftTemplateId } : {}),
  };
}

function cardDraftPayload(card: FactoryCard) {
  return {
    title: card.title,
    notes: card.notes ?? "",
    status: card.status,
    priority: card.priority,
    labels: card.labels,
    agentId: card.agentId ?? "",
    sessionKey: factoryCardSessionKey(card) ?? "",
    repository: card.metadata?.tickets?.repository ?? "",
    worktreeMode: card.metadata?.tickets?.worktreeMode ?? "managed",
    integrationChoice: card.metadata?.tickets?.integrationChoice ?? "",
    requireVerification: card.metadata?.tickets?.requireVerification ?? null,
    requireIntegration: card.metadata?.tickets?.requireIntegration ?? null,
    worktree: card.metadata?.tickets?.worktree ?? "",
    worktreeBranch: card.metadata?.tickets?.worktreeBranch ?? "",
    templateId: card.metadata?.templateId ?? ("" as const),
  };
}

export function changedDraftPayload(state: FactoryUiState): Record<string, unknown> {
  const base = state.editingCardBase;
  if (!base) {
    return {};
  }
  const draft: Record<string, unknown> = {
    ...draftPayload(state),
    // Worktree metadata exists only on an existing ticket; creation never sends it.
    // Clearing the path clears the branch too, as the write path documents.
    ...(() => {
      const worktree = state.draftWorktree.trim();
      return { worktree, worktreeBranch: worktree ? state.draftWorktreeBranch.trim() : "" };
    })(),
    templateId: state.draftTemplateId,
  };
  const previous: Record<string, unknown> = cardDraftPayload(base);
  const patch: Record<string, unknown> = {};
  for (const key of Object.keys(draft)) {
    if (JSON.stringify(draft[key]) !== JSON.stringify(previous[key])) {
      patch[key] = key === "templateId" && draft[key] === "" ? null : draft[key];
    }
  }
  // List rows deliberately omit the potentially large body. Do not send a
  // description until the editor has read its authoritative value: otherwise a
  // title-only edit could erase content that was never loaded into the form.
  if (
    state.draftDescriptionBase !== null &&
    state.draftDescription !== state.draftDescriptionBase
  ) {
    patch.description = state.draftDescription;
  }
  return patch;
}

export function rebaseFactoryDraft(state: FactoryUiState, current: FactoryCard): void {
  const changed = new Set(Object.keys(changedDraftPayload(state)));
  const next = cardDraftPayload(current);
  if (!changed.has("title")) {
    state.draftTitle = next.title;
  }
  if (!changed.has("notes")) {
    state.draftNotes = next.notes;
  }
  if (!changed.has("status")) {
    state.draftStatus = next.status;
  }
  if (!changed.has("priority")) {
    state.draftPriority = next.priority;
  }
  if (!changed.has("labels")) {
    state.draftLabels = next.labels.join(", ");
  }
  if (!changed.has("agentId")) {
    state.draftAgentId = next.agentId;
  }
  if (!changed.has("sessionKey")) {
    state.draftSessionKey = next.sessionKey;
  }
  if (!changed.has("repository")) {
    state.draftRepository = next.repository;
  }
  if (!changed.has("worktreeMode")) {
    state.draftWorktreeMode = next.worktreeMode;
  }
  if (!changed.has("integrationChoice")) {
    state.draftIntegrationChoice = next.integrationChoice as
      "merge" | "pull_request" | "none" | "";
  }
  if (!changed.has("requireVerification")) {
    state.draftRequireVerification = next.requireVerification;
  }
  if (!changed.has("requireIntegration")) {
    state.draftRequireIntegration = next.requireIntegration;
  }
  if (!changed.has("worktree")) {
    state.draftWorktree = next.worktree;
  }
  if (!changed.has("worktreeBranch")) {
    state.draftWorktreeBranch = next.worktreeBranch;
  }
  if (!changed.has("templateId")) {
    state.draftTemplateId = next.templateId;
  }
  state.editingCardBase = current;
}

export function factoryCardSessionKey(card: FactoryCard): string | undefined {
  return card.sessionKey ?? card.execution?.sessionKey;
}

export function factoryCardRunId(card: FactoryCard): string | undefined {
  return card.runId ?? card.execution?.runId;
}
