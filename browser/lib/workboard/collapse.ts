import { reduceFactoryClosedCards } from "./derived.ts";
import type { FactoryCard, FactoryUiState } from "./types.ts";

/** The native parent of a card, ignoring missing and self-referencing values. */
export function factoryParentId(card: FactoryCard): string | undefined {
  const parentId = card.metadata?.tickets?.parentId;
  return typeof parentId === "string" && parentId.length > 0 && parentId !== card.id
    ? parentId
    : undefined;
}

/** The native issue type, not a title, an ID or a card that happens to be a parent. */
export function isFactoryEpicCard(card: FactoryCard): boolean {
  return card.metadata?.tickets?.type === "epic";
}

/** Collapse state belongs to the store and board the reader toggled it on. */
export function factoryCollapseScope(
  state: Pick<FactoryUiState, "workspaceId" | "boardFilter">,
): string {
  return `${state.workspaceId ?? ""}\u0000${state.boardFilter}`;
}

const NO_EPIC_IDS: ReadonlySet<string> = new Set<string>();

/** The ids that apply to the current store/board; another scope starts expanded. */
export function collapsedEpicIdsFor(
  state: Pick<
    FactoryUiState,
    "workspaceId" | "boardFilter" | "collapsedEpicIds" | "collapsedEpicScope"
  >,
): ReadonlySet<string> {
  return state.collapsedEpicScope === factoryCollapseScope(state)
    ? state.collapsedEpicIds
    : NO_EPIC_IDS;
}

/**
 * Explicit expansions share the collapse scope. A reader who expands an epic
 * the reduced closed column starts collapsed keeps it open until they collapse
 * it again, so the board default cannot win back on the next render.
 */
export function expandedEpicIdsFor(
  state: Pick<
    FactoryUiState,
    "workspaceId" | "boardFilter" | "expandedEpicIds" | "collapsedEpicScope"
  >,
): ReadonlySet<string> {
  return state.collapsedEpicScope === factoryCollapseScope(state)
    ? state.expandedEpicIds
    : NO_EPIC_IDS;
}

/** Restore both explicit sides of the collapse state for the current scope. */
export function applyFactoryEpicCollapse(
  state: FactoryUiState,
  collapse: {
    readonly collapsed?: readonly string[];
    readonly expanded?: readonly string[];
  },
): void {
  state.collapsedEpicIds = new Set(collapse.collapsed ?? []);
  state.expandedEpicIds = new Set(collapse.expanded ?? []);
  state.collapsedEpicScope = factoryCollapseScope(state);
}

export function setFactoryEpicCollapsed(
  state: FactoryUiState,
  epicId: string,
  collapsed: boolean,
  options: { defaultCollapsed?: boolean } = {},
): void {
  const scope = factoryCollapseScope(state);
  if (state.collapsedEpicScope !== scope) {
    // A set from another store or board must not leak into this one.
    state.collapsedEpicIds.clear();
    state.expandedEpicIds.clear();
    state.collapsedEpicScope = scope;
  }
  if (collapsed) {
    state.collapsedEpicIds.add(epicId);
    state.expandedEpicIds.delete(epicId);
  } else {
    state.collapsedEpicIds.delete(epicId);
    // Only a default the reader overrode needs remembering; every other epic
    // simply stops being in the collapsed set.
    if (options.defaultCollapsed) {
      state.expandedEpicIds.add(epicId);
    } else {
      state.expandedEpicIds.delete(epicId);
    }
  }
}

/** Whether the reader sees the epic collapsed, its board default included. */
export function factoryEpicCollapsed(
  state: FactoryUiState,
  epicId: string,
  defaultCollapsed = false,
): boolean {
  if (collapsedEpicIdsFor(state).has(epicId)) {
    return true;
  }
  return defaultCollapsed && !expandedEpicIdsFor(state).has(epicId);
}

/** Toggles one epic and returns the state it now has. */
export function toggleFactoryEpicCollapsed(
  state: FactoryUiState,
  epicId: string,
  options: { defaultCollapsed?: boolean } = {},
): boolean {
  const collapsed = !factoryEpicCollapsed(state, epicId, options.defaultCollapsed === true);
  setFactoryEpicCollapsed(state, epicId, collapsed, options);
  return collapsed;
}

export type FactoryCollapseIndex = {
  /** Presented descendants each card still shows on this board view. */
  readonly descendantCounts: ReadonlyMap<string, number>;
  /** Presented cards hidden because a shown epic ancestor is collapsed. */
  readonly hiddenIds: ReadonlySet<string>;
  /** Presented epics this view shows collapsed, whether chosen or defaulted. */
  readonly collapsedIds: ReadonlySet<string>;
  /** Those collapsed only because the reduced closed column defaults to it. */
  readonly defaultCollapsedIds: ReadonlySet<string>;
};

/**
 * Resolves the collapse tree from the loaded snapshot before presentation
 * filters, so a hidden intermediate node cannot detach its descendants from a
 * shown epic. Only epics the reader can still see may hide anything, which keeps
 * a filtered-out epic from stranding its children with no control to restore
 * them. Cycles, self-parenting and missing parents terminate safely.
 */
export function indexFactoryCollapse(input: {
  loaded: readonly FactoryCard[];
  presented: readonly FactoryCard[];
  collapsed: ReadonlySet<string>;
  /** Epics a reduced closed column starts collapsed; an explicit toggle wins. */
  defaultCollapsed?: ReadonlySet<string>;
}): FactoryCollapseIndex {
  const loadedById = new Map(input.loaded.map((card) => [card.id, card]));
  const presentedIds = new Set(input.presented.map((card) => card.id));
  const defaultCollapsedIds = new Set<string>();
  for (const id of input.defaultCollapsed ?? []) {
    const card = loadedById.get(id);
    if (card && presentedIds.has(id) && isFactoryEpicCard(card)) {
      defaultCollapsedIds.add(id);
    }
  }
  const collapsedRoots = new Set<string>(defaultCollapsedIds);
  for (const id of input.collapsed) {
    const card = loadedById.get(id);
    if (card && presentedIds.has(id) && isFactoryEpicCard(card)) {
      collapsedRoots.add(id);
    }
  }
  const descendantCounts = new Map<string, number>();
  const hiddenIds = new Set<string>();
  for (const card of input.presented) {
    const visited = new Set<string>([card.id]);
    let hidden = false;
    let parentId = factoryParentId(card);
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = loadedById.get(parentId);
      const sameColumn = parent?.status === card.status;
      if (sameColumn && collapsedRoots.has(parentId)) {
        hidden = true;
      }
      // Collapse is local to one rendered status column. A child on another
      // board, behind a filter, or in another column never offers a toggle
      // that would have no local effect.
      if (sameColumn) {
        descendantCounts.set(parentId, (descendantCounts.get(parentId) ?? 0) + 1);
      }
      parentId = parent ? factoryParentId(parent) : undefined;
    }
    if (hidden) {
      hiddenIds.add(card.id);
    }
  }
  return { descendantCounts, hiddenIds, collapsedIds: collapsedRoots, defaultCollapsedIds };
}

/**
 * Closed epics whose presented descendants are all closed, which is what a
 * completed column holds. A closed epic with any live descendant stays open so
 * the default can never hide unfinished work in another column. Only shown
 * descendants count, exactly like the toggle count.
 */
export function defaultCollapsedClosedEpicIds(input: {
  loaded: readonly FactoryCard[];
  presented: readonly FactoryCard[];
  /** Epics the reader already expanded; their choice beats the default. */
  expanded?: ReadonlySet<string>;
}): ReadonlySet<string> {
  const loadedById = new Map(input.loaded.map((card) => [card.id, card]));
  const presentedIds = new Set(input.presented.map((card) => card.id));
  const descendantCounts = new Map<string, number>();
  const withLiveDescendant = new Set<string>();
  for (const card of input.presented) {
    const visited = new Set<string>([card.id]);
    let parentId = factoryParentId(card);
    while (parentId && !visited.has(parentId)) {
      visited.add(parentId);
      const parent = loadedById.get(parentId);
      if (parent?.status === card.status) {
        descendantCounts.set(parentId, (descendantCounts.get(parentId) ?? 0) + 1);
        if (card.status !== "closed") {
          withLiveDescendant.add(parentId);
        }
      }
      parentId = parent ? factoryParentId(parent) : undefined;
    }
  }
  const ids = new Set<string>();
  for (const [id, count] of descendantCounts) {
    const card = loadedById.get(id);
    if (
      count > 0 &&
      card &&
      presentedIds.has(id) &&
      isFactoryEpicCard(card) &&
      card.status === "closed" &&
      !withLiveDescendant.has(id) &&
      !input.expanded?.has(id)
    ) {
      ids.add(id);
    }
  }
  return ids;
}

/** Hidden rows leave selection actions until their epic is expanded again. */
export function pruneFactorySelectionForCollapse(state: FactoryUiState): void {
  const collapsed = collapsedEpicIdsFor(state);
  // A reduced closed column hides epics without a click, so the selection has
  // to follow the same default. The list surface never reduces.
  const defaultCollapsed =
    state.viewMode !== "list" &&
    reduceFactoryClosedCards({
      boards: state.boards,
      cards: state.cards,
      boardFilter: state.boardFilter,
    })
      ? defaultCollapsedClosedEpicIds({
          loaded: state.cards,
          presented: state.cards,
          expanded: expandedEpicIdsFor(state),
        })
      : undefined;
  if ((!collapsed.size && !defaultCollapsed?.size) || !state.selectedCardIds.size) {
    return;
  }
  const { hiddenIds } = indexFactoryCollapse({
    loaded: state.cards,
    presented: state.cards,
    collapsed,
    ...(defaultCollapsed?.size ? { defaultCollapsed } : {}),
  });
  for (const id of state.selectedCardIds) {
    if (hiddenIds.has(id)) {
      state.selectedCardIds.delete(id);
    }
  }
  if (state.bulkDialog) {
    state.bulkDialog.cardIds = state.bulkDialog.cardIds.filter((id) =>
      state.selectedCardIds.has(id),
    );
    if (!state.bulkDialog.cardIds.length) {
      state.bulkDialog = null;
    }
  }
}
