/** @jsxImportSource @solidjs/web */
import type { CronJob } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import type { ControlUiHost } from "openclaw/plugin-sdk/control-ui";
import { asDateTimestampMs } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { WriteCapability } from "../../lib/factory/transport.ts";
import { icons } from "../../components/icons.tsx";
import { factoryLocale } from "../../host.ts";
import { t } from "../../i18n/index.ts";
import {
  getFactoryState,
  factoryMutationsReady,
  notifyFactory,
  type FactoryClientContext,
} from "../../lib/workboard/runtime.ts";
import type { CascadeContext } from "../../lib/workboard/scope-cascade.ts";
import { isReservedSessionKey } from "../../lib/workboard/session-links.ts";
import type { FactorySessionResolution } from "../../lib/workboard/session-resolution.ts";
import { getCardSessionState } from "../../lib/workboard/session-state.ts";
export { matchesCardQuery } from "../../lib/workboard/card-filter.ts";
import type {
  FactoryCard,
  FactoryEvent,
  FactoryExecutionEngine,
  FactoryLifecycle,
  FactoryPriority,
  FactoryStatus,
  FactoryStoreSummary,
  FactoryUiState,
} from "../../lib/workboard/types.ts";
import { agentDisplayName, findCardAgent, type FactoryAgentsList } from "./agent-filter.ts";

export type BoardAutomationState = { jobId: string } & (
  | { status: "loading" }
  | { status: "loaded"; job: CronJob }
  | { status: "unavailable"; error: string }
);

export type FactoryProps = {
  heading?: JSX.Element;
  scopeControl?: () => JSX.Element;
  revision?: number;
  pageError?: string | null;
  overlayOpen?: boolean;
  presented?: boolean;
  detailBoardAutomation?: BoardAutomationState;
  host: object;
  client: GatewayBrowserClient | null;
  connected: boolean;
  canWrite?: boolean;
  canGrant?: boolean;
  canModelOverride?: boolean;
  agentsList: FactoryAgentsList | null;
  defaultAgentId?: string | null;
  sessions: GatewaySessionRow[];
  sessionResolution?: FactorySessionResolution;
  scopeAgentId?: string | null;
  onClearAgentScope?: () => void;
  showAgentFilter?: boolean;
  /** Absent on a host that cannot open sessions; Start then shows the key. */
  onOpenSession?: ControlUiHost["sessions"]["open"];
  /** A manual Start hands the view to its session; on unless the operator opted out. */
  openAfterStart?: boolean;
  onBoardFilterChange?: (boardFilter: string) => void;
  /** Stores the viewer may show; present only when more than one is available. */
  stores?: readonly FactoryStoreSummary[];
  /** The store currently on screen. */
  workspaceId?: string | null;
  onStoreChange?: (workspaceId: string) => void;
  /** factory: creation exists only once the create surface is wired (ob-tj6.11). */
  canCreate?: boolean;
  canRepairAssignees?: boolean;
  /** Host-built plugin-settings destination retained for a separate gear menu. */
  settingsHref?: string;
  /** Administrative first-run action, available only with the admitted admin scope. */
  canBootstrap?: boolean;
  onBootstrap?: () => void | Promise<void>;
  /** Opens the store-scoped Dashboard settings dialog. */
  onOpenDashboardSettings?: (returnFocusTarget?: HTMLElement) => void;
  deliveryCapabilities?: {
    readonly requestReview: boolean;
    readonly reviewDecision: boolean;
    readonly reviewAgent: boolean;
    readonly integration: boolean;
    readonly evidence: boolean;
  };
  onRefresh?: () => void | Promise<unknown>;
  /** ticket: direct Gateway call, for surfaces the transport does not alias. */
  requestGateway?: (method: string, params?: unknown) => Promise<unknown>;
  discoveryCandidates?: WriteCapability["discoveryCandidates"];
  onStoreAdoptionChanged?: () => Promise<void> | void;
  /** ticket: the scheduler, present only when the operator enabled it. */
  scheduler?: { readonly enabled: boolean; readonly capacity: number; readonly pollIntervalMs: number };
  /** ticket: resolved sidebar group for ticket-work sessions; absent means ungrouped. */
  sessionGroup?: string;
  /** ticket: managed worktree policy advertised by the Gateway; absent means off. */
  sessionWorktree?: import("../../lib/factory/session-workspace.ts").SessionWorkspacePolicy;
  /** factory: operator-defined prompt actions for the card menu. */
  promptActions?: readonly {
    readonly icon?: string;
    readonly title: string;
    readonly text: string;
    readonly confirm: boolean;
  }[];
  onNewBoard?: () => void;
  onRequestUpdate?: () => void;
};

export function factoryViewState(owner: () => Pick<FactoryProps, "host" | "revision">) {
  return () => {
    const props = owner();
    void props.revision;
    return getFactoryState(props.host);
  };
}

const eventLabelKeys: Record<FactoryEvent["kind"], string> = {
  created: "factory.eventCreated",
  edited: "factory.eventEdited",
  moved: "factory.eventMoved",
  linked: "factory.eventLinked",
  specified: "factory.eventSpecified",
  decomposed: "factory.eventDecomposed",
  claimed: "factory.eventClaimed",
  heartbeat: "factory.eventHeartbeat",
  execution_updated: "factory.eventExecutionUpdated",
  attempt_started: "factory.eventAttemptStarted",
  attempt_updated: "factory.eventAttemptUpdated",
  comment_added: "factory.eventCommentAdded",
  link_added: "factory.eventLinkAdded",
  proof_added: "factory.eventProofAdded",
  artifact_added: "factory.eventArtifactAdded",
  attachment_added: "factory.eventAttachmentAdded",
  diagnostic: "factory.eventDiagnostic",
  notification: "factory.eventNotification",
  dispatch: "factory.eventDispatch",
  orchestration: "factory.eventOrchestration",
  protocol_violation: "factory.eventProtocolViolation",
  archived: "factory.eventArchived",
  unarchived: "factory.eventUnarchived",
  stale: "factory.eventStale",
};

type LifecycleCopy = readonly [
  labelKey: string,
  detailKey: string | undefined,
  tone: "blocked" | "done" | "idle" | "live",
];

const lifecycleCopy = {
  queued: ["sessionsView.statusQueued", undefined, "idle"],
  running: ["factory.lifecycleRunning", "factory.lifecycleRunningDetail", "live"],
  succeeded: ["factory.lifecycleDone", "factory.lifecycleDoneDetail", "done"],
  failed: ["factory.lifecycleFailed", "factory.lifecycleFailedDetail", "blocked"],
  timed_out: ["factory.lifecycleTimedOut", "factory.lifecycleFailedDetail", "blocked"],
  stopped: ["factory.lifecycleStopped", "factory.lifecycleStoppedDetail", "idle"],
  stale: ["factory.lifecycleStale", "factory.lifecycleStaleDetail", "blocked"],
  idle: ["factory.lifecycleLinked", "factory.lifecycleIdleDetail", "idle"],
  unknown: ["factory.lifecycleUnknown", "factory.lifecycleUnknownDetail", "idle"],
  unavailable: ["factory.lifecycleUnavailable", "factory.lifecycleUnavailableDetail", "idle"],
  ambiguous: ["factory.lifecycleAmbiguous", "factory.lifecycleAmbiguousDetail", "blocked"],
  unlinked: ["factory.lifecycleUnlinked", "factory.lifecycleUnlinkedDetail", "idle"],
} as const satisfies Record<ReturnType<typeof getCardSessionState>, LifecycleCopy>;

export const formatStatusLabel = (status: FactoryStatus) => {
  const key = `factory.status.${status}`;
  const translated = t(key);
  if (translated !== key) return translated;
  const words = status.replaceAll("_", " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : status;
};

export const formatPriorityLabel = (priority: FactoryPriority) =>
  priority.charAt(0).toUpperCase() + priority.slice(1);

const priorityIcons = {
  low: "priorityLow",
  normal: "priorityNormal",
  high: "priorityHigh",
  urgent: "priorityUrgent",
} as const satisfies Record<FactoryPriority, keyof typeof icons>;

export const renderPriorityIcon = (priority: FactoryPriority) => icons[priorityIcons[priority]];

export function PriorityIcon(props: { priority: FactoryPriority }) {
  return <>{renderPriorityIcon(props.priority)}</>;
}

function formatRefreshTime(value: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(value));
}

let updatedTimeLocale: string | undefined;
let updatedTimeFormatter: Intl.DateTimeFormat | undefined;

export function formatUpdatedTime(value: number | undefined): string {
  const timestamp = value ? asDateTimestampMs(value) : undefined;
  if (timestamp === undefined) {
    return "";
  }
  const locale = factoryLocale();
  if (!updatedTimeFormatter || updatedTimeLocale !== locale) {
    updatedTimeLocale = locale;
    updatedTimeFormatter = new Intl.DateTimeFormat(locale, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    });
  }
  return updatedTimeFormatter.format(timestamp);
}

export function dispatchSummaryMessage(state: FactoryUiState) {
  const summary = state.lastDispatchSummary;
  if (!summary) {
    return "";
  }
  const total = Object.values(summary).reduce((sum, count) => sum + count, 0);
  return t(total === 0 ? "factory.dispatchSummaryEmpty" : "factory.dispatchSummary", {
    started: String(summary.started),
    failures: String(summary.failures),
    promoted: String(summary.promoted),
    blocked: String(summary.blocked),
    reclaimed: String(summary.reclaimed),
    orchestrated: String(summary.orchestrated),
  });
}

export function refreshStatusLabel(state: FactoryUiState) {
  if (state.lastRefreshAt) {
    return state.lastRefreshError
      ? t("factory.refreshError")
      : t("factory.lastRefreshed", { time: formatRefreshTime(state.lastRefreshAt) });
  }
  return state.lastRefreshError ? t("factory.refreshError") : "";
}

export function formatSnapshotAge(ageMs: number | undefined): string {
  if (ageMs === undefined || !Number.isFinite(ageMs) || ageMs < 0) {
    return t("factory.snapshotAgeUnknown");
  }
  if (ageMs < 60_000) return t("factory.snapshotAgeRecent");
  const minutes = Math.floor(ageMs / 60_000);
  if (minutes < 60) return t("factory.snapshotAgeMinutes", { count: String(minutes) });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("factory.snapshotAgeHours", { count: String(hours) });
  return t("factory.snapshotAgeDays", { count: String(Math.floor(hours / 24)) });
}

export function snapshotFreshnessLabel(
  state: Pick<
    FactoryUiState,
    | "snapshotSource"
    | "snapshotHealth"
    | "snapshotAgeMs"
    | "snapshotError"
    | "lastRefreshError"
  >,
): string {
  const age = formatSnapshotAge(state.snapshotAgeMs);
  if (state.snapshotHealth === "error") {
    return t("factory.snapshotUnavailable", { age });
  }
  if (state.snapshotHealth === "stale") {
    return t(
      state.snapshotError || state.lastRefreshError
        ? "factory.snapshotStaleFailed"
        : "factory.snapshotStaleUpdating",
      { age },
    );
  }
  return "";
}

export function factoryErrorMessage(
  state: Pick<FactoryUiState, "error" | "lastRefreshError">,
  pageError?: string | null,
) {
  return state.error ?? pageError ?? state.lastRefreshError;
}

export function canMutate(factory: FactoryProps): boolean {
  return factory.canWrite !== false && factoryMutationsReady(getFactoryState(factory.host));
}

export function factoryMutationContext(factory: FactoryProps): FactoryClientContext {
  return {
    host: factory.host,
    client: factory.client,
  };
}

/** The write context a scope plan needs: the board plus every known session. */
export function factoryCascadeContext(factory: FactoryProps): CascadeContext {
  return {
    ...factoryMutationContext(factory),
    sessions: factory.sessions,
    workspaceId: factory.workspaceId ?? getFactoryState(factory.host).workspaceId,
  };
}

export function formatEventLabel(event: FactoryEvent): string {
  if (event.kind === "moved" && event.toStatus) {
    return t("factory.eventMovedTo", { status: formatStatusLabel(event.toStatus) });
  }
  return t(eventLabelKeys[event.kind]);
}

export function isFactorySessionChoice(session: GatewaySessionRow): boolean {
  if (session.archived || isReservedSessionKey(session.key)) {
    return false;
  }
  const raw = [session.key, session.label, session.displayName]
    .filter((value): value is string => typeof value === "string")
    .join(":")
    .toLowerCase();
  return !/(^|:)heartbeat(:|$)/.test(raw);
}

export function engineBlockedByRuntime(
  props: FactoryProps,
  card: FactoryCard,
  engine: FactoryExecutionEngine | null,
): string | null {
  if (!engine) {
    return null;
  }
  const agent = findCardAgent(card, props.agentsList);
  const runtime = agent?.agentRuntime?.id?.trim();
  if (!runtime) {
    return null;
  }
  const normalized = runtime.toLowerCase();
  if (normalized === "openclaw" || normalized === "pi") {
    return null;
  }
  return t("factory.engineDisabledRuntime", {
    agent: agentDisplayName(agent, card.agentId ?? t("factory.defaultAgent")),
    runtime,
  });
}

export function formatLifecycle(lifecycle: FactoryLifecycle): {
  label: string;
  detail: string | undefined;
  tone: "blocked" | "done" | "idle" | "live";
} {
  const [labelKey, detailKey, tone] = lifecycleCopy[getCardSessionState(lifecycle)];
  return { label: t(labelKey), detail: detailKey === undefined ? undefined : t(detailKey), tone };
}

export function cardHasUnresolvedStartedRun(card: FactoryCard): boolean {
  const sessionKey = card.sessionKey ?? card.execution?.sessionKey;
  const runId = card.runId ?? card.execution?.runId;
  return card.status === "in_progress" && Boolean(sessionKey && runId);
}

export function renderLifecycleIcon(lifecycle: FactoryLifecycle) {
  return renderLifecycleStateIcon(getCardSessionState(lifecycle));
}

function renderLifecycleStateIcon(state: ReturnType<typeof getCardSessionState>) {
  if (state === "running") {
    return <SessionRunSpinner />;
  }
  const icon =
    state === "stopped"
      ? icons.stop
      : state === "queued"
        ? icons.hourglass
        : state === "stale"
          ? icons.alertTriangle
          : state === "succeeded"
            ? icons.check
            : state === "idle" || state === "unlinked"
              ? icons.messageSquare
              : icons.alertTriangle;
  return (
    <span class="factory-card__session-icon" aria-hidden="true">
      {icon}
    </span>
  );
}

export function SessionRunSpinner() {
  return <span class="session-run-spinner" aria-hidden="true" />;
}

export function LifecycleIcon(props: { lifecycle: FactoryLifecycle }) {
  return (
    <Show when={getCardSessionState(props.lifecycle)} keyed>
      {(state) => renderLifecycleStateIcon(state)}
    </Show>
  );
}

/**
 * Hands the view to the session a manual Start (or resume) just produced
 * (ob-3i5.56).
 *
 * Opening is the default, but it needs both an operator opt-in and a host that
 * can open sessions. Without either, the board stays where it is and records a
 * confirmation carrying the exact key, so the work is still reachable instead
 * of silently disappearing.
 */
export function revealStartedSession(
  props: Pick<FactoryProps, "host" | "onOpenSession" | "openAfterStart" | "onRequestUpdate">,
  input: { ticketId: string; sessionKey: string },
): void {
  const open = props.onOpenSession;
  if (props.openAfterStart !== false && open) {
    open({ sessionKey: input.sessionKey });
    focusSessionComposer();
    return;
  }
  const state = getFactoryState(props.host);
  state.startedSession = { ticketId: input.ticketId, sessionKey: input.sessionKey };
  notifyFactory(props.host);
  props.onRequestUpdate?.();
}

export function clearStartedSession(
  props: Pick<FactoryProps, "host" | "onRequestUpdate">,
): void {
  const state = getFactoryState(props.host);
  if (!state.startedSession) {
    return;
  }
  state.startedSession = null;
  notifyFactory(props.host);
  props.onRequestUpdate?.();
}

/**
 * The host opens the conversation but leaves focus on the document body, which
 * is now the old plugin page. Put it in the session composer instead
 * (ob-3i5.56). The host exposes no focus API, so this is the smallest DOM
 * affordance that matches the visible chat surface; if the composer is not
 * mounted yet, one deferred retry covers the route render.
 */
function focusSessionComposer(): void {
  if (typeof document === "undefined") return;
  const focus = (): boolean => {
    const composer = document.querySelector<HTMLElement>(
      ".agent-chat__composer-shell textarea",
    );
    if (!composer) return false;
    composer.focus();
    return document.activeElement === composer;
  };
  if (focus()) return;
  const retry = () => {
    if (!focus()) {
      setTimeout(focus, 200);
    }
  };
  if (typeof requestAnimationFrame === "function") {
    requestAnimationFrame(retry);
  } else {
    setTimeout(retry, 0);
  }
}
