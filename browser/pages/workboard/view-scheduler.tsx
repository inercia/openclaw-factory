/** @jsxImportSource @solidjs/web */
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import { icons } from "../../components/icons.tsx";
import { Dialog } from "../../components/host-components.tsx";
import { FactoryToast } from "../../components/toast.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { ExecutorClient } from "../../lib/factory/scheduler-executor.ts";
import {
  readFreshSchedulerAutomation,
  schedulerAutomationFromStatus,
  type SchedulerAutomationLookup,
} from "../../lib/factory/scheduler-automation.ts";
import { describeLastScan } from "../../lib/factory/scheduler-scan-summary.ts";
import { createLaunchGate } from "../../lib/factory/scheduler-gate.ts";
import { createNextAction } from "../../lib/factory/scheduler-next.ts";
import { createSchedulerNotifications } from "../../lib/factory/scheduler-notifications.ts";
import { createSchedulerRecoveryController } from "../../lib/factory/scheduler-recovery.ts";
import {
  LAUNCH_CONSISTENCY_WINDOW_MS,
  type LaunchReservation,
  type TrackedTicket,
} from "../../lib/factory/scheduler-lifecycle.ts";
import type { PassCard } from "../../lib/factory/scheduler-pass.ts";
import {
  pauseScheduler,
  readSchedulerStatus,
  schedulerHasNoEligibleTickets,
  schedulerIsRunning,
  startScheduler,
  type SchedulerReconcilerPlanView,
  type SchedulerServiceStatus,
} from "../../lib/factory/scheduler-service-client.ts";
import { readLinkedSessions } from "../../lib/factory/session-link.ts";
import type { SessionLinkIndex } from "../../lib/factory/scheduler-discovery.ts";
import { getFactoryState, notifyFactory } from "../../lib/workboard/runtime.ts";
import { isAllStoresWorkspace } from "../../lib/store-identity.ts";
import { FACTORY_ALL_BOARDS_FILTER } from "../../lib/workboard/board-filter.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import { factoryPopoverRef } from "./view-popover.ts";
import type { FactoryProps } from "./view-helpers.tsx";
import type { SchedulerNotificationFeed } from "./scheduler-notification-feed.ts";

export interface SchedulerCapability {
  readonly enabled: boolean;
  readonly capacity: number;
  readonly pollIntervalMs: number;
  readonly noCheckout?: { readonly maxConcurrent: number };
}

const RUN_MENU_ID = "factory-run-menu";
const PROJECTION_TOOLTIP_ID = "factory-scheduler-projection-tooltip";
/** How often a tab re-reads the authoritative state a change may have moved. */
const STATUS_POLL_MS = 5_000;
const FOCUS_REFRESH_DEBOUNCE_MS = 100;

type ProjectionState = "matched" | "syncing" | "attention";

interface ProjectionDiagnostic {
  readonly state: ProjectionState;
  readonly summary: string;
}

/**
 * ticket: the board's Run menu (ob-3i5.63) over the Gateway-owned scheduler
 * (ob-3i5.90.1).
 *
 * Run opens a menu instead of acting. Next is a page-side one-shot: it runs the
 * shared ticket-driven pass with a single launch slot, so it needs its own
 * ownership token and reservations and never starts a timer. Automatic is not a
 * page loop any more: start and pause are requests to the Gateway-owned
 * service, and every tab renders the state that service reports. Blocked or
 * waiting intent is running intent — the service keeps asking, and the exact
 * reason stays visible instead of looking stopped.
 */
export function SchedulerControl(props: {
  factory: FactoryProps;
  scheduler?: SchedulerCapability;
  /** Where confirmed launches are announced; the page owns the presentation. */
  notifications: SchedulerNotificationFeed;
}) {
  const state = () => getFactoryState(props.factory.host);
  const [service, setService] = createSignal<SchedulerServiceStatus | null>(null);
  const [serviceError, setServiceError] = createSignal<string | null>(null);
  const [automation, setAutomation] = createSignal<SchedulerAutomationLookup | null>(null);
  const [automationError, setAutomationError] = createSignal<string | null>(null);
  const [automationIncident, setAutomationIncident] = createSignal(0);
  const [pendingAutomatic, setPendingAutomatic] = createSignal(false);
  const [pendingNext, setPendingNext] = createSignal(false);
  const [message, setMessage] = createSignal<string | null>(null);
  const [recoveryDialog, setRecoveryDialog] = createSignal<string | null>(null);
  const [recoveryError, setRecoveryError] = createSignal<string | null>(null);
  const [confirmingApprovals, setConfirmingApprovals] = createSignal(false);
  const [confirmationError, setConfirmationError] = createSignal<string | null>(null);
  let trigger: HTMLButtonElement | undefined;
  let tooltip: HTMLElement | undefined;
  let panel: HTMLElement | undefined;
  let automationReadRevision = 0;
  let automationFailureActive = false;
  let automationUnreadableObservations = 0;
  /** Only the newest status read may publish, including its automation state. */
  let serviceReadRevision = 0;
  const recoveryController = createSchedulerRecoveryController(() => state().workspaceId);

  const consumeNotifications = createSchedulerNotifications();

  // Only the page-owned Next action keeps ownership state. Automatic state
  // lives in the service and is read back, never mirrored here.
  const tracked = new Map<string, TrackedTicket>();
  const reservations = new Map<string, LaunchReservation>();
  const nextToken = `next:${Date.now()}`;
  const launchGate = createLaunchGate();

  // The executor speaks the Gateway surface directly: the transport maps ported
  // aliases, and these are not aliases.
  const request = (method: string, params?: unknown) =>
    props.factory.requestGateway
      ? props.factory.requestGateway(method, params)
      : Promise.reject(new Error(t("factory.schedulerOffline")));
  const canLaunch = () =>
    typeof props.factory.requestGateway === "function" &&
    !isAllStoresWorkspace(state().workspaceId);
  const automaticAvailable = () => props.scheduler?.enabled === true && canLaunch();
  const running = createMemo(() => schedulerIsRunning(service()));
  const noEligibleTickets = createMemo(() => schedulerHasNoEligibleTickets(service()));

  const titles = () => new Map(state().cards.map((card) => [card.id, card.title]));
  /**
   * The native ticket metadata, including keys the vendored card contract does
   * not type yet. The adapter and the normalizer carry them at runtime; reading
   * them through this structural view keeps the scheduler on the same row the
   * manual Start uses instead of inventing a second source.
   */
  const ticketMetaOf = (card: FactoryCard) =>
    card.metadata?.tickets as
      | (Record<string, unknown> & {
          readonly type?: string;
          readonly boardId?: string;
          readonly parentId?: string;
          readonly schedulerToken?: string;
          readonly sessionKey?: string;
          readonly worktree?: string;
          readonly worktreeBranch?: string;
          readonly repository?: string;
          readonly worktreeMode?: "managed" | "none";
          readonly worktreeBaseRef?: string;
          readonly worktreeName?: string;
          readonly workdir?: string;
          readonly manualOnly?: boolean;
          readonly integrationOverride?: "merge" | "pull_request" | "none";
          readonly integrationChoiceError?: string;
          readonly requirementError?: string;
          readonly closedAt?: number;
          readonly dependencies?: readonly { type: string; issueId: string; dependsOnId: string }[];
        })
      | undefined;

  const cards = (): PassCard[] =>
    state().cards.map((card) => {
      const meta = ticketMetaOf(card);
      const delivery = card.metadata?.delivery as PassCard["delivery"] | undefined;
      return {
        id: card.id,
        title: card.title,
        status: card.status,
        createdAt: card.createdAt,
        ...(meta?.closedAt !== undefined ? { closedAt: meta.closedAt } : {}),
        ...(meta?.dependencies ? { dependencies: meta.dependencies } : {}),
        ...(card.agentId ? { agentId: card.agentId } : {}),
        ...(card.priorityValue !== undefined ? { priorityValue: card.priorityValue } : {}),
        ...(meta?.type ? { type: meta.type } : {}),
        ...(meta?.boardId ? { boardId: meta.boardId } : {}),
        ...(meta?.parentId ? { parentId: meta.parentId } : {}),
        ...(meta?.schedulerToken ? { schedulerToken: meta.schedulerToken } : {}),
        ...(meta?.sessionKey ? { sessionKey: meta.sessionKey } : {}),
        ...(meta?.worktree ? { worktree: meta.worktree } : {}),
        ...(meta?.worktreeBranch ? { worktreeBranch: meta.worktreeBranch } : {}),
        ...(meta?.repository ? { repository: meta.repository } : {}),
        ...(meta?.worktreeMode ? { worktreeMode: meta.worktreeMode } : {}),
        ...(meta?.worktreeBaseRef ? { worktreeBaseRef: meta.worktreeBaseRef } : {}),
        ...(meta?.worktreeName ? { worktreeName: meta.worktreeName } : {}),
        ...(meta?.workdir ? { workdir: meta.workdir } : {}),
        ...(meta?.manualOnly === true ? { manualOnly: true } : {}),
        ...(meta?.integrationOverride ? { integrationOverride: meta.integrationOverride } : {}),
        ...(meta?.integrationChoiceError ? { integrationChoiceError: meta.integrationChoiceError } : {}),
        ...(meta?.requirementError ? { requirementError: meta.requirementError } : {}),
        ...(delivery ? { delivery } : {}),
        hasCodeEvidence: Boolean(
          delivery?.repositoryId || delivery?.repositoryRoot || delivery?.worktreePath ||
          delivery?.implementationSha || delivery?.headSha || delivery?.publication ||
          delivery?.integration
        ),
      };
    });

  const readLinks = async (): Promise<SessionLinkIndex | undefined> => {
    try {
      return await readLinkedSessions({ request });
    } catch {
      // A listing that fails leaves the link state unknown: the pass keeps
      // running with ticket metadata only, and never assumes a ticket is free.
      return undefined;
    }
  };

  /**
   * `freshAutomation` is set only by the focus/presentation refresh: the cached
   * projection can be a minute old, so that path asks for a fresh read. The
   * five-second interval keeps the cached status.
   */
  const refreshService = async (freshAutomation = false): Promise<void> => {
    if (!automaticAvailable()) {
      // Invalidate any read still in flight: the capability is gone.
      serviceReadRevision += 1;
      setService(null);
      setServiceError(null);
      return;
    }
    const workspaceId = state().workspaceId;
    if (!workspaceId) {
      serviceReadRevision += 1;
      setService(null);
      return;
    }
    // A focus refresh may overtake an interval read. Only the newest request,
    // for the current workspace, may publish its answer.
    const revision = ++serviceReadRevision;
    try {
      const next = await readSchedulerStatus(request, workspaceId);
      if (revision !== serviceReadRevision || state().workspaceId !== workspaceId) return;
      setService(next);
      const parked = next.parked?.length ? next.parked : undefined;
      if (JSON.stringify(state().schedulerParked) !== JSON.stringify(parked)) {
        state().schedulerParked = parked;
        notifyFactory(props.factory.host);
      }
      const recovery = new Map(next.recoverySummaries.map((entry) => [entry.ticketId, entry]));
      const previousRecovery = state().schedulerRecovery;
      if (JSON.stringify([...(previousRecovery?.entries() ?? [])]) !== JSON.stringify([...recovery.entries()])) {
        state().schedulerRecovery = recovery;
        notifyFactory(props.factory.host);
      }
      applyAutomation(schedulerAutomationFromStatus({ scheduler: next }));
      setServiceError(next.state === "error" ? t("factory.runMenuSchedulerError") : null);
      if (freshAutomation) void refreshFreshAutomation(workspaceId);
      props.notifications.consumeReceipts(
        workspaceId,
        next.launchReceipts,
        next.launchReceiptCursor,
      );
    } catch (error) {
      if (revision !== serviceReadRevision || state().workspaceId !== workspaceId) return;
      if (state().schedulerRecovery) {
        state().schedulerRecovery = undefined;
        notifyFactory(props.factory.host);
      }
      // Keep the last known automation state: a failed read is not evidence
      // that the automation recovered.
      setServiceError(t("factory.runMenuSchedulerUnavailable"));
    }
  };

  const automationWarning = (lookup: SchedulerAutomationLookup): string => {
    if (lookup.health === "missing") return t("factory.schedulerAutomationMissingTitle");
    if (lookup.health === "disabled") return t("factory.schedulerAutomationDisabledTitle");
    if (lookup.reason === "run-failed") return t("factory.schedulerAutomationRunFailedTitle");
    if (lookup.reason === "auto-disabled") return t("factory.schedulerAutomationAutoDisabledTitle");
    if (lookup.reason === "stalled") return t("factory.schedulerAutomationStalledTitle");
    if (lookup.reason === "inconsistent") return t("factory.schedulerAutomationInconsistentTitle");
    if (lookup.reason === "service-unavailable") return t("factory.schedulerAutomationUnavailableTitle");
    if (lookup.reason === "workspace-mismatch") return t("factory.schedulerAutomationWorkspaceTitle");
    return t("factory.schedulerAutomationUnknownTitle");
  };

  const automationToast = (lookup: SchedulerAutomationLookup): string => {
    if (lookup.health === "missing") return t("factory.schedulerAutomationMissingToast");
    if (lookup.health === "disabled") return t("factory.schedulerAutomationDisabledToast");
    if (lookup.reason === "run-failed") return t("factory.schedulerAutomationRunFailedToast");
    if (lookup.reason === "auto-disabled") return t("factory.schedulerAutomationAutoDisabledToast");
    if (lookup.reason === "stalled") return t("factory.schedulerAutomationStalledToast");
    if (lookup.reason === "inconsistent") return t("factory.schedulerAutomationInconsistentToast");
    if (lookup.reason === "service-unavailable") return t("factory.schedulerAutomationUnavailableToast");
    if (lookup.reason === "workspace-mismatch") return t("factory.schedulerAutomationWorkspaceToast");
    return t("factory.schedulerAutomationUnknownToast");
  };

  const applyAutomation = (lookup: SchedulerAutomationLookup) => {
    const previous = automation();
    // The automation service can expose partial timing data while a command
    // run is in flight. Keep a previously established observation until the
    // next readable result rather than flashing a warning for that gap.
    if (lookup.health === "unknown" && lookup.reason === "unreadable") {
      automationUnreadableObservations += 1;
      if (previous && automationUnreadableObservations < 2) return;
    } else {
      automationUnreadableObservations = 0;
    }
    setAutomation(lookup);
    if (lookup.health === "healthy") {
      automationFailureActive = false;
      setAutomationError(null);
      return;
    }
    if (!automationFailureActive) {
      automationFailureActive = true;
      setAutomationIncident((value) => value + 1);
      setAutomationError(automationToast(lookup));
    }
  };

  const offerSchedulerRecovery = (lookup: SchedulerAutomationLookup, workspaceId: string) => {
    if (state().workspaceId !== workspaceId) return;
    const observation = recoveryController.observe(service(), lookup);
    if (observation.recovered) {
      setRecoveryDialog(null);
      setRecoveryError(null);
      return;
    }
    if (!observation.prompt || recoveryDialog()) return;
    setRecoveryError(null);
    setRecoveryDialog(observation.cause);
  };

  /**
   * Focus/presentation only. A failed read returns null here, so the last known
   * automation state and its warning stay instead of reporting healthy.
   */
  const refreshFreshAutomation = async (workspaceId: string): Promise<void> => {
    const revision = ++automationReadRevision;
    const lookup = await readFreshSchedulerAutomation(request, workspaceId);
    if (!lookup) return;
    if (revision !== automationReadRevision || state().workspaceId !== workspaceId) return;
    applyAutomation(lookup);
    offerSchedulerRecovery(lookup, workspaceId);
  };

  const refreshState = (freshAutomation = false) => {
    void refreshService(freshAutomation);
  };

  let focusRefreshTimer: ReturnType<typeof setTimeout> | undefined;
  const refreshAfterFocus = () => {
    // The lazy page keeps this component mounted while another Control UI page
    // is shown, so a window or visibility event is not a board focus.
    if (props.factory.presented !== true) return;
    if (document.visibilityState !== "visible") return;
    if (focusRefreshTimer !== undefined) clearTimeout(focusRefreshTimer);
    focusRefreshTimer = setTimeout(() => {
      focusRefreshTimer = undefined;
      refreshState(true);
    }, FOCUS_REFRESH_DEBOUNCE_MS);
  };

  createEffect(
    () => ({ workspaceId: state().workspaceId, available: automaticAvailable() }),
    (watched) => {
      // Re-read when the workspace changes or the capability appears. The status
      // itself is polled below, so a change from another tab arrives without a
      // reload.
      if (!watched.workspaceId || !watched.available) {
        setService(null);
        if (state().schedulerParked) {
          state().schedulerParked = undefined;
          notifyFactory(props.factory.host);
        }
        if (state().schedulerRecovery) {
          state().schedulerRecovery = undefined;
          notifyFactory(props.factory.host);
        }
        setServiceError(null);
        setAutomation(null);
        automationFailureActive = false;
        automationUnreadableObservations = 0;
        setAutomationError(null);
        setRecoveryDialog(null);
        setRecoveryError(null);
        recoveryController.reset();
        return;
      }
      // A hidden board does not read; the presentation edge below does it once.
      if (untrack(() => props.factory.presented) !== true) return;
      // Opening is a health boundary too. A fresh check keeps a stale cached
      // automation projection from producing a false recovery prompt.
      refreshState(true);
    },
  );

  // Returning from another Control UI page leaves the document visible, so the
  // presentation edge is the only signal that the board gained focus.
  let presentedBefore = props.factory.presented === true;
  createEffect(
    () => props.factory.presented === true,
    (presented) => {
      const wasPresented = presentedBefore;
      presentedBefore = presented;
      if (presented && !wasPresented) refreshAfterFocus();
    },
  );

  // A tab that was hidden or offline re-reads on wake. Focus events are
  // debounced because browsers may emit focus, visibility and online together.
  // A board that is not presented never polls.
  const poll = () => {
    if (props.factory.presented !== true) return;
    if (document.visibilityState !== "visible") return;
    refreshState();
  };
  const timer = setInterval(poll, STATUS_POLL_MS);
  document.addEventListener("visibilitychange", refreshAfterFocus);
  window.addEventListener("focus", refreshAfterFocus);
  window.addEventListener("online", refreshAfterFocus);
  onCleanup(() => {
    clearInterval(timer);
    if (focusRefreshTimer !== undefined) clearTimeout(focusRefreshTimer);
    document.removeEventListener("visibilitychange", refreshAfterFocus);
    window.removeEventListener("focus", refreshAfterFocus);
    window.removeEventListener("online", refreshAfterFocus);
  });

  const nextAction = createNextAction({
    client: { request } as ExecutorClient,
    workspaceId: () => state().workspaceId,
    capacity: () => props.scheduler?.capacity ?? 1,
    noCheckoutMaxConcurrent: () => props.scheduler?.noCheckout?.maxConcurrent,
    boardFilter: () => state().boardFilter,
    cards,
    readyIds: () => state().readyIds,
    readyError: () => state().readyError,
    tracked,
    reservations,
    token: nextToken,
    group: () => props.factory.sessionGroup,
    // The same plan the manual Start resolves: the operator policy plus a
    // verifier for a checkout the ticket records.
    workspace: () => {
      const workspaceId = state().workspaceId;
      if (!workspaceId) return undefined;
      return {
        policy: props.factory.sessionWorktree ?? { mode: "off" },
        sourceRoot: async () => {
          const payload = await request("factory.viewer.worktrees.source", { workspaceId });
          const cwd = (payload as { cwd?: unknown }).cwd;
          if (typeof cwd !== "string" || !cwd) throw new Error("Managed worktree source repository unavailable");
          return cwd;
        },
        inspect: async (path, branch) => {
          const payload = await request("factory.viewer.worktrees.inspect", {
            workspaceId,
            worktree: path,
            ...(branch ? { branch } : {}),
          });
          return payload as {
            readonly ok: boolean;
            readonly reason?: string;
            readonly detail?: string;
            readonly branch?: string;
            readonly currentBranch?: string;
          };
        },
      };
    },
    automaticRunning: running,
    gate: launchGate,
    knownAgentIds: () => props.factory.agentsList?.agents.map((agent) => agent.id) ?? null,
    links: readLinks,
    parked: () => state().schedulerParked,
  });

  const closeMenu = () => {
    panel?.hidePopover?.();
    trigger?.setAttribute("aria-expanded", "false");
  };
  const hideTooltip = () => {
    tooltip?.hidePopover?.();
  };
  const items = () => [...(panel?.querySelectorAll<HTMLElement>('[role^="menuitem"]:not([disabled])') ?? [])];
  const focusItem = (index: number) => {
    const list = items();
    if (!list.length) return;
    list[(index + list.length) % list.length]?.focus();
  };
  const onMenuKeyDown = (event: KeyboardEvent) => {
    const list = items();
    const current = list.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        focusItem(current + 1);
        break;
      case "ArrowUp":
        event.preventDefault();
        focusItem(current < 0 ? list.length - 1 : current - 1);
        break;
      case "Home":
        event.preventDefault();
        focusItem(0);
        break;
      case "End":
        event.preventDefault();
        focusItem(list.length - 1);
        break;
      case "Escape":
        event.preventDefault();
        closeMenu();
        trigger?.focus();
        break;
      case "Tab":
        closeMenu();
        break;
    }
  };

  // A scheduler whose state could not be read is not evidence that it is idle.
  const automaticDisabled = () =>
    !automaticAvailable() ||
    pendingAutomatic() ||
    service() === null;
  const nextDisabled = () =>
    running() ||
    pendingNext() ||
    !canLaunch() ||
    (automaticAvailable() && service() === null);
  const nextTitle = () => {
    if (isAllStoresWorkspace(state().workspaceId)) return t("factory.runMenuAllStores");
    if (running()) return t("factory.runMenuNextWhilePlaying");
    if (!canLaunch()) return t("factory.schedulerOffline");
    if (automaticAvailable() && service() === null) return t("factory.runMenuSchedulerUnknown");
    return t("factory.runMenuNextHelp");
  };
  const automaticTitle = () => {
    if (isAllStoresWorkspace(state().workspaceId)) return t("factory.runMenuAllStores");
    if (props.scheduler?.enabled !== true) return t("factory.runMenuSchedulerOff");
    if (!canLaunch()) return t("factory.schedulerOffline");
    if (pendingAutomatic()) return t("factory.runMenuSchedulerUpdating");
    if (service() === null) {
      return serviceError() ?? t("factory.runMenuSchedulerChecking");
    }
    if (running()) {
      const warning = automation() && automation()!.health !== "healthy" ? automationWarning(automation()!) : null;
      const scan = noEligibleTickets()
        ? describeLastScan(service()?.lastScan, service()?.nextPassInMs, Date.now(), t)
        : null;
      const reasons = [warning, scan].filter((value): value is string => Boolean(value));
      return reasons.length
        ? `${t("factory.runMenuAutomaticPauseHelp")}. ${reasons.join(". ")}`
        : t("factory.runMenuAutomaticPauseHelp");
    }
    if (automation() && automation()!.health !== "healthy") return automationWarning(automation()!);
    return t("factory.runMenuAutomaticHelp");
  };

  const runNext = async () => {
    if (nextDisabled()) return;
    closeMenu();
    setPendingNext(true);
    setMessage(null);
    try {
      // The automatic pass refreshes first; Next reads the same rows.
      try {
        await props.factory.onRefresh?.();
      } catch {
        // Keep the last rows; an open row is never assumed launched.
      }
      const result = await nextAction.run();
      if (result.launch) {
        props.notifications.push(consumeNotifications([result.launch], titles()));
      }
      if (result.uncertainTicket) {
        setMessage(t("factory.runMenuLaunchUncertain", { id: result.uncertainTicket }));
      } else if (result.status === "launched") {
        setMessage(t("factory.runMenuLaunchStarted", { id: result.launch?.id ?? "" }));
      } else if (result.status === "busy") {
        setMessage(t("factory.runMenuBusy"));
      } else if (result.status === "failed") {
        setMessage(t("factory.runMenuLaunchFailed"));
      } else {
        setMessage(t("factory.runMenuNoEligible"));
      }
    } finally {
      setPendingNext(false);
    }
  };

  const startAutomatic = async (boardFilter = state().boardFilter): Promise<boolean> => {
    const workspaceId = state().workspaceId;
    if (!workspaceId) {
      setServiceError(t("factory.runMenuNoWorkspace"));
      return false;
    }
    setPendingAutomatic(true);
    setMessage(null);
    try {
      const next = await startScheduler(request, {
        workspaceId,
        // Captured here, once: navigation afterwards cannot widen it.
        boardFilter,
      });
      setService(next);
      applyAutomation(schedulerAutomationFromStatus({ scheduler: next }));
      setServiceError(next.state === "error" ? t("factory.runMenuSchedulerError") : null);
      if (next.state === "error") return false;
      recoveryController.reset();
      return true;
    } catch (error) {
      setServiceError(t("factory.runMenuSchedulerFailed"));
      return false;
    } finally {
      setPendingAutomatic(false);
    }
  };

  const toggleAutomatic = async () => {
    if (automaticDisabled()) return;
    if (!running()) {
      await startAutomatic();
      return;
    }
    const workspaceId = state().workspaceId;
    if (!workspaceId) {
      setServiceError(t("factory.runMenuNoWorkspace"));
      return;
    }
    setPendingAutomatic(true);
    setMessage(null);
    try {
      const next = await pauseScheduler(request, workspaceId);
      setService(next);
      applyAutomation(schedulerAutomationFromStatus({ scheduler: next }));
      setServiceError(next.state === "error" ? t("factory.runMenuSchedulerError") : null);
    } catch (error) {
      setServiceError(t("factory.runMenuSchedulerFailed"));
    } finally {
      setPendingAutomatic(false);
      refreshState();
    }
  };

  const dismissRecovery = (): boolean => {
    if (pendingAutomatic()) return false;
    setRecoveryDialog(null);
    setRecoveryError(null);
    return true;
  };

  const confirmRecovery = async () => {
    if (pendingAutomatic()) return;
    setRecoveryError(null);
    // Resume the scope captured with the persisted intent, not a new board
    // selection made after the scheduler originally stopped.
    const started = await startAutomatic(service()?.boardFilter ?? state().boardFilter);
    if (started) {
      setRecoveryDialog(null);
      return;
    }
    setRecoveryError(serviceError() ?? t("factory.runMenuSchedulerFailed"));
  };

  const schedulerStateText = () => {
    const current = service();
    if (!current) return null;
    if (current.state === "error") return t("factory.runMenuSchedulerError");
    if (current.state === "blocked" || current.state === "waiting") {
      return t("factory.runMenuSchedulerReconciling");
    }
    return null;
  };

  let projectionObservation: { key: string; observedAt: number } | undefined;
  const projectionDiagnostic = (): ProjectionDiagnostic => {
    const current = service();
    const scheduler = current?.snapshot;
    if (!scheduler) {
      projectionObservation = undefined;
      return {
        state: running() && state().snapshotGeneration !== undefined ? "syncing" : "matched",
        summary: t("factory.schedulerProjectionUnavailable"),
      };
    }
    if (scheduler.health && scheduler.health !== "ok") {
      projectionObservation = undefined;
      return { state: "attention", summary: t("factory.schedulerProjectionUnavailable") };
    }
    if (scheduler.workspaceId !== state().workspaceId) {
      projectionObservation = undefined;
      return { state: "attention", summary: t("factory.schedulerProjectionStoreMismatch") };
    }
    if ((scheduler.projectId && state().snapshotProjectId && scheduler.projectId !== state().snapshotProjectId) ||
        (scheduler.schemaVersion !== undefined && state().snapshotStoreSchemaVersion !== undefined &&
          scheduler.schemaVersion !== state().snapshotStoreSchemaVersion) ||
        (scheduler.doltMode && state().snapshotDoltMode && scheduler.doltMode !== state().snapshotDoltMode)) {
      projectionObservation = undefined;
      return { state: "attention", summary: t("factory.schedulerProjectionStoreMismatch") };
    }

    const boardCounts = state().snapshotCounts;
    const countsDiffer = Boolean(scheduler.counts && boardCounts && (
      scheduler.counts.open !== boardCounts.open ||
      scheduler.counts.inProgress !== boardCounts.inProgress
    ));
    const boardGeneration = state().snapshotGeneration;
    const generationsDiffer = boardGeneration !== undefined && scheduler.generation !== boardGeneration;
    if (!countsDiffer && !generationsDiffer) {
      projectionObservation = undefined;
      return { state: "matched", summary: t("factory.schedulerProjectionMatched") };
    }

    const key = JSON.stringify([
      scheduler.generation,
      boardGeneration,
      scheduler.counts,
      boardCounts,
      scheduler.capturedAt,
      state().snapshotCapturedAt,
    ]);
    const now = Date.now();
    if (!projectionObservation || projectionObservation.key !== key) {
      projectionObservation = { key, observedAt: now };
    }
    const captureTimes = [scheduler.capturedAt, state().snapshotCapturedAt]
      .map((value) => Date.parse(value ?? ""))
      .filter((value) => Number.isFinite(value));
    const newestCapture = captureTimes.length ? Math.max(...captureTimes) : now;
    const convergenceWindowMs = Math.max(0, props.scheduler?.pollIntervalMs ?? 0) +
      LAUNCH_CONSISTENCY_WINDOW_MS;
    const syncing = now - projectionObservation.observedAt <= convergenceWindowMs &&
      now >= newestCapture && now - newestCapture <= convergenceWindowMs;

    if (countsDiffer) {
      return syncing
        ? { state: "syncing", summary: t("factory.schedulerProjectionSyncing") }
        : { state: "attention", summary: t("factory.schedulerProjectionCountMismatch") };
    }
    return syncing
      ? { state: "syncing", summary: t("factory.schedulerProjectionSyncing") }
      : { state: "matched", summary: t("factory.schedulerProjectionMatched") };
  };

  const projectionDetails = () => {
    const current = service();
    if (!current) return [] as string[];
    const snapshot = current.snapshot;
    const lines: string[] = [];
    if (snapshot) {
      lines.push(
        t("factory.schedulerProjectionGenerations", {
          board: String(state().snapshotGeneration ?? "?"),
          scheduler: String(snapshot.generation),
        }),
        t("factory.schedulerProjectionBoardCounts", {
          open: String(state().snapshotCounts?.open ?? "?"),
          inProgress: String(state().snapshotCounts?.inProgress ?? "?"),
        }),
        t("factory.schedulerProjectionSchedulerCounts", {
          open: String(snapshot.counts?.open ?? "?"),
          inProgress: String(snapshot.counts?.inProgress ?? "?"),
        }),
        `Scheduler: ${current.tracked} active · ${current.confirmedTracked} confirmed · ${current.unconfirmedTracked} unconfirmed · ${current.reservations} reserved · ${current.staleTracked} stale`,
      );
    }
    if (props.scheduler?.noCheckout !== undefined) {
      lines.push(t("factory.schedulerNoCheckoutCapacity", {
        cap: String(props.scheduler.noCheckout.maxConcurrent),
      }));
    }
    for (const skipped of current.skipped ?? []) {
      lines.push(t("factory.schedulerSkippedTicket", {
        ticket: titles().get(skipped.id) ?? skipped.id,
        reason: formatUiError(skipped.reason, t("factory.schedulerSkippedUnknown")),
      }));
    }
    if (current.sharedSessionCollisions?.length) {
      lines.push(`Duplicate session ownership: ${current.sharedSessionCollisions.length} collision(s)`);
    }
    if (current.missingConfirmed !== undefined || current.pruned !== undefined ||
        current.reconciliationUnreadable !== undefined) {
      lines.push(`Reconciliation: ${current.missingConfirmed ?? 0} missing confirmed · ${current.pruned ?? 0} pruned · ${current.reconciliationUnreadable ?? 0} unreadable`);
    }
    if (current.reconciliationFailures?.length) {
      lines.push(`Authoritative reads: ${current.reconciliationFailures.length} unreadable ticket(s); retry pending`);
    }
    return lines;
  };

  const statusText = () =>
    pendingAutomatic()
      ? t("factory.runMenuSchedulerUpdating")
      : (message() ?? schedulerStateText() ?? (noEligibleTickets()
          ? describeLastScan(service()?.lastScan, undefined, Date.now(), t)
          : null));
  const warningText = () => automation() && automation()!.health !== "healthy"
    ? automationWarning(automation()!)
    : null;
  const controlAttention = () => projectionDiagnostic().state === "attention" || Boolean(warningText());
  const reconcilerPlans = () => service()?.reconcilerPlans ?? [];
  const pendingApprovalPlans = () => reconcilerPlans().filter((plan) =>
    plan.action === "wait" && plan.code === "approval_pending_confirmation" &&
    Boolean(plan.commentId && plan.reviewedSha),
  );
  const reconcilerDiagnosticsVisible = () =>
    reconcilerPlans().length > 0 || Boolean(confirmationError());
  const confirmPendingApprovals = async () => {
    const workspaceId = state().workspaceId;
    const entries = pendingApprovalPlans().flatMap((plan) =>
      plan.commentId && plan.reviewedSha
        ? [{ issueId: plan.ticketId, commentId: plan.commentId, sha: plan.reviewedSha }]
        : [],
    );
    if (!workspaceId || !entries.length || confirmingApprovals()) return;
    setConfirmingApprovals(true);
    setConfirmationError(null);
    try {
      await request("factory.write.delivery.reconciler.confirm", { workspaceId, entries });
      await refreshService();
    } catch (error) {
      setConfirmationError(formatUiError(error, "Pending approvals could not be confirmed"));
    } finally {
      setConfirmingApprovals(false);
    }
  };
  const decisionLabel = (plan: SchedulerReconcilerPlanView) => {
    const source = plan.decisionSource?.replaceAll("_", " ");
    if (source) return `${plan.result ?? "pending"} · ${source}`;
    if (plan.code === "review_human_pending") return "Human pending";
    if (plan.code === "review_agent_ineligible") return "Agent unavailable";
    return plan.action;
  };
  const triggerTitle = () => {
    const action = running() ? t("factory.schedulerPause") : t("factory.schedulerPlay");
    const filter = service()?.boardFilter;
    // "__all__" is the internal all-boards sentinel, never operator-facing text.
    const scope = filter ? ` · ${filter === FACTORY_ALL_BOARDS_FILTER ? t("factory.allBoards") : filter}` : "";
    const projectionState = projectionDiagnostic().state;
    const projectionLabel = projectionState === "syncing"
      ? t("factory.schedulerProjectionSyncing")
      : projectionState === "attention"
        ? t("factory.schedulerProjectionAttention")
        : "";
    const details = [warningText(), pendingAutomatic() ? null : statusText(), projectionLabel]
      .filter((value): value is string => Boolean(value))
      .join(". ");
    return details ? `${action}${scope}. ${details}` : `${action}${scope}`;
  };
  const triggerAriaLabel = () => {
    const action = running() ? t("factory.schedulerPause") : t("factory.toolbarRun");
    const warning = warningText();
    if (warning) return `${action}. ${warning}`;
    const projectionState = projectionDiagnostic().state;
    if (projectionState === "syncing") return `${action}. ${t("factory.schedulerProjectionSyncing")}`;
    if (projectionState === "attention") return `${action}. ${t("factory.schedulerProjectionAttention")}`;
    return action;
  };

  return (
    <>
      <span class="factory-scheduler" data-state={running() ? "playing" : "stopped"}>
        <button
          class={[
            "btn factory-action factory-run",
            running() ? "factory-scheduler--playing" : "",
            controlAttention() ? "factory-run--warning" : "",
            noEligibleTickets() ? "factory-scheduler__stop--no-work" : "",
          ]}
          type="button"
          ref={(element) => {
            trigger = element;
          }}
          aria-label={triggerAriaLabel()}
          aria-describedby={PROJECTION_TOOLTIP_ID}
          aria-haspopup="menu"
          aria-expanded="false"
          popovertarget={RUN_MENU_ID}
          disabled={isAllStoresWorkspace(state().workspaceId)}
          onClick={hideTooltip}
          onKeyDown={(event) => {
            // The menu opens under the button; ArrowDown lands on its first item.
            if (event.key === "ArrowDown") {
              event.preventDefault();
              trigger?.click();
              queueMicrotask(() => focusItem(0));
            }
          }}
        >
          {running() ? icons.stop : icons.play}
          <Show when={controlAttention()}>
            <span class="factory-run__warning" aria-hidden="true">
              {icons.alertTriangle}
            </span>
          </Show>
          {/* One word on wide layouts; the menu carries the full state. */}
          <span class="factory-action-label">{t("factory.toolbarRun")}</span>
        </button>
        <section
          id={PROJECTION_TOOLTIP_ID}
          class="factory-scheduler-projection"
          popover="manual"
          role="tooltip"
          aria-label={t("factory.schedulerProjectionDiagnostics")}
          data-state={projectionDiagnostic().state}
          ref={[
            factoryPopoverRef("end", true, () => trigger, {
              hoverDelayMs: 0,
              canShow: () => !panel?.matches(":popover-open"),
              synchronizeAriaExpanded: false,
            }),
            (element) => {
              tooltip = element;
            },
          ]}
        >
          <div class="factory-scheduler-reconciler__heading">
            <strong>{t("factory.schedulerProjectionTitle")}</strong>
            <span>{projectionDiagnostic().summary}</span>
          </div>
          <p class="factory-scheduler-projection__summary">{triggerTitle()}</p>
          <Show when={projectionDetails().length > 0}>
            <ul>
              <For each={projectionDetails()}>{(detail) => <li>{detail}</li>}</For>
            </ul>
          </Show>
        </section>
        <div
          id={RUN_MENU_ID}
          class="factory-run-menu"
          popover="auto"
          role="menu"
          aria-label={t("factory.toolbarRun")}
          ref={[
            factoryPopoverRef("end", false, () => trigger),
            (element) => {
              panel = element;
            },
          ]}
          onKeyDown={onMenuKeyDown}
          onToggle={(event) => {
            const open = (event as Event & { newState?: string }).newState === "open";
            trigger?.setAttribute("aria-expanded", open ? "true" : "false");
            if (open) hideTooltip();
          }}
        >
          <button
            type="button"
            role="menuitem"
            class="btn"
            autofocus
            disabled={nextDisabled()}
            title={nextTitle()}
            onClick={() => void runNext()}
          >
            {icons.chevronRight}
            <span>{t("factory.toolbarNext")}</span>
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={running() ? "true" : "false"}
            class={[
              "btn",
              noEligibleTickets() ? "factory-scheduler__stop--no-work" : "",
            ]}
            disabled={automaticDisabled()}
            title={automaticTitle()}
            onClick={() => void toggleAutomatic()}
          >
            {running() ? icons.stop : icons.play}
            <span>{t(running() ? "factory.toolbarStop" : "factory.toolbarAutomatic")}</span>
          </button>
          <Show when={service()?.reconciler && reconcilerDiagnosticsVisible()}>
            <section class="factory-scheduler-reconciler" aria-label="Delivery reconciler">
              <div class="factory-scheduler-reconciler__heading">
                <strong>Reconciler: {service()!.reconciler!.mode}</strong>
                <span>{service()!.reconciler!.applied} applied · cap {service()!.reconciler!.maxTransitionsPerPass}</span>
              </div>
              <Show when={reconcilerPlans().length}>
                <ul>
                  <For each={reconcilerPlans()}>{(plan) => (
                    <li>
                      <strong>{titles().get(plan.ticketId) ?? plan.ticketId}</strong>
                      <span>{decisionLabel(plan)}</span>
                      <small>{plan.reason}</small>
                    </li>
                  )}</For>
                </ul>
              </Show>
              <Show when={pendingApprovalPlans().length}>
                <button class="btn primary" type="button"
                  disabled={confirmingApprovals() || !props.factory.canWrite || !props.factory.connected}
                  onClick={() => void confirmPendingApprovals()}
                >
                  {confirmingApprovals()
                    ? "Confirming…"
                    : `Confirm ${pendingApprovalPlans().length} pending approval${pendingApprovalPlans().length === 1 ? "" : "s"}`}
                </button>
              </Show>
              <Show when={confirmationError()}>
                <p class="factory-scope-warning" role="alert">{confirmationError()}</p>
              </Show>
            </section>
          </Show>
        </div>
        <span
          class={["factory-scheduler__status", { "sr-only": !pendingAutomatic() }]}
          role="status"
          aria-live="polite"
        >
          {statusText() ?? ""}
        </span>
        <FactoryToast message={serviceError() ?? ""} key={serviceError()} tone="error" />
        <FactoryToast
          message={automationError() ?? ""}
          key={automationIncident()}
          tone="error"
        />
      </span>
      <Show when={recoveryDialog()}>
        <Dialog
          label={t("factory.schedulerRecoveryQuestion")}
          description={t("factory.schedulerRecoveryDescription")}
          style="--openclaw-modal-width: 560px; --openclaw-modal-backdrop-filter: none;"
          returnFocusTarget={trigger}
          onCancel={dismissRecovery}
        >
          <section class="factory-bulk-dialog factory-scheduler-recovery">
            <div class="factory-modal__header">
              <div>
                <h2>{t("factory.schedulerRecoveryQuestion")}</h2>
                <p>{t("factory.schedulerRecoveryDescription")}</p>
              </div>
              <button
                class="btn btn--icon factory-modal__close"
                type="button"
                aria-label={t("common.cancel")}
                disabled={pendingAutomatic()}
                onClick={dismissRecovery}
              >
                {icons.x}
              </button>
            </div>
            <Show when={recoveryError()}>
              <p class="factory-scope-warning" role="alert">{recoveryError()}</p>
            </Show>
            <span class="sr-only" role="status" aria-live="polite">
              {pendingAutomatic() ? t("factory.schedulerRecoveryStarting") : ""}
            </span>
            <openclaw-modal-actions class="factory-modal__actions">
              <button
                class="btn"
                type="button"
                disabled={pendingAutomatic()}
                onClick={dismissRecovery}
              >
                {t("factory.schedulerRecoveryDismiss")}
              </button>
              <button
                class="btn primary"
                type="button"
                autofocus
                disabled={pendingAutomatic()}
                onClick={() => void confirmRecovery()}
              >
                {t(pendingAutomatic()
                  ? "factory.schedulerRecoveryStarting"
                  : "factory.schedulerRecoveryStart")}
              </button>
            </openclaw-modal-actions>
          </section>
        </Dialog>
      </Show>
    </>
  );
}
