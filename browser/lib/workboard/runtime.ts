import type { FactoryChange } from "@openclaw/factory-contract";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import { FACTORY_DRAFT_DEFAULTS } from "./card-state.ts";
import { normalizeFactoryChange } from "./change-payload.ts";
import { resetBoardRequirementState } from "./requirement-state.ts";
import { FACTORY_STATUSES, type FactoryUiState } from "./types.ts";

export type FactoryHost = object;

export type FactoryClientContext = {
  host: FactoryHost;
  client: GatewayBrowserClient | null;
};

type FactoryLiveRefreshEntry = {
  client: GatewayBrowserClient | null;
  pollIntervalMs?: number;
  refresh?: () => Promise<boolean>;
  shouldDefer?: () => boolean;
};

type FactoryRuntime = {
  listeners?: Set<() => void>;
  state?: FactoryUiState;
  cardsRevision?: FactoryChange | null;
  loadPromise?: Promise<boolean>;
  loadClient?: GatewayBrowserClient;
  loadError?: string;
  liveLastChange?: FactoryChange;
  liveRefreshPending?: boolean;
  liveRefreshPromise?: Promise<void>;
  liveRefreshRetryTimer?: ReturnType<typeof setTimeout>;
  liveRefreshPollTimer?: ReturnType<typeof setTimeout>;
  liveRefreshEntry?: FactoryLiveRefreshEntry;
};

const factoryRuntimes = new WeakMap<FactoryHost, FactoryRuntime>();
export function subscribeFactory(host: FactoryHost, listener: () => void) {
  const runtime = getFactoryRuntime(host);
  const listeners = (runtime.listeners ??= new Set());
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyFactory(host: FactoryHost) {
  for (const listener of getFactoryRuntime(host).listeners ?? []) {
    listener();
  }
}

export function invalidateFactoryLoads(host: FactoryHost) {
  const runtime = getFactoryRuntime(host);
  const state = runtime.state;
  if (state) {
    if (runtime.loadPromise) {
      if (!state.draftSaving) {
        state.loading = false;
      }
      if (!state.loaded) {
        state.loadAttempted = false;
      }
    }
  }
  delete runtime.cardsRevision;
  delete runtime.loadPromise;
  delete runtime.loadClient;
}

export function stopFactoryLiveRefresh(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  const loadInFlight = Boolean(runtime.loadPromise);
  if (runtime.liveRefreshRetryTimer) {
    clearTimeout(runtime.liveRefreshRetryTimer);
    delete runtime.liveRefreshRetryTimer;
  }
  if (runtime.liveRefreshPollTimer) {
    clearTimeout(runtime.liveRefreshPollTimer);
    delete runtime.liveRefreshPollTimer;
  }
  delete runtime.liveRefreshEntry;
  delete runtime.liveRefreshPromise;
  delete runtime.liveLastChange;
  delete runtime.liveRefreshPending;
  if (loadInFlight) {
    invalidateFactoryLoads(host);
  }
}

export function resetFactoryConnectionState(host: FactoryHost) {
  const runtime = getFactoryRuntime(host);
  const state = runtime.state;
  if (state) {
    // Detach stale loads so reconnecting can start fresh without letting the
    // old request clear a concurrent draft-save loading state.
    if (!state.draftSaving) {
      state.loading = false;
    }
    state.refreshing = false;
    // Keep cached cards visible across disconnects, but require a canonical
    // reload before accepting writes against data that may now be stale.
    state.mutationReadiness = "canonical_reload_required";
    state.loaded = false;
    state.loadAttempted = false;
  }
  invalidateFactoryLoads(host);
}

function createDefaultState(): FactoryUiState {
  return {
    loading: false,
    refreshing: false,
    loaded: false,
    loadAttempted: false,
    startupPreflightStatus: "idle",
    startupPreflightError: undefined,
    startupPreflightHelpUrl: undefined,
    mutationReadiness: "ready",
    error: null,
    cards: [],
    nextCursor: null,
    boards: [],
    stores: [],
    statuses: FACTORY_STATUSES,
    lastDispatchSummary: null,
    dispatching: false,
    query: "",
    searchOpen: false,
    priorityFilter: new Set(),
    statusFilter: new Set(),
    attentionFilter: new Set(),
    donePeriod: "all",
    agentFilter: "all",
    boardFilter: "__all__",
    showArchived: false,
    layout: "comfortable",
    viewMode: "board",
    graphMode: false,
    emptyColumnMode: "show",
    emptyColumnModeTouched: false,
    epicColors: true,
    collapsedStatuses: new Set(),
    expandedEmptyStatuses: new Set(),
    collapsedEpicIds: new Set(),
    expandedEpicIds: new Set(),
    collapsedEpicScope: "",
    lastRefreshAt: null,
    lastRefreshError: null,
    lastCreatedTicket: null,
    ...FACTORY_DRAFT_DEFAULTS,
    draftSaving: false,
    detailCardId: null,
    detailFallbackCard: null,
    detailTab: "overview",
    detailCommentBody: "",
    detailCommentDrafts: new Map(),
    cardActions: new Map(),
    busyCardIds: new Set(),
    selectedCardIds: new Set(),
    bulkDialog: null,
    bulkSaving: false,
    bulkResult: null,
    scopeDialog: null,
    transitionDialog: null,
    repositoryStartDialog: null,
    cascadeResult: null,
    draggedCardId: null,
    dragOverStatus: null,
    dragBeforeCardId: null,
    startedSession: null,
  };
}

export function getFactoryRuntime(host: FactoryHost): FactoryRuntime {
  let runtime = factoryRuntimes.get(host);
  if (!runtime) {
    runtime = {};
    factoryRuntimes.set(host, runtime);
  }
  return runtime;
}

export function getFactoryState(host: FactoryHost): FactoryUiState {
  const runtime = getFactoryRuntime(host);
  runtime.state ??= createDefaultState();
  return runtime.state;
}

/**
 * Clears everything that belonged to the store the page was showing, keeping the
 * store list itself (ob-gqo.4). Filters and overlays reset to their defaults so
 * the next store's saved view, not the previous store's, is what applies.
 */
export function resetFactoryStoreState(host: FactoryHost): void {
  const runtime = getFactoryRuntime(host);
  const state = runtime.state;
  if (!state) return;
  const defaults = createDefaultState();
  Object.assign(state, {
    loading: false,
    refreshing: false,
    loaded: false,
    loadAttempted: false,
    startupPreflightStatus: "idle",
    startupPreflightError: undefined,
    startupPreflightHelpUrl: undefined,
    mutationReadiness: "canonical_reload_required",
    error: null,
    cards: [],
    nextCursor: null,
    boards: [],
    statuses: defaults.statuses,
    deliveryPolicy: undefined,
    deliveryPolicyError: undefined,
    snapshotHealth: undefined,
    snapshotSource: undefined,
    snapshotGeneration: undefined,
    snapshotProjectId: undefined,
    snapshotStoreSchemaVersion: undefined,
    snapshotDoltMode: undefined,
    snapshotCounts: undefined,
    snapshotAgeMs: undefined,
    snapshotCapturedAt: undefined,
    snapshotRefreshedAt: undefined,
    snapshotError: undefined,
    schedulerParked: undefined,
    lastDispatchSummary: null,
    dispatching: false,
    query: defaults.query,
    searchOpen: defaults.searchOpen,
    priorityFilter: defaults.priorityFilter,
    statusFilter: defaults.statusFilter,
    attentionFilter: defaults.attentionFilter,
    donePeriod: defaults.donePeriod,
    agentFilter: defaults.agentFilter,
    boardFilter: defaults.boardFilter,
    showArchived: defaults.showArchived,
    layout: defaults.layout,
    viewMode: defaults.viewMode,
    graphMode: defaults.graphMode,
    emptyColumnMode: defaults.emptyColumnMode,
    emptyColumnModeTouched: defaults.emptyColumnModeTouched,
    collapsedStatuses: defaults.collapsedStatuses,
    expandedEmptyStatuses: defaults.expandedEmptyStatuses,
    collapsedEpicIds: defaults.collapsedEpicIds,
    expandedEpicIds: defaults.expandedEpicIds,
    collapsedEpicScope: defaults.collapsedEpicScope,
    lastRefreshAt: defaults.lastRefreshAt,
    lastRefreshError: defaults.lastRefreshError,
    lastCreatedTicket: null,
    // A draft, drawer or selection pointing at the previous store's cards must
    // not survive the switch.
    ...FACTORY_DRAFT_DEFAULTS,
    draftSaving: false,
    detailCardId: null,
    detailFallbackCard: null,
    detailTab: defaults.detailTab,
    detailCommentBody: "",
    detailCommentDrafts: new Map(),
    cardActions: new Map(),
    busyCardIds: new Set(),
    selectedCardIds: new Set(),
    bulkDialog: null,
    bulkSaving: false,
    bulkResult: null,
    scopeDialog: null,
    transitionDialog: null,
    repositoryStartDialog: null,
    cascadeResult: null,
    draggedCardId: null,
    dragOverStatus: null,
    dragBeforeCardId: null,
  });
  delete runtime.cardsRevision;
  delete runtime.loadError;
  resetBoardRequirementState(host);
  invalidateFactoryLoads(host);
}

export function factoryMutationsReady(state: FactoryUiState): boolean {
  return state.mutationReadiness === "ready";
}

export function factoryHasActiveWrites(state: FactoryUiState): boolean {
  return Boolean(state.bulkSaving || state.draftSaving || state.busyCardIds.size);
}

export function hasCurrentFactoryCards(host: FactoryHost, payload: unknown): boolean {
  const change = normalizeFactoryChange(payload);
  const held = getFactoryRuntime(host).cardsRevision;
  return Boolean(
    change && held && change.epoch === held.epoch && change.cardsRevision === held.revision,
  );
}
