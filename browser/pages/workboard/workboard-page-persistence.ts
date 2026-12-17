import {
  applyFactoryEpicCollapse,
  factoryCollapseScope,
} from "../../lib/workboard/collapse.ts";
import type { FactoryUiState } from "../../lib/workboard/types.ts";
import {
  loadPersistedView,
  resolvableView,
  savePersistedView,
  type PersistedEpicChoices,
  viewFromState,
  viewStorageKey,
  type ViewStorage,
} from "../../lib/workboard/view-persistence.ts";
import { FACTORY_ALL_BOARDS_FILTER } from "./board-filter.ts";
import { withEpicChoice } from "./workboard-page-state.ts";

interface FactoryViewPersistenceOptions {
  readonly state: FactoryUiState;
  readonly storage: ViewStorage | undefined;
  readonly pluginId: string;
  readonly profile: string | null;
  readonly surface: string;
  readonly agentIds: () => readonly string[];
}

export interface FactoryViewPersistence {
  reset(): void;
  restore(): void;
  synchronizeEpicCollapse(): void;
  scheduleSave(): void;
  dispose(): void;
}

/** Owns the browser-only personal view transaction and its debounced write. */
export function createFactoryViewPersistence(
  options: FactoryViewPersistenceOptions,
): FactoryViewPersistence {
  const key = () => viewStorageKey({
    pluginId: options.pluginId,
    profile: options.profile,
    workspace: options.state.workspaceId ?? null,
    surface: options.surface,
  });
  let restoredKey: string | undefined;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  let savedCollapsedEpics: PersistedEpicChoices = {};
  let savedExpandedEpics: PersistedEpicChoices = {};

  const rememberEpicCollapse = (): boolean => {
    if (options.state.collapsedEpicScope !== factoryCollapseScope(options.state)) return false;
    const collapsed = [...options.state.collapsedEpicIds].sort();
    const expanded = [...options.state.expandedEpicIds].sort();
    const nextCollapsed = withEpicChoice(savedCollapsedEpics, options.state.boardFilter, collapsed);
    const nextExpanded = withEpicChoice(savedExpandedEpics, options.state.boardFilter, expanded);
    const changed = nextCollapsed !== savedCollapsedEpics || nextExpanded !== savedExpandedEpics;
    savedCollapsedEpics = nextCollapsed;
    savedExpandedEpics = nextExpanded;
    return changed;
  };
  const save = () => {
    saveTimer = undefined;
    if (restoredKey === undefined || restoredKey !== key()) return;
    savePersistedView(options.storage, key(), viewFromState(options.state, {
      collapsedEpics: savedCollapsedEpics,
      expandedEpics: savedExpandedEpics,
    }));
  };
  const restore = () => {
    if (!options.state.loaded) return;
    const nextKey = key();
    if (restoredKey === nextKey) return;
    restoredKey = nextKey;
    const applied = resolvableView(loadPersistedView(options.storage, nextKey), {
      boards: options.state.boards.map((board) => board.id).concat(FACTORY_ALL_BOARDS_FILTER),
      agents: [...new Set([
        ...options.agentIds(),
        ...options.state.cards.map((card) => card.agentId ?? "").filter(Boolean),
      ])],
      statuses: [...options.state.statuses],
      priorities: ["urgent", "high", "normal", "low"],
      attention: ["stale", "missingProof", "nonAgentAssignee"],
    });
    savedCollapsedEpics = applied?.collapsedEpics ?? {};
    savedExpandedEpics = applied?.expandedEpics ?? {};
    if (!applied) return;
    if (applied.boardFilter) options.state.boardFilter = applied.boardFilter;
    if (applied.agentFilter) options.state.agentFilter = applied.agentFilter;
    if (applied.query !== undefined) options.state.query = applied.query;
    options.state.priorityFilter = new Set(
      applied.priorityFilter as FactoryUiState["priorityFilter"] extends Set<infer T> ? T[] : never,
    );
    options.state.statusFilter = new Set(
      applied.statusFilter as FactoryUiState["statusFilter"] extends Set<infer T> ? T[] : never,
    );
    options.state.attentionFilter = new Set(
      applied.attentionFilter as FactoryUiState["attentionFilter"] extends Set<infer T> ? T[] : never,
    );
    if (applied.donePeriod) options.state.donePeriod = applied.donePeriod as typeof options.state.donePeriod;
    if (applied.layout) options.state.layout = applied.layout as typeof options.state.layout;
    if (applied.viewMode) options.state.viewMode = applied.viewMode as typeof options.state.viewMode;
    if (typeof applied.graphMode === "boolean") options.state.graphMode = applied.graphMode;
    if (applied.emptyColumnMode && applied.emptyColumnModeExplicit === true) {
      options.state.emptyColumnMode = applied.emptyColumnMode as typeof options.state.emptyColumnMode;
      options.state.emptyColumnModeTouched = true;
    }
    if (typeof applied.epicColors === "boolean") options.state.epicColors = applied.epicColors;
    if (applied.collapsedColumns) {
      options.state.collapsedStatuses = new Set(
        applied.collapsedColumns as FactoryUiState["collapsedStatuses"] extends Set<infer T>
          ? T[]
          : never,
      );
    }
    if (applied.expandedColumns) {
      options.state.expandedEmptyStatuses = new Set(
        applied.expandedColumns as FactoryUiState["expandedEmptyStatuses"] extends Set<infer T>
          ? T[]
          : never,
      );
    }
  };

  return {
    reset() {
      restoredKey = undefined;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = undefined;
    },
    restore,
    synchronizeEpicCollapse() {
      if (restoredKey === undefined || restoredKey !== key()) return;
      const changed = rememberEpicCollapse();
      if (options.state.collapsedEpicScope !== factoryCollapseScope(options.state)) {
        applyFactoryEpicCollapse(options.state, {
          collapsed: savedCollapsedEpics[options.state.boardFilter] ?? [],
          expanded: savedExpandedEpics[options.state.boardFilter] ?? [],
        });
      }
      if (changed) save();
    },
    scheduleSave() {
      if (restoredKey === undefined || restoredKey !== key()) return;
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 250);
    },
    dispose() {
      if (saveTimer) clearTimeout(saveTimer);
      saveTimer = undefined;
    },
  };
}
