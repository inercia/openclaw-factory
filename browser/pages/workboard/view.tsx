/** @jsxImportSource @solidjs/web */
import { AssigneeRepair } from "./view-assignee-repair.tsx";
import { createMemo, For, Show } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { FactoryToast } from "../../components/toast.tsx";
import { t } from "../../i18n/index.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";
import { createElementRefs } from "../../lib/element-refs.ts";
import { isEmptyColumnVisible } from "../../lib/factory/empty-columns.ts";
import { filterFactoryCards } from "../../lib/workboard/card-filter.ts";
import { deriveFactoryFilteredGraph } from "../../lib/workboard/graph-model.ts";
import {
  collapsedEpicIdsFor,
  defaultCollapsedClosedEpicIds,
  expandedEpicIdsFor,
  indexFactoryCollapse,
} from "../../lib/workboard/collapse.ts";
import {
  groupFactoryCardsByStatus,
  factoryCardMatchesHealthKey,
  reduceFactoryClosedCards,
} from "../../lib/workboard/derived.ts";
import { loadFactory } from "../../lib/workboard/loading.ts";
import { cascadeOutcomeText } from "../../lib/workboard/cascade.ts";
import { factoryHasActiveWrites } from "../../lib/workboard/runtime.ts";
import { isAllStoresWorkspace } from "../../lib/store-identity.ts";
import {
  FACTORY_PRIORITIES,
  type FactoryCard,
  type FactoryStatus,
} from "../../lib/workboard/types.ts";
import { agentDisplayName, buildAgentFilterOptions } from "./agent-filter.ts";
import { buildBoardFilterOptions, FACTORY_ALL_BOARDS_FILTER } from "./board-filter.ts";
import {
  getVisibleDetailCard,
  CardDetailsPanel,
  openCardDetails,
  requestFactoryDetailTransition,
} from "./view-card-details.tsx";
import { FactoryGraphView } from "./graph-view.tsx";
import { FactoryCardMenus } from "./view-card-menu.tsx";
import { openCreateModal, CardModal, factoryCardModalId } from "./view-card-modal.tsx";
import { RepositoryStartDialog } from "./view-repository-start-dialog.tsx";
import { CleanupControl } from "./view-cleanup.tsx";
import { SchedulerControl } from "./view-scheduler.tsx";
import { SchedulerNotifications } from "./view-scheduler-notifications.tsx";
import { createSchedulerNotificationFeed } from "./scheduler-notification-feed.ts";
import { createBoardRequirementSettings } from "./view-board-requirements.ts";
import {
  multiFilterLabel,
  ActiveFilters,
  StatusTabs,
  MobileStatusPicker,
  FilterSelect,
  DisplayChoices,
  MultiFilter,
  type ActiveFilter,
} from "./view-filter-controls.tsx";
import {
  canMutate,
  formatPriorityLabel,
  formatStatusLabel,
  factoryMutationContext,
  factoryViewState,
  PriorityIcon,
  dispatchSummaryMessage,
  refreshStatusLabel,
  clearStartedSession,
  type FactoryProps,
} from "./view-helpers.tsx";
import { FactorySearch } from "./view-search.tsx";
import {
  bulkResultText,
  SelectionActions,
  SelectionDialog,
} from "./view-selection.tsx";
import { ScopeDialog } from "./view-scope-dialog.tsx";
import { TransitionDialog } from "./view-transition-dialog.tsx";
import { StoreSwitcher } from "./view-store-switcher.tsx";
import { StoreAdoptionPrompt } from "./view-store-adoption.tsx";
import { factoryPopoverRef } from "./view-popover.ts";
import type { FactorySelectOption } from "./workboard-select.ts";

import {
  AgentControl,
  CreateMenu,
  FactoryColumns,
  SettingsMenu,
  StartedSessionNotice,
  ViewMenu,
} from "./board/controls.tsx";

const factoryFilterPopoverId = "factory-filter-popover";

export function FactoryView(
  props: FactoryProps & { onRefresh: () => void; onFocusTarget?: (element: HTMLElement) => void },
) {
  let filterTrigger: HTMLButtonElement | undefined;
  const cardRefs = createElementRefs<HTMLElement>();
  const state = factoryViewState(() => props);
  // Launches outlive the scheduler control: re-creating the control must not
  // replay a notification or forget what the operator dismissed (ob-3i5.86).
  const schedulerNotifications = createSchedulerNotificationFeed();
  const view = createMemo(() => {
    const current = state();
    const cardsKnown = current.loaded || current.cards.length > 0;
    const agentOptions = buildAgentFilterOptions(props.agentsList, current.cards);
    const boardOptions = buildBoardFilterOptions(
      current.boards,
      current.cards,
      !current.nextCursor,
    );
    // A deleted board keeps its route filter instead of exposing every board.
    const activeBoardFilter = current.boardFilter;
    const filterInput = {
      cards: current.cards,
      boardFilter: activeBoardFilter,
      defaultAgentId: props.agentsList?.defaultId ?? props.defaultAgentId,
      scopeAgentId: props.scopeAgentId,
      agentFilter: current.agentFilter,
      showAgentFilter: props.showAgentFilter !== false,
      showArchived: current.showArchived,
      query: current.query,
      statusFilter: current.statusFilter,
      priorityFilter: current.priorityFilter,
      attentionFilter: current.attentionFilter,
      donePeriod: current.donePeriod,
      sessions: props.sessions,
      knownAgentIds: props.agentsList?.agents.map((agent) => agent.id) ?? null,
      now: Date.now(),
    };
    const cardsForFilters = (ignore?: "status" | "priority" | "attention") =>
      filterFactoryCards(filterInput, ignore);
    const filtered = cardsForFilters();
    // The reduced closed card follows the board scope, never the current
    // filters: the closed column must not change shape while filtering.
    const reduceClosedCards = reduceFactoryClosedCards({
      boards: current.boards,
      cards: current.cards,
      boardFilter: activeBoardFilter,
    });
    const collapsedEpicIds = collapsedEpicIdsFor(current);
    // A reduced completed column starts with its finished epics collapsed, so
    // history keeps the height of a list of titles. Only the board surface
    // reduces closed cards; the list shows every row.
    const defaultCollapsedEpicIds =
      reduceClosedCards && current.viewMode !== "list"
        ? defaultCollapsedClosedEpicIds({
            loaded: current.cards,
            presented: filtered,
            expanded: expandedEpicIdsFor(current),
          })
        : undefined;
    const collapse = indexFactoryCollapse({
      loaded: current.cards,
      presented: filtered,
      collapsed: collapsedEpicIds,
      ...(defaultCollapsedEpicIds ? { defaultCollapsed: defaultCollapsedEpicIds } : {}),
    });
    // Hidden rows take no part in menus, focus or selection actions.
    const visibleCards = collapse.hiddenIds.size
      ? filtered.filter((card) => !collapse.hiddenIds.has(card.id))
      : filtered;
    // Only a load or user-action failure is worth a toast. Background refresh
    // failures stay silent: the board keeps its last good snapshot.
    const toastError = current.error ?? props.pageError;
    const createdTicket = current.lastCreatedTicket;
    const createdStore = createdTicket
      ? current.stores.find((store) => store.id === createdTicket.workspaceId)
      : undefined;
    const creationToast = createdTicket
      ? t("factory.ticketCreated", {
          ticket: createdTicket.id,
          store: createdStore?.name?.trim() || createdTicket.workspaceId,
        })
      : null;
    const selectedCards = current.cards.filter((card) => current.selectedCardIds.has(card.id));
    const byStatus = groupFactoryCardsByStatus(filtered, current.statuses);
    const visibleStatuses = current.statuses.filter(
      (status) =>
        (!current.statusFilter.size || current.statusFilter.has(status)) &&
        isEmptyColumnVisible(
          status,
          byStatus.get(status)?.length ?? 0,
          current.emptyColumnMode,
        ),
    );
    // Counts ignore their own group so selecting one does not erase alternatives.
    const priorityCards = cardsForFilters("priority");
    const priorityOptions = FACTORY_PRIORITIES.map((priority) => ({
      value: priority,
      label: formatPriorityLabel(priority),
      icon: () => <PriorityIcon priority={priority} />,
      count: cardsKnown
        ? priorityCards.filter((card) => card.priority === priority).length
        : undefined,
    }));
    const attentionCards = cardsForFilters("attention");
    const attentionOptions = (["stale", "missingProof", "nonAgentAssignee"] as const).map((key) => ({
      value: key,
      label: key === "nonAgentAssignee" ? "Assignee is not an agent" : t(key === "stale" ? "factory.filterStale" : "factory.filterMissingProof"),
      title: key === "nonAgentAssignee" ? "Run-scoped assignee; filter to inspect ticket IDs and raw values" : t(key === "stale" ? "factory.filterStaleHint" : "factory.filterMissingProofHint"),
      count: cardsKnown
        ? attentionCards.filter((card) => factoryCardMatchesHealthKey(card, key, props.sessions, props.agentsList?.agents.map((agent) => agent.id) ?? null))
            .length
        : undefined,
    }));
    const agentFilterOptions: FactorySelectOption[] = agentOptions.map((option) => ({
      value: option.id,
      label: option.label,
      description: option.description,
      icon: option.id === "all" ? "users" : option.id === "default" ? "bot" : undefined,
    }));
    const activeFilters: ActiveFilter[] = [];
    if (current.query.trim()) {
      activeFilters.push({
        id: "query",
        label: t("factory.filterChipSearch", { query: current.query.trim() }),
        clear: () => {
          state().query = "";
        },
      });
    }
    if (current.priorityFilter.size) {
      activeFilters.push({
        id: "priority",
        label: multiFilterLabel(
          t("factory.fieldPriority"),
          current.priorityFilter,
          priorityOptions,
          true,
        ),
        clear: () => state().priorityFilter.clear(),
      });
    }
    if (current.attentionFilter.size) {
      activeFilters.push({
        id: "attention",
        label: multiFilterLabel(
          t("factory.filterAttention"),
          current.attentionFilter,
          attentionOptions,
        ),
        clear: () => state().attentionFilter.clear(),
      });
    }
    if (current.donePeriod !== "all") {
      activeFilters.push({
        id: "done-period",
        label: t("factory.filterChipValue", {
          field: t("factory.filterDonePeriod"),
          value: t("factory.filterLastWeek"),
        }),
        clear: () => {
          state().donePeriod = "all";
        },
      });
    }
    if (current.showArchived) {
      activeFilters.push({
        id: "archived",
        label: t("factory.filterChipArchived"),
        clear: () => {
          state().showArchived = false;
        },
      });
    }
    const activeFilterCount = activeFilters.length;
    const hasActiveFilters = activeFilterCount > 0 || current.statusFilter.size > 0;
    const activeFiltering =
      hasActiveFilters ||
      Boolean(props.scopeAgentId) ||
      (props.showAgentFilter !== false && current.agentFilter !== "all") ||
      activeBoardFilter !== FACTORY_ALL_BOARDS_FILTER;
    const hasAgentControl =
      Boolean(props.scopeControl) ||
      (props.showAgentFilter !== false &&
        listSelectableAgents(props.agentsList?.agents ?? []).length > 1);
    const activeAgent =
      props.scopeAgentId || (props.showAgentFilter === false ? "all" : current.agentFilter);
    const agentSummary =
      activeAgent === "all"
        ? t("factory.allAgents")
        : activeAgent === "default"
          ? (agentOptions.find((option) => option.id === "default")?.label ??
            t("factory.defaultAgent"))
          : agentDisplayName(
              props.agentsList?.agents.find((agent) => agent.id === activeAgent),
              activeAgent,
            );
    const clearAgentFilter = props.scopeAgentId
      ? props.onClearAgentScope
      : props.showAgentFilter !== false
        ? () => {
            state().agentFilter = "all";
          }
        : undefined;
    if (activeAgent !== "all" && clearAgentFilter) {
      activeFilters.push({
        id: "agent",
        label: t("factory.filterChipValue", {
          field: t("factory.fieldAgent"),
          value: agentSummary,
        }),
        clear: clearAgentFilter,
      });
    }
    return {
      boardOptions,
      activeBoardFilter,
      filtered,
      visibleCards,
      collapse,
      cardsKnown,
      statusCards: cardsKnown ? cardsForFilters("status") : null,
      toastError,
      selectedCards,
      byStatus,
      reduceClosedCards,
      visibleStatuses,
      priorityOptions,
      attentionOptions,
      agentFilterOptions,
      activeFilters,
      activeFilterCount,
      hasActiveFilters,
      activeFiltering,
      hasAgentControl,
      // A store with no boards yet is not an empty board: say so instead of
      // rendering columns that look like another store's (ob-gqo.4).
      storeEmpty:
        current.loaded &&
        current.workspaceId !== undefined &&
        current.cards.length === 0 &&
        current.boards.length === 0,
      writable: canMutate(props),
      refreshStatus:
        current.refreshing || current.loading
          ? t("common.refreshing")
          : refreshStatusLabel(current),
      toastMessage:
        toastError ??
        creationToast ??
        (current.cascadeResult
          ? cascadeOutcomeText(current.cascadeResult)
          : current.bulkResult
            ? bulkResultText(current.bulkResult)
            : dispatchSummaryMessage(current)),
      toastKey:
        toastError ?? createdTicket?.key ?? current.cascadeResult ?? current.bulkResult ?? current.lastDispatchSummary,
      // The active dialog owns the error alert while the board is inert.
      dialogOpen:
        props.overlayOpen ||
        current.draftOpen ||
        Boolean(current.bulkDialog) ||
        Boolean(current.scopeDialog) ||
        Boolean(current.transitionDialog) ||
        Boolean(current.repositoryStartDialog) ||
        Boolean(getVisibleDetailCard(current)),
      graph: deriveFactoryFilteredGraph({ loaded: current.cards, filtered }),
    };
  });
  // Requirements for the visible open cards are read once per board revision
  // and shared by every card action bar, instead of one read per card
  // (ob-3i5.226.3).
  createBoardRequirementSettings({
    factory: () => props,
    cards: () => view().visibleCards,
  });
  const clearFilters = () => {
    const current = state();
    current.query = "";
    current.searchOpen = false;
    current.statusFilter.clear();
    current.priorityFilter.clear();
    current.attentionFilter.clear();
    current.donePeriod = "all";
    current.showArchived = false;
    props.onRequestUpdate?.();
  };
  const filterPopover = factoryPopoverRef("end");
  return (
    <FactoryCardMenus factory={props} cards={view().visibleCards}>
      {(menu, selectedMenuCardId) => (
        <section class="factory">
          <div
            class="factory-main"
            inert={view().dialogOpen || state().bulkSaving}
            aria-hidden={view().dialogOpen ? "true" : undefined}
          >
            {/* ticket: announce the drop target so the move is not drag-only. */}
            <p class="sr-only" aria-live="polite">
              {state().dragOverStatus
                ? t("factory.dropTargetStatus", {
                    status: formatStatusLabel(state().dragOverStatus!),
                  })
                : ""}
            </p>
            <Show when={state().startupPreflightStatus === "checking"}>
              <div class="factory-preflight factory-preflight--checking" role="status" aria-live="polite">
                <strong>{state().startupPreflightError
                  ? "Completing Factory setup…"
                  : "Checking Factory prerequisites…"}</strong>
                <span>{state().startupPreflightError
                  ?? "Verifying bd, Dolt and the configured store."}</span>
              </div>
            </Show>
            <Show when={state().startupPreflightStatus === "failed"}>
              <div class="factory-preflight factory-preflight--failed" role="alert">
                <strong>Factory needs setup</strong>
                <span>{state().startupPreflightError ?? "The Factory startup check failed."}</span>
                <Show when={state().startupPreflightHelpUrl}>
                  <a href={state().startupPreflightHelpUrl} target="_blank" rel="noreferrer noopener">
                    Installation instructions
                  </a>
                </Show>
                <Show when={props.canBootstrap && props.onBootstrap && !state().workspaceId}>
                  <button
                    type="button"
                    class="btn primary factory-preflight__bootstrap"
                    onClick={() => void props.onBootstrap?.()}
                  >
                    Create default store
                  </button>
                </Show>
                <Show when={props.settingsHref}>
                  {(href) => (
                    <a class="btn primary factory-preflight__settings" href={href()}>
                      {icons.settings}
                      <span>{t("factory.settingsPlugin")}</span>
                    </a>
                  )}
                </Show>
              </div>
            </Show>
            <div class="factory-sticky-controls">
              <header class="factory-heading">
              <Show when={props.stores && props.stores.length > 1}>
                <StoreSwitcher
                  stores={props.stores ?? []}
                  activeId={props.workspaceId ?? null}
                  onChange={props.onStoreChange}
                />
              </Show>
              {props.heading}
              <div class="factory-heading__actions settings-section__actions">
                {/* ticket: one order, one label each (ob-3i5.36): New, Run,
                    Refresh, Cleanup, Settings. Every control shows its icon
                    plus a one-word label on wide layouts and the icon alone
                    below the compact breakpoint. */}
                {view().writable ? (
                  <CreateMenu
                    factory={props}
                    disabled={state().dispatching}
                    onTicket={() => {
                      openCreateModal(state(), props);
                      props.onRequestUpdate?.();
                    }}
                    onBoard={isAllStoresWorkspace(state().workspaceId) ? undefined : props.onNewBoard}
                  />
                ) : null}
                {view().writable || props.scheduler?.enabled ? (
                  // One control for both launch paths: the menu decides between
                  // starting one ticket and running scheduling continuously.
                  <SchedulerControl
                    factory={props}
                    scheduler={props.scheduler}
                    notifications={schedulerNotifications}
                  />
                ) : null}
                <span class="factory-refresh-control" title={view().refreshStatus || undefined}>
                  <button
                    class={[
                      "btn factory-action factory-refresh",
                      { "factory-refresh--error": Boolean(state().lastRefreshError) },
                    ]}
                    type="button"
                    aria-label={
                      state().refreshing || state().loading
                        ? t("common.refreshing")
                        : t("common.refresh")
                    }
                    title={t("factory.toolbarRefresh")}
                    aria-busy={state().refreshing || state().loading ? "true" : "false"}
                    disabled={
                      state().refreshing ||
                      state().loading ||
                      state().dispatching ||
                      factoryHasActiveWrites(state())
                    }
                    onClick={() => props.onRefresh()}
                  >
                    {icons.refresh}
                    <span class="factory-action-label">{t("factory.toolbarRefresh")}</span>
                  </button>
                </span>
                {view().writable ? (
                  <CleanupControl
                    factory={props}
                    disabled={
                      state().dispatching ||
                      state().refreshing ||
                      state().loading ||
                      isAllStoresWorkspace(state().workspaceId)
                    }
                  />
                ) : null}
                {/* Settings stay last and remain available on read-only boards;
                    each destination owns its own access and save behaviour. */}
                <Show when={props.settingsHref || props.onOpenDashboardSettings}>
                  <SettingsMenu
                    settingsHref={props.settingsHref}
                    onOpenDashboardSettings={props.onOpenDashboardSettings}
                  />
                </Show>
              </div>
              </header>
              <div
                class={[
                  "factory-toolbar",
                  { "factory-toolbar--selection": view().selectedCards.length > 0 },
                ]}
              >
              {view().selectedCards.length ? (
                <SelectionActions
                  factory={props}
                  focusSelectedCard={() => {
                    for (const card of view().visibleCards) {
                      const element = cardRefs.get(card.id);
                      if (element && state().selectedCardIds.has(card.id)) {
                        element.focus({ preventScroll: true });
                        return;
                      }
                    }
                  }}
                />
              ) : (
                <div class="factory-toolbar__filters">
                  <div class="factory-toolbar__navigation">
                    <StatusTabs
                      state={state()}
                      onChange={props.onRequestUpdate}
                      revision={props.revision}
                    />
                    <MobileStatusPicker
                      state={state()}
                      cards={view().statusCards}
                      onChange={props.onRequestUpdate}
                      revision={props.revision}
                    />
                  </div>
                </div>
              )}
              <div class="factory-toolbar__tools">
                <AssigneeRepair factory={props} cards={view().statusCards ?? []} bulk />
                <FactorySearch factory={props} onFocusTarget={props.onFocusTarget} />
                {view().hasAgentControl ? (
                  <div class="factory-agent-filter">
                    <AgentControl factory={props} options={view().agentFilterOptions} />
                  </div>
                ) : null}
                <div class="factory-toolbar__view-filters">
                  <ViewMenu
                    graphMode={state().graphMode}
                    onSelect={(presentation) => {
                      state().graphMode = presentation === "graph";
                      props.onRequestUpdate?.();
                    }}
                  />
                  <button
                    popovertarget={factoryFilterPopoverId}
                    class={["btn factory-filter-trigger", { active: view().activeFilterCount > 0 }]}
                    ref={(element) => {
                      filterTrigger = element;
                    }}
                    type="button"
                    aria-label={
                      view().activeFilterCount > 0
                        ? t("factory.filtersActive", { count: String(view().activeFilterCount) })
                        : t("factory.filters")
                    }
                    aria-haspopup="dialog"
                    aria-expanded="false"
                  >
                    {icons.listFilter}
                    <span>{t("factory.filters")}</span>
                    {view().activeFilterCount > 0 ? (
                      <span class="factory-filter-trigger__count">{view().activeFilterCount}</span>
                    ) : null}
                  </button>
                </div>
                <div
                  class="factory-filter-popover"
                  ref={filterPopover}
                  id={factoryFilterPopoverId}
                  popover="auto"
                  role="dialog"
                  aria-label={t("factory.filters")}
                >
                  <div class="factory-filter-popover__panel">
                    <div class="factory-filter-heading">
                      <strong>{t("factory.filters")}</strong>
                      {view().hasActiveFilters ? (
                        <button class="factory-filter-clear" type="button" onClick={clearFilters}>
                          {t("factory.clearFilters")}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        class="btn btn--icon"
                        aria-label={t("common.close")}
                        onClick={(event) =>
                          event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover()
                        }
                      >
                        {icons.x}
                      </button>
                    </div>
                    {view().hasAgentControl ? (
                      <div class="factory-filter-agent factory-filter-choice">
                        <span class="factory-filter-section__label">
                          {t("factory.fieldAgent")}
                        </span>
                        <AgentControl factory={props} options={view().agentFilterOptions} />
                      </div>
                    ) : null}
                    <div class="factory-filter-display">
                      <DisplayChoices
                        state={state()}
                        revision={props.revision}
                        onChange={props.onRequestUpdate}
                        graphMode={state().graphMode}
                      />
                    </div>
                    <MultiFilter
                      label={t("factory.fieldPriority")}
                      values={state().priorityFilter}
                      options={view().priorityOptions}
                      onChange={() => props.onRequestUpdate?.()}
                    />
                    <MultiFilter
                      label={t("factory.filterAttention")}
                      values={state().attentionFilter}
                      options={view().attentionOptions}
                      wide
                      onChange={() => props.onRequestUpdate?.()}
                    />
                    <div class="factory-filter-fields">
                      <FilterSelect
                        value={state().donePeriod}
                        options={[
                          { value: "all", label: t("factory.filterAllTime") },
                          { value: "week", label: t("factory.filterLastWeek") },
                        ]}
                        label={t("factory.filterDonePeriod")}
                        onChange={(value) => {
                          state().donePeriod = value;
                          props.onRequestUpdate?.();
                        }}
                      />
                      {view().boardOptions.length >= 3 ? (
                        <FilterSelect
                          value={view().activeBoardFilter}
                          options={view().boardOptions}
                          label={t("factory.boardFilter")}
                          onChange={(value) => {
                            state().boardFilter = value;
                            props.onBoardFilterChange?.(value);
                            props.onRequestUpdate?.();
                          }}
                        />
                      ) : null}
                      <label class="factory-filter-row factory-filter-archived">
                        <span>{t("factory.showArchived")}</span>
                        <input
                          type="checkbox"
                          role="switch"
                          checked={state().showArchived}
                          onChange={(event) => {
                            state().showArchived = event.currentTarget.checked;
                            props.onRequestUpdate?.();
                          }}
                        />
                      </label>
                    </div>
                  </div>
                </div>
              </div>
              {!view().selectedCards.length ? (
                <ActiveFilters
                  filters={view().activeFilters}
                  onChange={props.onRequestUpdate}
                  filterTrigger={() => filterTrigger}
                />
              ) : null}
              </div>
              <Show when={state().refreshing && view().cardsKnown}>
                <div
                  class="factory-refresh-progress"
                  role="status"
                  aria-live="polite"
                  aria-atomic="true"
                >
                  <span class="factory-refresh-progress__spinner" aria-hidden="true" />
                  <span>{t("common.refreshing")}</span>
                </div>
              </Show>
            </div>
            <StoreAdoptionPrompt
              discoveryCandidates={props.discoveryCandidates}
              requestGateway={props.requestGateway}
              canWrite={props.canWrite}
              canGrant={props.canGrant}
              onStoreAdoptionChanged={props.onStoreAdoptionChanged}
            />
            <StartedSessionNotice factory={props} />
            {state().nextCursor ? (
              <div class="factory-pagination" role="status">
                <span>{t("factory.partialCards", { count: String(state().cards.length) })}</span>
                <button
                  class="btn"
                  type="button"
                  disabled={state().refreshing || state().loading}
                  onClick={() => {
                    void loadFactory({ ...factoryMutationContext(props), more: true });
                  }}
                >
                  {t(
                    state().refreshing || state().loading
                      ? "common.refreshing"
                      : "factory.loadMoreCards",
                  )}
                </button>
              </div>
            ) : null}
            <Show when={view().cardsKnown}>
              {view().storeEmpty ? (
                <div class="factory-empty-state" role="status">
                  <strong>{t("factory.emptyStoreTitle")}</strong>
                  <span>{t("factory.emptyStoreHint")}</span>
                </div>
              ) : state().graphMode ? (
                <FactoryGraphView
                  graph={view().graph}
                  agentsList={props.agentsList}
                  loading={state().loading || state().refreshing}
                  partial={Boolean(state().nextCursor)}
                  onOpenTicket={(ticketId) => {
                    const card = view().filtered.find((entry) => entry.id === ticketId);
                    if (!card) return;
                    requestFactoryDetailTransition(
                      state(),
                      () => openCardDetails(state(), card),
                      props.onRequestUpdate,
                    );
                    props.onRequestUpdate?.();
                  }}
                />
              ) : (view().filtered.length === 0 && view().activeFiltering) ||
              view().visibleStatuses.length === 0 ? (
                <div class="factory-empty-state" role="status">
                  <strong>{t("factory.emptyFilteredTitle")}</strong>
                  <span>{t("factory.emptyFilteredHint")}</span>
                  {view().hasActiveFilters ? (
                    <button class="btn" type="button" onClick={clearFilters}>
                      {t("factory.clearFilters")}
                    </button>
                  ) : null}
                </div>
              ) : (
                <FactoryColumns
                  factory={props}
                  statuses={view().visibleStatuses}
                  byStatus={view().byStatus}
                  collapse={view().collapse}
                  boardCards={view().filtered}
                  cardRefs={cardRefs}
                  menuCardId={selectedMenuCardId()}
                  reduceClosedCards={view().reduceClosedCards}
                />
              )}
            </Show>
            {menu}
          </div>
          <FactoryToast
            owner={state()}
            outcomeSource
            message={view().toastMessage}
            hidden={view().dialogOpen}
            key={view().toastKey}
            tone={view().toastError ? "error" : "info"}
          />
          <SchedulerNotifications
            feed={schedulerNotifications}
            presented={props.presented !== false}
            onOpenSession={props.onOpenSession ? (sessionKey) => props.onOpenSession?.({ sessionKey }) : undefined}
          />
          <CardModal {...props} />
          <CardDetailsPanel {...props} />
          <SelectionDialog factory={props} />
          <ScopeDialog factory={props} />
          <TransitionDialog factory={props} />
          <RepositoryStartDialog factory={props} />
        </section>
      )}
    </FactoryCardMenus>
  );
}
