/** @jsxImportSource @solidjs/web */
import { render } from "@solidjs/web";
import type { ControlUiView } from "openclaw/plugin-sdk/control-ui";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { createSignal, For, Show } from "solid-js";
import type { GatewaySessionRow } from "../../api/types.ts";
import { icons } from "../../components/icons.tsx";
import { FactoryBoardGlyph } from "../../components/workboard-board-glyph.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { FactoryStartupPreflightResult } from "../../../src/shared/startup-preflight.ts";
import { retryFactoryBusy } from "../../lib/factory/busy-retry.ts";
import { emptyColumnModeFrom } from "../../lib/factory/empty-columns.ts";
import { listen } from "../../lib/listener.ts";
import { factoryCardBoardId } from "../../lib/workboard/board-filter.ts";
import {
  isAllStoresWorkspace,
  localStoreId,
  reconcileStoreSelection,
  workspaceForId,
} from "../../lib/store-identity.ts";
import { factoryBoardName } from "../../lib/workboard/board-presentation.ts";
import type { FactoryCapability } from "../../lib/workboard/capability.ts";
import { factoryCardSessionKey } from "../../lib/workboard/card-state.ts";
import {
  configureFactoryLiveRefresh,
  handleFactoryChanged,
  queueFactoryLiveRefresh,
  resumeFactoryLiveRefresh,
} from "../../lib/workboard/live-refresh.ts";
import { loadFactory, refreshFactory } from "../../lib/workboard/loading.ts";
import type { ViewStorage } from "../../lib/workboard/view-persistence.ts";
import {
  chooseStore,
  loadPersistedStore,
  savePersistedStore,
  storeStorageKey,
} from "../../lib/workboard/store-selection.ts";
import {
  factoryHasActiveWrites,
  invalidateFactoryLoads,
  resetFactoryConnectionState,
  resetFactoryStoreState,
  stopFactoryLiveRefresh,
} from "../../lib/workboard/runtime.ts";
import {
  createFactorySessionResolver,
  createFactorySessionRoster,
} from "../../lib/workboard/session-resolution.ts";
import {
  FACTORY_CHANGED_EVENT,
  type FactoryBoardMetadata,
  type FactoryCard,
  type FactoryStoreSummary,
  type FactoryUiState,
} from "../../lib/workboard/types.ts";
import {
  buildAgentFilterOptions,
  normalizeActiveAgentFilter,
  matchesAgentScope,
} from "./agent-filter.ts";
import { matchesBoardFilter, FACTORY_ALL_BOARDS_FILTER } from "./board-filter.ts";
import { factoryPageTarget, factorySettingsHref } from "./page-target.ts";
import {
  createBoardDraft,
  createNewBoardDraft,
  BoardModal,
  type BoardDraft,
} from "./view-board-modal.tsx";
import { parseFactoryTicketLinkResult } from "../../lib/factory/ticket-links.ts";
import {
  getVisibleDetailCard,
  openTicketReference,
  cancelTicketReference,
  closeFactoryCardDetails,
  requestFactoryDetailTransition,
} from "./view-card-details.tsx";
import { DashboardSettingsPage } from "./view-dashboard-settings.tsx";
import {
  factoryErrorMessage,
  type FactoryProps,
} from "./view-helpers.tsx";
import { reconcileSelectionScope } from "./view-selection.tsx";
import { FactoryView } from "./view.tsx";
import {
  recoverBootstrapValue,
  type BootstrapRecoveryOptions,
} from "../../lib/workboard/bootstrap-recovery.ts";
import {
  promptActionsFor,
  reconcileCardOverlays,
} from "./workboard-page-state.ts";
import { createFactoryViewPersistence } from "./workboard-page-persistence.ts";

export function createFactoryPage(
  factory: FactoryCapability,
  registerBoardNavigation: (board: FactoryBoardMetadata) => void,
  /**
   * factory: adapter seam. Lets the native Factory transport answer the ported
   * loader instead of requiring Workboard-shaped Gateway methods, and pins the
   * write capability instead of inheriting it from the connection. Defaults to
   * the host and its own capability, which is what Workboard did.
   */
  options?: {
    requestTransport?: {
      request(method: string, params?: unknown): Promise<unknown>;
      subscribeSnapshotChanges?(listener: () => void): () => void;
    };
    startupPreflight?: {
      check(workspaceId: string, refresh: boolean): Promise<FactoryStartupPreflightResult>;
    };
    storeBootstrap?: {
      create(): Promise<import("../../../src/shared/store-bootstrap.ts").FactoryStoreBootstrapResult>;
      recovery?: BootstrapRecoveryOptions;
    };
    refreshCapabilities?: () => Promise<{
      enabled: boolean;
      allowDelete: boolean;
      create: boolean;
      repairAssignees?: boolean;
    }>;
    canWrite?: boolean;
    canCreate?: boolean;
    canDelete?: boolean;
    canRepairAssignees?: boolean;
    /** Shared snapshot-service cadence for passive page reconciliation. */
    snapshotPollIntervalMs?: number;
    /** A manual Start opens its session (ob-3i5.56); on unless the operator opted out. */
    openAfterStart?: boolean;
    /** factory: seeds the empty-column behaviour from the operator setting. */
    emptyColumnMode?: "show" | "collapse" | "hide";
    promptActions?: FactoryProps["promptActions"];
    /** ticket: present only when the operator enabled the scheduler. */
    scheduler?: FactoryProps["scheduler"];
    /**
     * Store selection port (ob-gqo.4). The transport owns the active store;
     * the page asks it to list the available stores and to switch. A host
     * without this port keeps the single-store behaviour it had before.
     */
    stores?: {
      list(refresh?: boolean): Promise<readonly FactoryStoreSummary[]>;
      select(workspaceId: string): void;
    };
    delivery?: {
      read(): Promise<import("../../../src/shared/delivery-setup.ts").DeliverySetupState>;
      save(
        policy: import("../../../src/shared/delivery-policy.ts").DeliveryPolicy,
        expectedRevision: string | null,
      ): Promise<import("../../../src/shared/delivery-setup.ts").DeliverySetupState>;
    };
    /** Store display metadata: name, icon, description and column defaults. */
    store?: {
      save(
        patch: import("../../lib/factory/types.ts").StoreSettingsPatch,
      ): Promise<import("../../lib/factory/types.ts").ViewerStoreDisplay>;
    };
    /** Per-dashboard settings: store value > plugin config > built-in default. */
    dashboardSettings?: {
      read(): Promise<import("../../lib/factory/dashboard-settings.ts").DashboardSettings>;
      update(
        patch: import("../../lib/factory/dashboard-settings.ts").DashboardSettingsPatch,
      ): Promise<import("../../lib/factory/dashboard-settings.ts").DashboardSettings>;
    };
    /** ticket: resolved sidebar group for ticket-work sessions; absent means ungrouped. */
    sessionGroup?: string;
    deliveryCapabilities?: FactoryProps["deliveryCapabilities"];
    discoveryCandidates?: FactoryProps["discoveryCandidates"];
    /** ticket: managed worktree policy for sessions started from this board. */
    sessionWorktree?: import("../../lib/factory/session-workspace.ts").SessionWorkspacePolicy;
  },
): ControlUiView {
  return (container, initialContext) => {
    const host = initialContext.host;
    let context = initialContext;
    let disposed = false;
    let boardDraft: BoardDraft | null = null;
    let focusTarget: HTMLElement | undefined;
    let dashboardSettingsReturnFocusTarget: HTMLElement | undefined;
    let heading: HTMLElement | undefined;
    type PagePresentation = {
      factoryProps: FactoryProps & { onRefresh: () => void };
      selectedBoard: (typeof state.boards)[number] | null | undefined;
      boards: typeof state.boards;
      boardDraft: BoardDraft | null;
      deliveryState: import("../../../src/shared/delivery-setup.ts").DeliverySetupState | undefined;
      deliveryError: string | null;
      deliveryRetrying: boolean;
      deliveryOpen: boolean;
      routeChoice: typeof routeChoice;
      settingsState: import("../../lib/factory/dashboard-settings.ts").DashboardSettings | undefined;
      settingsError: string | null;
      revision: number;
    };
    const [presentation, setPresentation] = createSignal<PagePresentation>();
    let revision = 0;
    let queued = false;
    let connected = false;
    let refreshActive = false;
    let metadataGeneration = 0;
    let navigationGeneration = 0;
    let metadataLoad: Promise<void> | null = null;
    // Card reloads cannot clear an unresolved agent/session metadata failure.
    let metadataError: string | null = null;
    let observedScope: string | null | undefined;
    let redirectedBoard = "";
    const client = (options?.requestTransport ?? host) as typeof host;
    const requestGateway = (method: string, params?: unknown) =>
      host.request(method, (params ?? {}) as Record<string, unknown>);
    const state = factory.state;
    if (options?.emptyColumnMode) {
      // A deployment default only seeds the session; the filter control still wins.
      state.emptyColumnMode = options.emptyColumnMode;
    }
    // Personal state is the browser's; a denied or full store is not fatal.
    const viewStore =
      typeof window === "undefined" ? undefined : (window.localStorage as ViewStorage | undefined);
    const viewPersistence = createFactoryViewPersistence({
      state,
      storage: viewStore,
      pluginId: host.pluginId,
      profile: host.connection.assistantAgentId,
      surface: host.basePath,
      agentIds: () => (host.agents.rows ?? []).map((agent) => agent.id),
    });

    // Store selection (ob-gqo.4). The page shows exactly one store: the list
    // comes from the gateway, the remembered id is restored when it is still
    // there, and every later RPC is scoped by the transport to this store.
    let storesReady = !options?.stores;
    let storesLoading = false;
    let storesLoad: Promise<void> | null = null;
    let storesAttempted = false;
    let storeError: string | null = null;
    let bootstrapCommitted = false;
    let startupPreflightLoad: Promise<boolean> | null = null;
    let advertisedCanWrite = options?.canWrite ?? host.connection.canWrite;
    let advertisedCanCreate = options?.canCreate;
    let advertisedCanDelete = options?.canDelete;
    let advertisedCanRepairAssignees = options?.canRepairAssignees;
    const refreshCapabilities = async () => {
      if (!options?.refreshCapabilities) return;
      const capability = await options.refreshCapabilities();
      advertisedCanWrite = capability.enabled;
      advertisedCanCreate = capability.create;
      advertisedCanDelete = capability.allowDelete;
      advertisedCanRepairAssignees = capability.repairAssignees === true;
    };
    const issueIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
    const workspaceIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
    const routeLink = () => {
      const props = context.props as {
        workspaceId?: unknown;
        ticketId?: unknown;
      };
      const workspaceId = typeof props.workspaceId === "string" ? props.workspaceId : undefined;
      const ticketId = typeof props.ticketId === "string" ? props.ticketId : undefined;
      return {
        workspaceId,
        ticketId,
        valid:
          (workspaceId === undefined || workspaceIdPattern.test(workspaceId)) &&
          (ticketId === undefined || issueIdPattern.test(ticketId)),
      };
    };
    let routeChoice: {
      ticketId: string;
      matches: readonly { workspaceId: string; title?: string }[];
    } | null = null;
    let routeChoicePending: string | null = null;
    // The store setting is the default for a board; an explicit personal choice
    // from the DisplayChoices filter outranks it until the store changes.
    const seedEmptyColumnMode = (workspaceId: string) => {
      const store = state.stores.find((entry) => entry.id === workspaceId);
      state.emptyColumnMode = store?.columns
        ? emptyColumnModeFrom(store.columns)
        : (options?.emptyColumnMode ?? "show");
      state.emptyColumnModeTouched = false;
    };
    let deliveryState: import("../../../src/shared/delivery-setup.ts").DeliverySetupState | undefined;
    let deliveryError: string | null = null;
    let settingsState: import("../../lib/factory/dashboard-settings.ts").DashboardSettings | undefined;
    let settingsError: string | null = null;
    let settingsLoad: Promise<void> | null = null;
    let deliveryRetrying = false;
    let deliveryOpen = false;
    let deliveryWorkspace: string | undefined;
    let deliveryLoad: Promise<void> | null = null;
    const storeKey = () =>
      storeStorageKey({
        pluginId: host.pluginId,
        profile: host.connection.assistantAgentId,
        surface: host.basePath,
      });
    const storeRows = (list: readonly FactoryStoreSummary[]) => list.map((entry) => ({
      id: entry.id,
      ...(entry.availability ? { availability: entry.availability } : {}),
      ...(entry.availabilityError ? { availabilityError: entry.availabilityError } : {}),
      ...(entry.linkPrefix ? { linkPrefix: entry.linkPrefix } : {}),
      ...(entry.name ? { name: entry.name } : {}),
      ...(entry.icon ? { icon: entry.icon } : {}),
      ...(entry.description ? { description: entry.description } : {}),
      ...(entry.columns ? { columns: entry.columns } : {}),
      ...(entry.overrides ? { overrides: entry.overrides } : {}),
      ...(entry.diagnostics ? { diagnostics: entry.diagnostics } : {}),
    }));

    const reconcileStoreList = (list: readonly FactoryStoreSummary[]): boolean => {
      state.stores = storeRows(list);
      const next = reconcileStoreSelection(state.workspaceId, state.stores);
      if (next === state.workspaceId) return false;
      if (next) options?.stores?.select(next);
      resetFactoryStoreState(factory);
      state.workspaceId = next;
      deliveryState = undefined;
      deliveryError = null;
      deliveryRetrying = false;
      deliveryOpen = false;
      deliveryWorkspace = undefined;
      viewPersistence.reset();
      routeHydrated = false;
      routeAppliedKey = null;
      if (next) {
        savePersistedStore(viewStore, storeKey(), next);
        seedEmptyColumnMode(next);
      }
      host.navigation.openPage(factoryPageTarget(undefined, {
        ...(next && !isAllStoresWorkspace(next) ? { workspaceId: next } : {}),
      }), { replace: true, preserveSearch: true });
      return true;
    };

    const showMissingWorkspaceSetup = () => {
      state.workspaceId = undefined;
      if (bootstrapCommitted) {
        state.startupPreflightStatus = "checking";
        state.startupPreflightError =
          "The default store was created. Waiting for Factory to finish reloading…";
        state.startupPreflightHelpUrl = undefined;
        storeError = null;
        return;
      }
      state.startupPreflightStatus = "failed";
      state.startupPreflightError =
        options?.storeBootstrap
          ? "No Factory workspace is configured. Create the default store to continue."
          : "No Factory workspace is configured. Add an authorized workspace in Plugin settings, then refresh.";
      state.startupPreflightHelpUrl = undefined;
      storeError = null;
    };

    const bootstrapStore = async () => {
      if (!options?.storeBootstrap || disposed) return;
      state.startupPreflightStatus = "checking";
      state.startupPreflightError = undefined;
      state.startupPreflightHelpUrl = undefined;
      publishPresentation();
      const result = await options.storeBootstrap.create().catch((error: unknown) => ({
        ok: false as const,
        error: { code: "bootstrap_failed" as const, message: formatUiError(error) },
      }));
      if (disposed) return;
      if (!result.ok) {
        state.startupPreflightStatus = "failed";
        state.startupPreflightError = result.error.message;
        if ("helpUrl" in result.error && result.error.helpUrl) {
          try {
            const parsed = new URL(result.error.helpUrl);
            if (parsed.protocol === "https:") state.startupPreflightHelpUrl = parsed.href;
          } catch {
            // Ignore an invalid server help URL.
          }
        }
        publishPresentation();
        return;
      }

      bootstrapCommitted = true;
      state.startupPreflightStatus = "checking";
      state.startupPreflightError =
        "The default store was created. Waiting for Factory to finish reloading…";
      publishPresentation();

      // The config write reloads the plugin asynchronously. Keep the accepted
      // bootstrap as durable progress while the replacement binding becomes
      // readable, with a bounded exponential backoff.
      const recovered = await recoverBootstrapValue(async () => {
        const list = await options.stores?.list(true);
        return list?.length ? list : undefined;
      }, options.storeBootstrap.recovery);
      if (disposed) return;
      if (recovered.ok) {
        bootstrapCommitted = false;
        resetFactoryStoreState(factory);
        reconcileStoreList(recovered.value);
        storesAttempted = true;
        storesReady = true;
        storesLoading = false;
        state.startupPreflightStatus = "idle";
        state.startupPreflightError = undefined;
        publishPresentation();
        if (await initializeStartupPreflight(true)) {
          void refreshMetadata();
          sessionResolver.refresh();
          await refreshFactory({
            host: factory,
            client: connected ? client : null,
            source: "manual",
            refreshDiagnostics: host.connection.canWrite,
          });
        }
        return;
      }
      state.startupPreflightStatus = "failed";
      state.startupPreflightError =
        "The default store was created and saved, but its replacement plugin binding did not become readable in time. Retry the setup action to resume recovery; it will preserve the existing store.";
      publishPresentation();
    };

    const refreshStoreList = async (): Promise<boolean> => {
      if (!options?.stores) return true;
      try {
        const list = await options.stores.list(true);
        if (options.refreshCapabilities) await refreshCapabilities();
        if (disposed) return false;
        reconcileStoreList(list);
        if (list.length) storeError = null;
        else showMissingWorkspaceSetup();
        publishPresentation();
        return true;
      } catch (error: unknown) {
        if (!disposed) {
          storeError = formatUiError(error);
          publishPresentation();
        }
        return false;
      }
    };

    const initializeStores = (): Promise<void> => {
      if (!options?.stores || storesReady || storesLoading || storesAttempted) {
        return storesLoad ?? Promise.resolve();
      }
      storesAttempted = true;
      storesLoading = true;
      storesLoad = options.stores
        .list()
        .then(async (list) => {
          if (options.refreshCapabilities) await refreshCapabilities();
          if (disposed) return;
          state.stores = storeRows(list);
          if (!list.length) {
            resetFactoryStoreState(factory);
            showMissingWorkspaceSetup();
            storesReady = true;
            return;
          }
          const deepLink = routeLink();
          if (!deepLink.valid) throw Object.assign(new Error("The Factory link is malformed"), {
            code: "INVALID_REQUEST",
          });
          if (deepLink.workspaceId && !list.some((entry) => entry.id === deepLink.workspaceId)) {
            throw Object.assign(new Error("The workspace in this Factory link is not authorized"), {
              code: "FORBIDDEN",
            });
          }
          const chosen = deepLink.workspaceId ?? chooseStore(
            loadPersistedStore(viewStore, storeKey()),
            list.map((entry) => entry.id),
          );
          if (chosen) {
            options!.stores!.select(chosen);
            state.workspaceId = chosen;
            seedEmptyColumnMode(chosen);
            if (!deepLink.workspaceId) savePersistedStore(viewStore, storeKey(), chosen);
          } else {
            state.workspaceId = undefined;
          }
          storesReady = true;
          storeError = null;
        })
        .catch((error: unknown) => {
          if (disposed) return;
          storeError = formatUiError(error);
        })
        .finally(() => {
          storesLoading = false;
          storesLoad = null;
          publishPresentation();
        });
      return storesLoad;
    };

    const initializeDelivery = (): Promise<void> => {
      const workspaceId = state.workspaceId;
      if (!options?.delivery || !connected || !storesReady || !workspaceId) return Promise.resolve();
      if (deliveryWorkspace === workspaceId || deliveryLoad) return deliveryLoad ?? Promise.resolve();
      deliveryWorkspace = workspaceId;
      deliveryLoad = retryFactoryBusy(() => options!.delivery!.read(), {
        onRetry: () => {
          if (disposed || state.workspaceId !== workspaceId) return;
          deliveryRetrying = true;
          deliveryError = "The board is busy; retrying";
          publishPresentation();
        },
      })
        .then((next) => {
          if (!disposed && state.workspaceId === workspaceId) {
            deliveryState = next;
            deliveryError = null;
          }
        })
        .catch((error: unknown) => {
          if (!disposed && state.workspaceId === workspaceId) deliveryError = formatUiError(error);
        })
        .finally(() => {
          deliveryLoad = null;
          deliveryRetrying = false;
          if (!disposed) publishPresentation();
        });
      return deliveryLoad;
    };

    const switchStore = (workspaceId: string) => {
      if (!options?.stores || !storesReady) return;
      const next = workspaceId.trim();
      if (!next || next === state.workspaceId) return;
      if (!isAllStoresWorkspace(next) && !state.stores.some((entry) => entry.id === next)) return;
      // A write response is applied to the mounted state as it settles. Keep
      // that transaction in the store where it began; changing stores while
      // its optimistic card is active could otherwise place A's response in
      // B when ticket ids collide.
      if (factoryHasActiveWrites(state)) {
        state.error = "Finish the active ticket update before switching stores.";
        publishPresentation();
        return;
      }
      options.stores.select(next);
      savePersistedStore(viewStore, storeKey(), next);
      // The previous store's cards, filters, drafts and selection are not this
      // store's, and a pending save must not write them under the new key.
      resetFactoryStoreState(factory);
      state.workspaceId = next;
      deliveryState = undefined;
      deliveryError = null;
      deliveryRetrying = false;
      deliveryOpen = false;
      deliveryWorkspace = undefined;
      seedEmptyColumnMode(next);
      viewPersistence.reset();
      // A store choice is shareable, but a board and ticket belong to the store being left.
      routeHydrated = false;
      routeAppliedKey = null;
      host.navigation.openPage(factoryPageTarget(undefined, {
        ...(!isAllStoresWorkspace(next) ? { workspaceId: next } : {}),
      }), {
        replace: true,
        preserveSearch: true,
      });
      publishPresentation();
      void initializeStartupPreflight().then((ready) => {
        if (ready) {
          return loadFactory({ host: factory, client: connected ? client : null, force: true });
        }
        return false;
      });
    };
    let routeAppliedKey: string | null = null;
    let pendingStateRouteKey: string | null = null;
    let routeDetailWork: Promise<void> | null = null;
    let routeHydrated = false;

    const selectRouteStore = (workspaceId: string) => {
      if (state.workspaceId === workspaceId) return;
      options?.stores?.select(workspaceId);
      resetFactoryStoreState(factory);
      state.workspaceId = workspaceId;
      routeChoice = null;
      storeError = null;
      deliveryState = undefined;
      deliveryWorkspace = undefined;
      viewPersistence.reset();
      seedEmptyColumnMode(workspaceId);
    };

    const restoreCurrentRoute = () => {
      const current = state.detailCardId;
      const workspaceId = current
        ? workspaceForId(current, state.workspaceId, state.stores)
        : state.workspaceId && !isAllStoresWorkspace(state.workspaceId)
          ? state.workspaceId
          : undefined;
      const ticketId = current
        ? localStoreId(current, state.workspaceId, state.stores)
        : undefined;
      host.navigation.openPage(factoryPageTarget(context.props.boardId, {
        ...(workspaceId ? { workspaceId } : {}),
        ...(ticketId ? { ticketId } : {}),
      }), { replace: true, preserveSearch: true });
    };

    const resolveChoice = (ticketId: string) => {
      if (routeChoicePending === ticketId || routeChoice?.ticketId === ticketId) return;
      routeChoicePending = ticketId;
      routeChoice = null;
      storeError = null;
      publishPresentation();
      void requestGateway("factory.viewer.issues.resolveLinks", {
        candidates: [ticketId],
        ...(state.workspaceId ? { preferredWorkspaceId: state.workspaceId } : {}),
      }).then((payload) => {
        if (disposed || routeLink().ticketId !== ticketId || routeLink().workspaceId) return;
        const result = parseFactoryTicketLinkResult(payload)[0];
        const matches = result?.matches ?? [];
        if (result?.status === "unique" && matches.length === 1) {
          host.navigation.openPage(factoryPageTarget(context.props.boardId, {
            workspaceId: matches[0]!.workspaceId,
            ticketId,
          }), { replace: true, preserveSearch: true });
        } else if (result?.status === "ambiguous" && matches.length) {
          routeChoice = { ticketId, matches };
        } else {
          storeError = `Ticket ${ticketId} was not found in an authorized workspace.`;
        }
      }).catch((error: unknown) => {
        if (!disposed && routeLink().ticketId === ticketId) storeError = formatUiError(error);
      }).finally(() => {
        if (routeChoicePending === ticketId) routeChoicePending = null;
        if (!disposed) publishPresentation();
      });
    };

    const rejectRoute = (message: string, key: string) => {
      if (key === routeAppliedKey) return;
      routeAppliedKey = key;
      routeDetailWork = null;
      pendingStateRouteKey = null;
      routeChoicePending = null;
      routeChoice = null;
      routeHydrated = true;
      cancelTicketReference(state);
      closeFactoryCardDetails(state);
      resetFactoryStoreState(factory);
      stopFactoryLiveRefresh(factory);
      state.workspaceId = undefined;
      state.startupPreflightStatus = "idle";
      state.startupPreflightError = undefined;
      state.startupPreflightHelpUrl = undefined;
      storeError = message;
      deliveryState = undefined;
      deliveryError = null;
      deliveryWorkspace = undefined;
      viewPersistence.reset();
      publishPresentation();
    };

    const synchronizeRouteToState = () => {
      if (!storesReady || !options?.stores) return;
      const route = routeLink();
      const key = `${route.workspaceId ?? ""}\0${route.ticketId ?? ""}`;
      if (!route.valid) {
        rejectRoute("The Factory link is malformed", key);
        return;
      }
      if (
        route.workspaceId &&
        !state.stores.some((entry) => entry.id === route.workspaceId)
      ) {
        rejectRoute("The workspace in this Factory link is not authorized", key);
        return;
      }
      if (routeDetailWork) return;
      // Navigation updates arrive after state notifications. Until the host
      // reports the requested route, the old route must not reopen a viewer
      // that the user just closed (or replace a newly selected ticket).
      if (pendingStateRouteKey) {
        if (key !== pendingStateRouteKey) return;
        pendingStateRouteKey = null;
      }
      if (key === routeAppliedKey) {
        routeHydrated = true;
        return;
      }
      const previousKey = routeAppliedKey;
      routeAppliedKey = key;
      const apply = () => {
        if (route.workspaceId) selectRouteStore(route.workspaceId);
        if (route.ticketId && route.workspaceId) {
          routeChoice = null;
          const trackedRouteDetailWork = openTicketReference(state, client, route.ticketId)
            .then(() => undefined)
            .finally(() => {
              if (routeDetailWork !== trackedRouteDetailWork) return;
              routeDetailWork = null;
              routeHydrated = true;
              publishPresentation();
            });
          routeDetailWork = trackedRouteDetailWork;
        } else if (route.ticketId) {
          closeFactoryCardDetails(state);
          routeHydrated = true;
          resolveChoice(route.ticketId);
        } else {
          closeFactoryCardDetails(state);
          routeChoice = null;
          routeHydrated = true;
        }
        publishPresentation();
      };
      if (state.detailCardId && state.detailCardId !== route.ticketId) {
        const accepted = requestFactoryDetailTransition(
          state,
          apply,
          publishPresentation,
          () => {
            routeAppliedKey = previousKey;
            restoreCurrentRoute();
          },
        );
        if (!accepted) routeAppliedKey = previousKey;
        return;
      }
      apply();
    };

    const synchronizeStateToRoute = () => {
      if (!routeHydrated || !storesReady || routeDetailWork) return;
      const detailId = state.detailCardId;
      const workspaceId = detailId
        ? workspaceForId(detailId, state.workspaceId, state.stores)
        : state.workspaceId && !isAllStoresWorkspace(state.workspaceId)
          ? state.workspaceId
          : undefined;
      const ticketId = detailId
        ? localStoreId(detailId, state.workspaceId, state.stores)
        : undefined;
      const route = routeLink();
      if (
        !route.valid ||
        (route.workspaceId &&
          !state.stores.some((entry) => entry.id === route.workspaceId))
      ) return;
      const nextKey = `${workspaceId ?? ""}\0${ticketId ?? ""}`;
      if (route.workspaceId === workspaceId && route.ticketId === ticketId) {
        if (pendingStateRouteKey === nextKey) pendingStateRouteKey = null;
        return;
      }
      if (pendingStateRouteKey === nextKey) return;
      pendingStateRouteKey = nextKey;
      routeAppliedKey = nextKey;
      host.navigation.openPage(factoryPageTarget(context.props.boardId, {
        ...(workspaceId ? { workspaceId } : {}),
        ...(ticketId ? { ticketId } : {}),
      }));
    };
    const publishPresentation = () => {
      if (disposed || queued) {
        return;
      }
      queued = true;
      queueMicrotask(() => {
        queued = false;
        if (!disposed) {
          update();
        }
      });
    };
    const initializeStartupPreflight = (refresh = false): Promise<boolean> => {
      const workspaceId = state.workspaceId;
      if (options?.stores && !workspaceId) {
        if (storesReady && state.stores.length === 0) showMissingWorkspaceSetup();
        return Promise.resolve(false);
      }
      if (!options?.startupPreflight) {
        state.startupPreflightStatus = "ready";
        return Promise.resolve(true);
      }
      if (!connected || !storesReady || !workspaceId) return Promise.resolve(false);
      if (!refresh && state.startupPreflightStatus === "ready") return Promise.resolve(true);
      if (!refresh && state.startupPreflightStatus === "failed") return Promise.resolve(false);
      if (startupPreflightLoad) return startupPreflightLoad;
      const preserveLoadedBoard = refresh && state.loaded;
      if (!preserveLoadedBoard) {
        state.startupPreflightStatus = "checking";
        state.startupPreflightError = undefined;
        state.startupPreflightHelpUrl = undefined;
      }
      publishPresentation();
      const workspaceIds = isAllStoresWorkspace(workspaceId)
        ? state.stores.map((store) => store.id)
        : [workspaceId];
      const load = (async () => {
        let last: FactoryStartupPreflightResult | undefined;
        for (const id of workspaceIds) {
          if (!id) continue;
          last = await options.startupPreflight!.check(id, refresh);
          if (!last.ok) break;
        }
        if (!last) {
          throw new Error("No Factory workspace is configured");
        }
        return last;
      })()
        .then((result) => {
          if (disposed || state.workspaceId !== workspaceId) return false;
          if (result.ok) {
            state.startupPreflightStatus = "ready";
            return true;
          }
          if (preserveLoadedBoard) {
            state.error = result.error.message;
            state.lastRefreshError = result.error.message;
          } else {
            state.startupPreflightStatus = "failed";
            state.startupPreflightError = result.error.message;
            if (result.error.helpUrl) {
              try {
                const parsed = new URL(result.error.helpUrl);
                if (parsed.protocol === "https:") state.startupPreflightHelpUrl = parsed.href;
              } catch {
                // Never render an invalid or untrusted installation URL.
              }
            }
          }
          return false;
        })
        .catch((error: unknown) => {
          if (!disposed && state.workspaceId === workspaceId) {
            const message = formatUiError(error);
            if (preserveLoadedBoard) {
              state.error = message;
              state.lastRefreshError = message;
            } else {
              state.startupPreflightStatus = "failed";
              state.startupPreflightError = message;
            }
          }
          return false;
        })
        .finally(() => {
          if (startupPreflightLoad === load) startupPreflightLoad = null;
          if (!disposed) publishPresentation();
        });
      startupPreflightLoad = load;
      return load;
    };
    const sessionResolver = createFactorySessionResolver(host, publishPresentation);
    const sessionRoster = createFactorySessionRoster(host, publishPresentation);
    const stop = () => {
      // A paused page no longer owns shared loads started by session actions.
      if (!refreshActive) {
        return;
      }
      refreshActive = false;
      stopFactoryLiveRefresh(factory);
      resetFactoryConnectionState(factory);
    };
    const refreshMetadata = () => {
      if (disposed || !connected) {
        return Promise.resolve();
      }
      if (metadataLoad) {
        return metadataLoad;
      }
      const generation = metadataGeneration;
      const load = host.agents
        .refresh()
        .then(() => {
          if (disposed || generation !== metadataGeneration) {
            return;
          }
          metadataError = null;
          publishPresentation();
        })
        .catch((error: unknown) => {
          if (disposed || generation !== metadataGeneration) {
            return;
          }
          metadataError = formatUiError(error);
          publishPresentation();
        })
        .finally(() => {
          if (metadataLoad === load) {
            metadataLoad = null;
          }
        });
      metadataLoad = load;
      return load;
    };
    const synchronizeConnection = () => {
      const nextConnected = host.connection.connected;
      if (connected === nextConnected) {
        return;
      }
      connected = nextConnected;
      metadataGeneration += 1;
      metadataLoad = null;
      if (connected) {
        const hadNoWorkspace = Boolean(options?.stores) && storesReady && state.stores.length === 0;
        // A reconnect is a new chance to read the store list.
        if (options?.stores && storesReady) {
          storesAttempted = false;
          storesReady = false;
          storesLoading = true;
          void refreshStoreList().then((ready) => {
            if (disposed) return;
            storesReady = ready;
            storesLoading = false;
            publishPresentation();
          });
        }
        // A reconnect can be a Gateway/plugin generation change. Revalidate
        // once for this page; ordinary focus events reuse the successful state.
        // Keep the setup diagnostic while the authoritative list is being
        // re-read: clearing it here left the board blank until that read
        // settled, even though the page already knew no workspace existed.
        if (hadNoWorkspace) {
          showMissingWorkspaceSetup();
        } else {
          state.startupPreflightStatus = "idle";
          state.startupPreflightError = undefined;
          state.startupPreflightHelpUrl = undefined;
        }
        void refreshMetadata();
      } else {
        stop();
      }
    };
    const update = () => {
      synchronizeConnection();
      // With several stores the page must know which one it shows before any
      // read: no board is loaded against an implicit first store (ob-gqo.4).
      // The list needs the gateway, so a disconnected page waits for the
      // reconnect instead of surfacing a transport error.
      if (options?.stores && connected && !storesReady) {
        void initializeStores();
      }
      if (connected && storesReady) void initializeDelivery();
      if (connected && storesReady) synchronizeRouteToState();
      const agents = host.agents.rows;
      const defaultId = host.agents.defaultId;
      const defaultAgentId = defaultId ?? host.connection.assistantAgentId;
      const agentsList = defaultId === null ? null : { defaultId, agents: [...agents] };
      const boardId =
        context.props.boardId || context.props.boardFilter || FACTORY_ALL_BOARDS_FILTER;
      const scope = host.agents.scopeId;
      if (observedScope !== scope) {
        observedScope = scope;
        state.agentFilter = "all";
        reconcileCardOverlays(state, (card) => matchesAgentScope(card, defaultAgentId, scope));
      }
      if (state.boardFilter !== boardId) {
        if (state.boards.find((board) => board.id === state.boardFilter)?.kind === "sessions") {
          state.loaded = false;
          state.loadAttempted = false;
        }
        state.boardFilter = boardId;
        reconcileCardOverlays(state, (card) => matchesBoardFilter(card, boardId));
        viewPersistence.synchronizeEpicCollapse();
      }
      if (
        context.presented &&
        boardId !== FACTORY_ALL_BOARDS_FILTER &&
        factory.boardsReady &&
        !state.boards.some((board) => board.id === boardId)
      ) {
        if (redirectedBoard !== boardId) {
          redirectedBoard = boardId;
          host.navigation.openPage(factoryPageTarget(), {
            replace: true,
            preserveSearch: true,
          });
        }
      } else {
        redirectedBoard = "";
      }
      const selectedBoard =
        boardId === FACTORY_ALL_BOARDS_FILTER
          ? null
          : state.boards.find((board) => board.id === boardId);
      if (
        connected &&
        context.presented &&
        storesReady &&
        state.startupPreflightStatus === "idle"
      ) {
        void initializeStartupPreflight();
      }
      if (
        connected &&
        context.presented &&
        storesReady &&
        state.startupPreflightStatus === "ready"
      ) {
        refreshActive = true;
        const force = configureFactoryLiveRefresh({
          host: factory,
          client,
          pollIntervalMs: options?.snapshotPollIntervalMs,
          shouldDefer: () => Boolean(boardDraft),
        });
        void loadFactory({
          host: factory,
          client,
          force,
          refreshDiagnostics: host.connection.canWrite,
        });
        resumeFactoryLiveRefresh(factory);
      } else {
        stop();
      }
      const detailCard = getVisibleDetailCard(state);
      // factory: board automations are pruned; Factory has no automation jobs.
      const focusedCard = state.draftOpen
        ? state.cards.find((card) => card.id === state.editingCardId)
        : getVisibleDetailCard(state);
      sessionResolver.sync(
        focusedCard ? factoryCardSessionKey(focusedCard) : undefined,
        connected && context.presented,
        focusedCard && state.workspaceId
          ? (() => {
              const workspaceId = workspaceForId(focusedCard.id, state.workspaceId, state.stores);
              return workspaceId
                ? {
                    workspaceId,
                    ticketId: localStoreId(focusedCard.id, state.workspaceId, state.stores),
                  }
                : undefined;
            })()
          : undefined,
      );
      sessionRoster.sync(connected && context.presented);
      const sessionResolution = sessionResolver.resolution;
      const sessionError =
        sessionResolution && sessionResolution.status !== "resolved"
          ? sessionResolution.error
          : undefined;
      const pageError = [metadataError, sessionError, storeError].filter(Boolean).join("\n") || undefined;
      const candidates =
        sessionResolution?.status === "resolved"
          ? [sessionResolution.session]
          : (sessionResolution?.candidates ?? []);
      const sessions = [
        ...[...sessionRoster.rows, ...candidates, ...host.sessions.rows]
          .reduce((merged, session) => {
            // The application roster carries live run activity. Apply it last,
            // but preserve ticket extensions supplied only by the broader read.
            merged.set(session.key, { ...merged.get(session.key), ...session });
            return merged;
          }, new Map<string, GatewaySessionRow>())
          .values(),
      ];
      const onNewBoard = () => {
        boardDraft = createNewBoardDraft();
        publishPresentation();
      };
      const onBoardChange = (boardFilter: string) =>
        host.navigation.openPage(factoryPageTarget(boardFilter, {
          ...(state.workspaceId && !isAllStoresWorkspace(state.workspaceId)
            ? { workspaceId: state.workspaceId }
            : {}),
          ...(state.detailCardId ? {
            ticketId: localStoreId(state.detailCardId, state.workspaceId, state.stores),
          } : {}),
        }), { replace: true, preserveSearch: true });
      const factoryProps: FactoryProps & { onRefresh: () => Promise<boolean> } = {
        pageError,
        overlayOpen: Boolean(boardDraft || deliveryOpen),
        presented: context.presented,
        host: factory,
        client: connected ? client : null,
        connected,
        canWrite: advertisedCanWrite,
        canRepairAssignees: advertisedCanRepairAssignees === true,
        openAfterStart: options?.openAfterStart !== false,
        ...(advertisedCanCreate === undefined ? {} : { canCreate: advertisedCanCreate }),
        ...(promptActionsFor(state.stores, state.workspaceId, options?.promptActions).length
          ? {
              promptActions: promptActionsFor(
                state.stores,
                state.workspaceId,
                options?.promptActions,
              ),
            }
          : {}),
        ...(options?.scheduler ? { scheduler: options.scheduler } : {}),
        ...(options?.sessionGroup ? { sessionGroup: options.sessionGroup } : {}),
        ...(options?.deliveryCapabilities
          ? { deliveryCapabilities: options.deliveryCapabilities }
          : {}),
        ...(options?.discoveryCandidates
          ? { discoveryCandidates: options.discoveryCandidates }
          : {}),
        ...(options?.sessionWorktree ? { sessionWorktree: options.sessionWorktree } : {}),
        requestGateway,
        onStoreAdoptionChanged: async () => {
          await refreshStoreList();
        },
        canGrant: host.connection.canGrant,
        canModelOverride: host.connection.canAdmin,
        agentsList,
        defaultAgentId,
        sessions,
        sessionResolution,
        workspaceId: state.workspaceId ?? null,
        // ticket: the assignee control filters this board. It never touches the
        // Gateway agent scope, which is a different application context
        // (ob-tj6.9 hid the scoped control; ob-9tz adds the ticket-local one).
        showAgentFilter: true,
        onOpenSession: host.sessions.open,
        settingsHref: factorySettingsHref(host),
        canBootstrap: Boolean(options?.storeBootstrap && host.connection.canAdmin),
        ...(options?.storeBootstrap ? { onBootstrap: bootstrapStore } : {}),
        onOpenDashboardSettings: (returnFocusTarget) => {
          dashboardSettingsReturnFocusTarget = returnFocusTarget;
          deliveryOpen = true;
          void loadDashboardSettings();
          publishPresentation();
        },
        onRefresh: async () => {
          if (state.refreshing || state.loading) return false;
          state.refreshing = true;
          factory.notify();
          try {
            if (options?.stores && !storesReady) {
              // An explicit refresh retries a store list that failed at mount.
              storesAttempted = false;
              await initializeStores();
            }
            if (!storesReady) return false;
            if (!(await refreshStoreList())) return false;
            const ready = await initializeStartupPreflight(true);
            if (!ready) return false;
            void refreshMetadata();
            sessionResolver.refresh();
            return await refreshFactory({
              host: factory,
              client: connected ? client : null,
              source: "manual",
              refreshDiagnostics: host.connection.canWrite,
            });
          } finally {
            state.refreshing = false;
            factory.notify();
          }
        },
        onBoardFilterChange: onBoardChange,
        onNewBoard,
        ...(options?.stores && state.stores.length > 1
          ? {
              stores: state.stores,
              onStoreChange: switchStore,
            }
          : {}),
        // Column layout and filters are store state: notifying it is what lets
        // the saved view see them. Publishing alone only re-rendered the page,
        // so a manual collapse was never written (ob-3i5.30).
        onRequestUpdate: () => {
          factory.notify();
          synchronizeStateToRoute();
          publishPresentation();
        },
      };
      state.agentFilter = normalizeActiveAgentFilter(
        buildAgentFilterOptions(agentsList, state.cards),
        state.agentFilter,
      );
      reconcileSelectionScope(factoryProps);
      setPresentation({
        factoryProps,
        selectedBoard,
        boards: state.boards,
        boardDraft,
        deliveryState,
        deliveryError,
        deliveryRetrying,
        deliveryOpen,
        routeChoice,
        settingsState,
        settingsError,
        revision: ++revision,
      });
    };
    function loadDashboardSettings() {
      const source = options?.dashboardSettings;
      if (!source) return;
      settingsError = null;
      settingsLoad = source
        .read()
        .then((next) => {
          if (disposed) return;
          settingsState = next;
          settingsError = null;
        })
        .catch((error) => {
          if (disposed) return;
          settingsState = undefined;
          settingsError = formatUiError(error);
        })
        .finally(() => {
          settingsLoad = null;
          publishPresentation();
        });
    }
    function closeDashboardSettings() {
      deliveryOpen = false;
      publishPresentation();
      // Wait for the DOM update to remove hidden and inert before focusing.
      const target = dashboardSettingsReturnFocusTarget;
      requestAnimationFrame(() => {
        if (!deliveryOpen && target?.isConnected) target.focus();
      });
    }
    function PageHeading() {
      const board = () => presentation()?.selectedBoard;
      return (
        <div
          class="factory-heading__identity"
          tabindex="-1"
          ref={(element) => {
            heading = element;
          }}
        >
          <div class="page-title factory-page-title">
            <Show when={board()}>
              {(selected) => (
                <FactoryBoardGlyph board={selected()} class="factory-board-glyph--header" />
              )}
            </Show>
            <span>
              {board()
                ? factoryBoardName(board()!)
                : presentation()?.selectedBoard === null
                  ? t("factory.allBoards")
                  : "Factory"}
            </span>
            <Show when={board() && presentation()?.factoryProps.canWrite}>
              <button
                class="btn btn--icon factory-board-edit"
                type="button"
                aria-label={t("factory.editBoard")}
                title={t("factory.editBoard")}
                onClick={() => {
                  const selected = board();
                  if (!selected) {
                    return;
                  }
                  boardDraft = createBoardDraft(selected);
                  publishPresentation();
                }}
              >
                {icons.penLine}
              </button>
            </Show>
          </div>
          {/* factory: board automations are pruned; Factory has no automation jobs. */}
        </div>
      );
    }
    function Page() {
      const liveClient = () => {
        void presentation()?.revision;
        return host.connection.connected ? client : null;
      };
      const canWrite = () => {
        void presentation()?.revision;
        return (
          !disposed &&
          !context.signal.aborted &&
          host.connection.connected &&
          host.connection.canWrite
        );
      };
      return (
        <Show when={presentation()}>
          {(current) => (
            <>
              {/* factory: the Sessions board is pruned; Factory has no session boards.
                  Settings replace the board visually while it stays mounted, so
                  scroll position, filters and loaded cards survive the round trip. */}
              <div
                class="factory-board-host"
                hidden={current().deliveryOpen}
                inert={current().deliveryOpen}
              >
                <Show when={current().routeChoice}>
                  {(choice) => (
                    <section class="factory-route-choice" aria-label="Choose a Factory workspace">
                      <strong>Choose a workspace for {choice().ticketId}</strong>
                      <div>
                        <For each={choice().matches}>
                          {(match) => (
                            <button
                              type="button"
                              class="btn"
                              onClick={() => {
                                host.navigation.openPage(factoryPageTarget(context.props.boardId, {
                                  workspaceId: match.workspaceId,
                                  ticketId: choice().ticketId,
                                }), { preserveSearch: true });
                              }}
                            >
                              <span>{state.stores.find((entry) => entry.id === match.workspaceId)?.name ?? match.workspaceId}</span>
                              <code>{match.workspaceId}</code>
                              <span>{match.title ?? choice().ticketId}</span>
                            </button>
                          )}
                        </For>
                      </div>
                    </section>
                  )}
                </Show>
                <FactoryView
                  {...current().factoryProps}
                  revision={current().revision}
                  heading={<PageHeading />}
                  onFocusTarget={(element) => {
                    focusTarget = element;
                  }}
                />
              </div>
              <Show when={current().deliveryOpen}>
                <DashboardSettingsPage
                  state={current().deliveryState}
                  loadError={current().deliveryError}
                  canSave={
                    current().factoryProps.canWrite === true &&
                    current().deliveryState?.canSave !== false &&
                    host.connection.connected
                  }
                  onCancel={closeDashboardSettings}
                  onSave={async (policy, expectedRevision) => {
                    if (!options?.delivery) throw new Error("Delivery setup is unavailable");
                    return options.delivery.save(policy, expectedRevision);
                  }}
                  onSaved={(saved) => {
                    deliveryState = saved;
                    deliveryError = null;
                    closeDashboardSettings();
                    void refreshFactory({ host: factory, client, source: "manual" });
                  }}
                  store={(() => {
                    const summary = state.stores?.find(
                      (item) => item.id === current().factoryProps.workspaceId,
                    );
                    if (!summary) return undefined;
                    return {
                      name: summary.name?.trim() || summary.id,
                      icon: summary.icon?.trim() || "layers",
                      ...(summary.description ? { description: summary.description } : {}),
                      columns: summary.columns ?? { hideEmpty: true, autoCollapseEmpty: false },
                      ...(summary.overrides ? { overrides: summary.overrides } : {}),
                      ...(summary.diagnostics?.length
                        ? { diagnostics: summary.diagnostics }
                        : {}),
                    };
                  })()}
                  onSaveStore={
                    options?.store ? (patch) => options.store!.save(patch) : undefined
                  }
                  onStoreSaved={(saved) => {
                    // A saved store setting reaches the mounted board without a
                    // reload, but never overrides an explicit personal choice.
                    const entry = state.stores.find((store) => store.id === state.workspaceId);
                    if (entry && saved.columns) {
                      entry.columns = saved.columns;
                      if (saved.overrides) entry.overrides = saved.overrides;
                    }
                    if (!state.emptyColumnModeTouched && saved.columns) {
                      state.emptyColumnMode = emptyColumnModeFrom(saved.columns);
                    }
                    closeDashboardSettings();
                    void refreshFactory({ host: factory, client, source: "manual" });
                  }}
                  settings={current().settingsState}
                  settingsError={current().settingsError}
                  onSaveSettings={
                    options?.dashboardSettings
                      ? (patch) => options.dashboardSettings!.update(patch)
                      : undefined
                  }
                  onSettingsSaved={(saved) => {
                    settingsState = saved;
                    settingsError = null;
                    publishPresentation();
                    void refreshFactory({ host: factory, client, source: "manual" });
                  }}
                  promptActions={promptActionsFor(
                    state.stores,
                    current().factoryProps.workspaceId,
                    options?.promptActions,
                  )}
                  agents={current().factoryProps.agentsList?.agents}
                />
              </Show>
              <Show when={current().boardDraft}>
                {(draft) => (
                  <BoardModal
                    draft={draft()}
                    revision={current().revision}
                    toastOwner={state}
                    pageError={factoryErrorMessage(state, current().factoryProps.pageError)}
                    client={liveClient()}
                    canWrite={canWrite()}
                    canDelete={advertisedCanDelete === true}
                    onDeleted={() => {
                      boardDraft = null;
                      publishPresentation();
                      void refreshFactory({
                        host: factory,
                        client,
                        source: "manual",
                      });
                      host.navigation.openPage(factoryPageTarget(), {
                        replace: true,
                        preserveSearch: true,
                      });
                    }}
                    onChange={publishPresentation}
                    onCancel={() => {
                      boardDraft = null;
                      publishPresentation();
                    }}
                    onSaved={(board) => {
                      if (disposed) {
                        return;
                      }
                      const creating = boardDraft?.create;
                      const savedNavigation = navigationGeneration;
                      boardDraft = null;
                      if (creating) {
                        invalidateFactoryLoads(factory);
                        registerBoardNavigation(board);
                        host.ui.pinNavigation(`board-${board.id}`);
                      }
                      void refreshFactory({
                        host: factory,
                        client,
                        source: "manual",
                      }).then(() => {
                        if (
                          disposed ||
                          !context.presented ||
                          savedNavigation !== navigationGeneration
                        ) {
                          return;
                        }
                        if (creating) {
                          host.navigation.openPage(factoryPageTarget(board.id), {
                            replace: true,
                            preserveSearch: true,
                          });
                        }
                      });
                      publishPresentation();
                    }}
                  />
                )}
              </Show>
            </>
          )}
        </Show>
      );
    }
    const onVisibilityChange = () => resumeFactoryLiveRefresh(factory);
    const onOnlineChange = () => resumeFactoryLiveRefresh(factory);
    const unsubscribeHost = host.subscribe(() => {
      if (disposed) {
        return;
      }
      synchronizeConnection();
      // Session rows can gain their Factory extension after the independent
      // roster's initial read (linking happens on the session after creation).
      // Host activity is the event boundary; refresh the same observer instead
      // of adding a polling source.
      void sessionRoster.refresh();
      publishPresentation();
    });
    const onFactoryStateChange = () => {
      if (disposed) return;
      viewPersistence.restore();
      viewPersistence.synchronizeEpicCollapse();
      synchronizeStateToRoute();
      publishPresentation();
      viewPersistence.scheduleSave();
    };
    const unsubscribeState = factory.subscribe(onFactoryStateChange);
    const unsubscribeEvents = host.onEvent(FACTORY_CHANGED_EVENT, (payload) => {
      if (!disposed && connected && context.presented) {
        handleFactoryChanged(factory, payload);
      }
    });
    const unsubscribeSnapshotEvents =
      options?.requestTransport?.subscribeSnapshotChanges?.(() => {
        if (!disposed && connected && context.presented) queueFactoryLiveRefresh(factory);
      }) ?? (() => undefined);
    const stopVisibility = listen(document, "visibilitychange", onVisibilityChange);
    const stopOnline = listen(window, "online", onOnlineChange);
    const stopOffline = listen(window, "offline", onOnlineChange);
    update();
    const disposeRoot = render(() => <Page />, container);
    return {
      focus() {
        if (!disposed && context.presented) {
          (focusTarget?.isConnected ? focusTarget : heading)?.focus();
        }
      },
      update(next) {
        if (
          context.presented !== next.presented ||
          context.props.boardId !== next.props.boardId ||
          context.props.boardFilter !== next.props.boardFilter ||
          routeLink().workspaceId !== (next.props as { workspaceId?: unknown }).workspaceId ||
          routeLink().ticketId !== (next.props as { ticketId?: unknown }).ticketId
        ) {
          navigationGeneration += 1;
        }
        context = next;
        publishPresentation();
      },
      dispose() {
        disposed = true;
        metadataGeneration += 1;
        // A pending debounced save would otherwise write this page's state
        // after the next page has read its own saved view (ob-gqo.4).
        viewPersistence.dispose();
        unsubscribeHost();
        unsubscribeState();
        unsubscribeEvents();
        unsubscribeSnapshotEvents();
        sessionResolver.dispose();
        sessionRoster.dispose();
        stopVisibility();
        stopOnline();
        stopOffline();
        stop();
        disposeRoot();
      },
    };
  };
}
