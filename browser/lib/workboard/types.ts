import type {
  FactoryBoardSummary,
  FactoryCard,
  FactoryCardCursor,
  FactoryPriority,
  FactoryStatus,
  FactoryTemplateId,
} from "@openclaw/factory-contract";
import type { CascadeOutcome } from "../../../src/shared/cascade.ts";
import type { TransitionPlan } from "./transitions.ts";
import type { GatewaySessionRow } from "../../api/types.ts";
import type { ViewerDeliveryPolicyState } from "../factory/types.ts";

export * from "@openclaw/factory-contract";
export type { FactoryBoardSummary } from "@openclaw/factory-contract";

type FactoryLifecycleState =
  | "unlinked"
  | "unknown"
  | "unavailable"
  | "ambiguous"
  | "idle"
  | "queued"
  | "running"
  | "stale"
  | "succeeded"
  | "failed";

export type FactoryLifecycle = {
  session: GatewaySessionRow | null;
  state: FactoryLifecycleState;
};

type FactoryDependencyParent = {
  id: string;
  title: string;
  status?: FactoryStatus;
  done: boolean;
  missing: boolean;
};

export type FactoryDependencyState = {
  parents: FactoryDependencyParent[];
  blockedParents: FactoryDependencyParent[];
};

export type FactoryDispatchSummary = {
  started: number;
  failures: number;
  promoted: number;
  blocked: number;
  reclaimed: number;
  orchestrated: number;
};

export type FactoryRefreshSource = "initial" | "manual" | "live";

/** A store the viewer can show, as the gateway describes it. */
export type FactoryStoreSummary = {
  id: string;
  availability?: "available" | "unavailable";
  availabilityError?: { code: string; message: string };
  /** Verified ticket syntax prefix; not evidence that any particular ticket exists. */
  linkPrefix?: string;
  name?: string;
  icon?: string;
  description?: string;
  columns?: {
    hideEmpty: boolean;
    autoCollapseEmpty: boolean;
  };
  /** Which values the store sets itself; absent means inherited from the plugin. */
  overrides?: {
    name: boolean;
    icon: boolean;
    description: boolean;
    hideEmpty: boolean;
    autoCollapseEmpty: boolean;
  };
  diagnostics?: readonly string[];
  /** Per-dashboard settings a store overrides; absent when it sets none. */
  dashboard?: {
    prompts?: {
      startWork?: string;
      unblock?: string;
      resumeWork?: string;
      discuss?: string;
      actions?: readonly {
        icon?: string;
        title: string;
        text: string;
        confirm: boolean;
      }[];
    };
    sources?: Readonly<Record<string, "store" | "plugin" | "default">>;
    diagnostics?: readonly string[];
  };
};

export type FactoryHealthKey = "stale" | "missingProof" | "nonAgentAssignee";

/** The scope-bearing actions a multi-selection can confirm. */
export type FactoryBulkScopeKind = "move" | "archive" | "delete";

export type FactoryBulkDialog =
  | {
      kind: "edit";
      cardIds: string[];
      observedCards: FactoryCard[];
      priority: FactoryPriority | "";
      agentId: string;
      labels: string;
      labelMode: "keep" | "add" | "replace" | "remove";
    }
  | {
      kind: FactoryBulkScopeKind;
      cardIds: string[];
      observedCards: FactoryCard[];
      targetStatus?: FactoryStatus;
      /** Frozen union plan; null while the descendants are read. */
      plan: import("./descendants.ts").ScopePlan | null;
      stage: "reading" | "confirm" | "running" | "done";
      /** The person's scope answer; null until descendants are offered. */
      includeDescendants: boolean | null;
      report?: FactoryCascadeReport;
    };

/** One record a scope plan would touch; the confirmed root is not repeated. */
export type FactoryDescendantRecord = {
  id: string;
  title: string;
  status: FactoryStatus;
  /** 1 for a direct child of the root. */
  depth: number;
  /** Direct parent in the traversal; the root id at depth 1. */
  parentId: string;
  /** Direct children of this record, as the authoritative read returned them. */
  childIds: readonly string[];
};

/**
 * One action currently running on one ticket in this UI.
 *
 * `kind` is the action family shown to the operator; `intent` is the finer
 * identity a duplicate call matches on, so a second click on the same control
 * joins the running request while a different control is reported as a
 * conflict instead of being merged into it.
 */
export type FactoryCardActionInfo = {
  readonly kind: string;
  readonly intent: string;
  readonly since: number;
};

/** The in-flight entry: its visible info plus the promise duplicates share. */
export type FactoryCardAction = {
  readonly info: FactoryCardActionInfo;
  readonly promise: Promise<unknown>;
};

export type FactoryCascadeSkipReason =
  | "active"
  | "archived"
  | "blocked"
  | "busy"
  | "descendant-left-behind"
  | "children-changed"
  | "unreadable";

export type FactoryCascadeReport = {
  moved: string[];
  archived: string[];
  deleted: string[];
  unchanged: string[];
  skipped: { id: string; reason: FactoryCascadeSkipReason }[];
  conflicts: { id: string; message: string }[];
  failed: { id: string; message: string }[];
};

/**
 * The one confirmation for a write that may reach further than the card the
 * person pointed at. The plan is frozen when the dialog opens; the apply step
 * revalidates every record instead of trusting it.
 */
export type FactoryScopeDialog =
  | {
      action: "move" | "delete";
      card: FactoryCard;
      targetStatus?: FactoryStatus;
      plan: import("./descendants.ts").DescendantPlan;
      /** Drop position for the root only; descendants have no manual order. */
      beforeCardId?: string | null;
      boardFilter?: string;
      stage: "confirm" | "running" | "done";
      report?: FactoryCascadeReport;
    }
  | {
      action: "assign";
      card: FactoryCard;
      agentId: string;
      /** Missing when the authoritative plan could not be read. */
      plan?: import("../../../src/shared/cascade.ts").CascadePlan;
      planError?: string;
      stage: "confirm" | "running";
    };

/**
 * The shared confirmation a manual move into progress asks before it writes.
 * The plan is frozen when the dialog opens; the chosen handler revalidates the
 * authoritative status and assignment instead of trusting it.
 */
export type FactoryTransitionDialog = {
  card: FactoryCard;
  /** Status observed when the confirmation opened; the write guards on it. */
  observedStatus: FactoryStatus;
  targetStatus: FactoryStatus;
  plan: TransitionPlan;
  /** Descendants a Move only answer would ask about. */
  descendants: import("./descendants.ts").DescendantPlan;
  beforeCardId?: string | null;
  boardFilter?: string;
  stage: "confirm" | "running";
};

/** A manual Start paused until its ticket records a repository decision. */
export type FactoryRepositoryStartDialog = {
  card: FactoryCard;
  allowAgentDefault: boolean;
  writable: boolean;
  repository: string;
  useAgentDefault: boolean;
  worktreeMode: "managed" | "none";
  stage: "confirm" | "running";
  error: string | null;
  start: (card: FactoryCard) => Promise<string | null>;
  finish: (sessionKey: string) => void;
};

export type FactoryUiState = {
  loading: boolean;
  /** One manual refresh, spanning preflight and the subsequent card read. */
  refreshing: boolean;
  loaded: boolean;
  loadAttempted: boolean;
  startupPreflightStatus: "idle" | "checking" | "ready" | "failed";
  startupPreflightError?: string;
  startupPreflightHelpUrl?: string;
  mutationReadiness: "ready" | "canonical_reload_required" | "stale_edit_draft";
  error: string | null;
  cards: FactoryCard[];
  nextCursor: FactoryCardCursor | null;
  boards: FactoryBoardSummary[];
  /** Stores this caller may show, in the gateway's order (ob-gqo.4). */
  stores: readonly FactoryStoreSummary[];
  /** Workspace this board was read from; scopes the saved view. */
  workspaceId?: string;
  /** Freshness reported by the snapshot service, kept separate from refresh UI state. */
  snapshotHealth?: "ok" | "stale" | "error";
  snapshotSource?: "live" | "cache";
  snapshotGeneration?: number;
  snapshotProjectId?: string;
  snapshotStoreSchemaVersion?: number;
  snapshotDoltMode?: string;
  snapshotCounts?: { readonly open: number; readonly inProgress: number };
  snapshotAgeMs?: number;
  snapshotCapturedAt?: string;
  snapshotRefreshedAt?: string;
  snapshotError?: string;
  /**
   * Blocker-aware ready ids that came with the last full read. Undefined means
   * the scheduler must treat readiness as unreadable, not as "nothing ready".
   */
  readyIds?: readonly string[];
  /** Per-ticket scheduler exclusions from the authoritative readiness read. */
  readyExplanations?: import("../../../src/shared/viewer-types.ts").ViewerReadinessExplanation[];
  readyError?: string;
  statuses: readonly FactoryStatus[];
  deliveryPolicy?: ViewerDeliveryPolicyState;
  deliveryPolicyError?: string;
  schedulerParked?: readonly import("../factory/scheduler-service-client.ts").SchedulerParkedReservation[];
  schedulerRecovery?: ReadonlyMap<string, import("../factory/scheduler-service-client.ts").SchedulerRecoverySummary>;
  lastDispatchSummary: FactoryDispatchSummary | null;
  dispatching: boolean;
  query: string;
  searchOpen: boolean;
  priorityFilter: Set<FactoryPriority>;
  statusFilter: Set<FactoryStatus>;
  attentionFilter: Set<FactoryHealthKey>;
  donePeriod: "all" | "week";
  agentFilter: string;
  boardFilter: string;
  showArchived: boolean;
  layout: "comfortable" | "compact";
  viewMode: "board" | "list";
  /** Alternate graph presentation; the remembered board/list mode stays intact. */
  graphMode: boolean;
  emptyColumnMode: "show" | "collapse" | "hide";
  /**
   * The person chose the empty-column mode in the DisplayChoices filter, so it
   * outranks the store setting and is what the saved view persists.
   */
  emptyColumnModeTouched: boolean;
  /** Accent colour per epic subtree, derived from the epic id. On by default. */
  epicColors: boolean;
  collapsedStatuses: Set<FactoryStatus>;
  expandedEmptyStatuses: Set<FactoryStatus>;
  /** Native epics whose child tickets the reader hid. Presentation only. */
  collapsedEpicIds: Set<string>;
  /** Epics the reader expanded despite the reduced closed-column default. */
  expandedEpicIds: Set<string>;
  /** Workspace/board the collapse set belongs to; another scope starts expanded. */
  collapsedEpicScope: string;
  lastRefreshAt: number | null;
  lastRefreshError: string | null;
  lastCreatedTicket: { id: string; workspaceId: string; key: number } | null;
  draftOpen: boolean;
  draftDiscardOpen: boolean;
  draftSaving: boolean;
  /** Exact destination store for this create draft; immutable while saving. */
  draftWorkspaceId: string;
  editingCardId: string | null;
  editingCardBase: FactoryCard | null;
  draftTitle: string;
  /** Loaded from the full ticket body; null while an edit form is still reading it. */
  draftDescriptionBase: string | null;
  draftDescription: string;
  draftNotes: string;
  draftStatus: FactoryStatus;
  draftPriority: FactoryPriority;
  draftLabels: string;
  draftAgentId: string;
  draftSessionKey: string;
  /** Primary repository selected for this ticket. */
  draftRepository: string;
  /** Managed isolation choice paired with the repository. */
  draftWorktreeMode: "managed" | "none";
  /** Effective delivery intent override; empty inherits store policy. */
  draftIntegrationChoice: "merge" | "pull_request" | "none" | "";
  /** Draft task-result verification override; null inherits the defaults. */
  draftRequireVerification: boolean | null;
  /** Draft Git integration override; null inherits the defaults. */
  draftRequireIntegration: boolean | null;
  /** Ticket worktree path; only editable while editing an existing ticket. */
  draftWorktree: string;
  /** Branch recorded with the worktree; empty clears it. */
  draftWorktreeBranch: string;
  draftTemplateId: FactoryTemplateId | "";
  draftCommentBody: string;
  detailCardId: string | null;
  /** A ticket opened from a link that the current snapshot does not carry. */
  detailFallbackCard: FactoryCard | null;
  detailTab: "overview" | "activity" | "progress" | "session" | "details";
  detailCommentBody: string;
  detailCommentDrafts: Map<string, string>;
  /**
   * Actions running on one ticket. The membership set below stays the fast
   * "is busy" answer; this map additionally names the action, so a duplicate
   * intent can join its promise and a different one can be reported instead of
   * silently dropped (ob-3i5.226.5).
   */
  cardActions: Map<string, FactoryCardAction>;
  busyCardIds: Set<string>;
  selectedCardIds: Set<string>;
  bulkDialog: FactoryBulkDialog | null;
  bulkSaving: boolean;
  /** Completed, skipped (in flight elsewhere) and conflicted records of a batch. */
  bulkResult: {
    completed: number;
    skipped: number;
    conflicts: number;
    total: number;
  } | null;
  scopeDialog: FactoryScopeDialog | null;
  transitionDialog: FactoryTransitionDialog | null;
  repositoryStartDialog: FactoryRepositoryStartDialog | null;
  /** Last epic cascade report; cleared when another assignment starts. */
  cascadeResult: CascadeOutcome | null;
  draggedCardId: string | null;
  dragOverStatus: FactoryStatus | null;
  dragBeforeCardId: string | null;
  /**
   * Session a manual Start created while the view stayed on the board
   * (auto-open disabled or no host session opener). Absent means no notice.
   */
  startedSession: { ticketId: string; sessionKey: string } | null;
};
