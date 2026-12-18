/** Public scheduler service contracts and dependency seams. */

import type { ParkedWorktreeReservation } from "../../shared/scheduler-ranking.ts";
import type { PassCard, SchedulerAdmissionStatus } from "../../shared/scheduler-pass.ts";
import type { SchedulerSnapshotIdentity, SelectionScope } from "../../shared/scheduler-lifecycle.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { DepartureArchivePolicy } from "../../shared/scheduler-executor.ts";
import type { SchedulerHostCapabilities, SchedulerRuntimeLike } from "./scheduler-host.ts";
import type { ManagedWorktreeInventoryEntry } from "./worktree-retirement.ts";
import type { inspectWorktreeRetirement } from "./worktree-retirement.ts";
import type { cleanupSchedulerSessions } from "./scheduler-session-cleanup.ts";
import type { NudgePolicyConfig } from "../../shared/nudge-policy.ts";
import type { SchedulerIntent, SchedulerStateStore } from "./scheduler-state.ts";
import type { SessionWorkspacePolicy } from "../../shared/session-workspace.ts";
import type { TicketSessionClaim } from "../../shared/session-launch.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { FactorySchedulerCronService, SchedulerAutomationStatus } from "./scheduler-automation-declare.ts";
import type { SchedulerLastScan, SchedulerScanReport } from "./scheduler-last-scan.ts";
import type { SchedulerLaunchConfirmation, SchedulerLaunchReceipt } from "./scheduler-launch-receipt.ts";
import type { DeliveryPolicyState, DeliveryRequirements } from "../delivery/delivery-policy.ts";
import type { DeliveryPhasePlan } from "./scheduler-delivery.ts";
import type { RecoveryPlan, RecoveryTicketSummary } from "./scheduler-recovery.ts";
import type { ProviderRecoveryPlan } from "./scheduler-provider-recovery.ts";
import type { TicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import type { PromptBoardContext, PromptPluginContext } from "../../shared/prompt-context.ts";
import type { ReconcilerConfirmations } from "./reconciler-confirmations.ts";
import type { SchedulerReconcilerReceipt, SchedulerReconcilerPlan } from "./scheduler-reconciler.ts";
import type { ObservePullRequestResult } from "../delivery/pull-request-observation.ts";
import type {
  NativeAutoArchiveState,
  NativeAutoFixState,
  NativeAutoMergeState,
} from "../delivery/delivery-reconciler.ts";
import type { DeliveryCommandRunner } from "../delivery/delivery-integration-host.ts";
import type { RepositoryAutoMergePrerequisites } from "../delivery/repository-auto-merge.ts";
import type { PrObservationEntry } from "./pr-observation-store.ts";

export interface SchedulerConfigLike {
  readonly enabled: boolean;
  readonly capacity: number;
  readonly pollIntervalMs: number;
  readonly noCheckout?: { readonly maxConcurrent: number };
  readonly nudge?: NudgePolicyConfig;
  readonly recovery?: { readonly autoBlockOnExhaustion?: boolean };
}


export type SchedulerStatusState =
  | "disabled"
  | "idle"
  | "playing"
  | "paused"
  | "waiting"
  | "blocked"
  | "error";


export interface SchedulerStatus {
  readonly state: SchedulerStatusState;
  readonly reason?: string;
  /** Durable operator choice, distinct from the current operational state. */
  readonly intent?: SchedulerIntent["state"] | null;
  readonly workspaceId?: string;
  /** Start time of the current scheduling intent; older scans are not authoritative. */
  readonly startedAt?: string;
  readonly boardFilter?: string;
  readonly allBoards?: boolean;
  /** Exact board snapshot identity used for this projection. */
  readonly snapshot?: SchedulerSnapshotIdentity;
  /** Configured scheduler capacity; this is never reduced persistently. */
  readonly capacity: number;
  /** Current temporary cap, distinct from configured capacity. */
  readonly effectiveCapacity?: number;
  /**
   * Authoritative in_progress tracked entries after shared-session deduplication.
   * Retained lifecycle identity outside in_progress is not reported as usage.
   */
  readonly tracked: number;
  /** Active in_progress entries whose authoritative status was confirmed. */
  readonly confirmedTracked: number;
  /** Recent post-launch entries protected by the bounded consistency window. */
  readonly unconfirmedTracked: number;
  /** Retained lifecycle entries that do not currently consume implementation capacity. */
  readonly staleTracked: number;
  /** Eligible tickets the pass selected for launch within its free slots. */
  readonly pending: number;
  /**
   * Free implementation slots: capacity minus in_progress tracked tickets, live
   * reservations and launches from other instances. Same accounting as the pass.
   */
  readonly availableSlots: number;
  readonly heldByOtherInstances: number;
  readonly reservations: number;
  readonly launches: number;
  readonly failures: number;
  /** Selection and destination decisions for this pass, using one shared vocabulary. */
  readonly admissions?: readonly SchedulerAdmissionStatus[];
  /** Actionable failures grouped by the exact operator-facing reason. */
  readonly failureBreakdown?: readonly { readonly reason: string; readonly count: number }[];
  readonly parked?: readonly ParkedWorktreeReservation[];
  readonly lastPassAt?: string;
  readonly nextPassInMs?: number;
  readonly capabilities?: SchedulerHostCapabilities;
  /** Converged state of the one automation declared by Factory. */
  readonly automation?: SchedulerAutomationStatus;
  /** Departures whose session was kept open by the archive guard. */
  readonly archiveSkips?: readonly { readonly id: string; readonly reason: string }[];
  readonly reconciliationFailures?: readonly { readonly id: string; readonly reason: string }[];
  /** Current-pass authoritative absence and cleanup outcomes. */
  readonly missingConfirmed?: number;
  readonly pruned?: number;
  readonly reconciliationUnreadable?: number;
  readonly sharedSessionCollisions?: readonly {
    readonly sessionKey: string;
    readonly ticketIds: readonly string[];
  }[];
  /** Candidates rejected by the current pass, with an operator-facing reason. */
  readonly skipped?: readonly { readonly id: string; readonly reason: string }[];
  readonly dependencyUnblock?: {
    readonly planned: number;
    readonly released: number;
    readonly consumed: number;
    readonly waiting: number;
    readonly conflicted: number;
    readonly failed: number;
    readonly skipped: number;
  };
  /** Visible delivery handoffs, including explicit/human waits and blockers. */
  readonly delivery?: {
    readonly plans: readonly DeliveryPhasePlan[];
    readonly dispatches: number;
    readonly reconcilerPlans?: readonly SchedulerReconcilerPlan[];
  };
  readonly reconciler?: {
    readonly mode: "off" | "observe" | "apply";
    readonly maxTransitionsPerPass: number;
    readonly applied: number;
  };
  readonly reconcilerReceipts?: readonly SchedulerReconcilerReceipt[];
  readonly recovery?: {
    readonly plans: readonly (RecoveryPlan | ProviderRecoveryPlan)[];
    readonly sends: number;
    readonly escalations: number;
    readonly summaries?: readonly RecoveryTicketSummary[];
  };
  readonly launchReceipts?: readonly SchedulerLaunchReceipt[];
  readonly launchReceiptCursor?: number;
  /** Last failed state write; a later successful write clears it. */
  readonly persistError?: { readonly at: string; readonly reason: string };
  /** Summary of the most recent scan; stays visible, aging, when scans stop. */
  readonly lastScan?: SchedulerLastScan;
}

/** The delivery evidence subset the scheduler needs, read through the plugin. */
export interface SchedulerDeliveryStatus {
  readonly headSha?: string;
  readonly targetSha?: string;
  readonly requirements?: DeliveryRequirements;
  readonly check?: {
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly text: string;
    readonly author?: string;
    readonly commentId?: string;
  };
  readonly review?: {
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly text: string;
    readonly author?: string;
    readonly commentId?: string;
    readonly createdAt?: string;
    readonly override?: boolean;
  };
  readonly agentReview?: SchedulerDeliveryStatus["review"];
  readonly humanReview?: SchedulerDeliveryStatus["review"];
  readonly effectiveReview?: SchedulerDeliveryStatus["review"];
  readonly reviewRound?: number;
  readonly reviewMaxRounds?: number;
  readonly blockers?: readonly string[];
  readonly readinessRevision?: string;
  readonly pullRequestObservation?: ObservePullRequestResult;
  readonly handledReviewIds?: readonly string[];
  readonly handledThreadIds?: readonly string[];
  readonly publicationHeadCovered?: boolean;
  readonly nativeAutoFix?: NativeAutoFixState;
  readonly nativeAutoMerge?: NativeAutoMergeState;
  readonly nativeAutoArchive?: NativeAutoArchiveState;
  readonly lastObservedAt?: string;
  readonly nextPollAt?: string;
}

export interface FactorySchedulerDeps {
  readonly phaseDispatcher?: TicketPhaseDispatcher;
  readonly config: SchedulerConfigLike;
  /** Gateway-local rollout switch and per-pass transition cap. */
  readonly deliveryReconciler: {
    readonly mode: "off" | "observe" | "apply";
    readonly maxTransitionsPerPass: number;
  };
  readonly reconcilerConfirmations?: ReconcilerConfirmations;
  readonly deliveryGithub?: {
    readonly botAllowlist: readonly string[];
    readonly maxCallsPerPass: number;
    readonly delegatedPollIntervalMinutes?: number;
  };
  readonly readNativeAutoFix?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly fresh?: boolean;
  }) => Promise<NativeAutoFixState | undefined>;
  readonly prObservations?: {
    read(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl?: string;
      readonly now?: Date | string | number;
    }): Promise<PrObservationEntry | undefined>;
    recordSuccess(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl: string;
      readonly observation: Extract<ObservePullRequestResult, { readonly ok: true }>["observation"];
      readonly revision: string;
      readonly now?: Date | string | number;
      readonly pollIntervalMinutes?: number;
    }): Promise<PrObservationEntry>;
    recordNativeAutoFix?(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl: string;
      readonly nativeAutoFix: NativeAutoFixState;
      readonly baselineCurrentFeedback?: boolean;
      readonly now?: Date | string | number;
    }): Promise<PrObservationEntry>;
    recordNativeAutoMerge?(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl: string;
      readonly nativeAutoMerge: NativeAutoMergeState;
      readonly now?: Date | string | number;
    }): Promise<PrObservationEntry>;
    recordNativeAutoArchive?(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl: string;
      readonly nativeAutoArchive: NativeAutoArchiveState;
      readonly now?: Date | string | number;
    }): Promise<PrObservationEntry>;
    recordFailure(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl: string;
      readonly kind?: "unavailable" | "rate_limited" | "not_found";
      readonly retryAfterSeconds?: number;
      readonly now?: Date | string | number;
    }): Promise<PrObservationEntry>;
    readRepositoryAutoMerge(input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly pullRequestUrl: string;
      readonly repositoryRoot: string;
      readonly targetBranch: string;
      readonly run: DeliveryCommandRunner;
      readonly now?: Date | string | number;
    }): Promise<RepositoryAutoMergePrerequisites>;
  };
  readonly runDeliveryCommand?: DeliveryCommandRunner;
  readonly observePullRequest?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly repositoryRoot: string;
    readonly pullRequestUrl: string;
  }) => Promise<ObservePullRequestResult>;
  readonly markPrObservationHandled?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly reviewIds?: readonly string[];
    readonly threadIds?: readonly string[];
  }) => Promise<unknown>;
  /** The existing guarded delivery status writer, exposed to the local scheduler. */
  readonly applyDeliveryReconciliation?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly expectedStatus: "in_progress" | "in_review" | "ready_to_integrate" | "blocked";
    readonly expectedAssignee: string;
    readonly status: "in_progress" | "ready_to_integrate" | "blocked";
    readonly expectedPolicyRevision: string;
    readonly expectedReadinessRevision?: string;
    readonly expectedHeadSha: string;
  }) => Promise<void>;
  readonly group?: string;
  /** Host claim serializing resolve+create per ticket identity. */
  readonly sessionClaim?: TicketSessionClaim;
  readonly groupFor?: (workspaceId: string) => string | undefined;
  readonly nudgeFor?: (workspaceId: string) => NudgePolicyConfig;
  /** Effective delivery-nudge wrapper: dashboard override, plugin value, default. */
  readonly deliveryNudgeFor?: (workspaceId: string) => string | undefined;
  /** Effective retained-session wake-up envelope for the workspace. */
  readonly wakeUpFor?: (workspaceId: string) => string | undefined;
  readonly promptBoardFor?: (
    workspaceId: string,
    ticketId: string,
    policy?: DeliveryPolicyState,
  ) => Promise<PromptBoardContext>;
  readonly promptPlugin?: PromptPluginContext;
  readonly workspaceIds: readonly string[] | (() => readonly string[]);
  readonly agentIds: readonly string[] | null;
  readonly store: SchedulerStateStore;
  readonly reconcileCustody?: (workspaceId: string, issueId: string, repositoryRoot: string, restore: boolean) =>
    ReturnType<typeof import("./worktree-custody.ts").reconcileTicketCustody>;
  readonly readCards: (workspaceId: string) => Promise<readonly PassCard[]>;
  readonly readSnapshotIdentity?: (workspaceId: string) => SchedulerSnapshotIdentity | undefined;
  readonly readLinks: (workspaceId: string) => Promise<SessionLinkIndex>;
  readonly readReadiness?: (workspaceId: string) => { readyIds?: readonly string[]; readyError?: string };
  readonly readDeliveryPolicy?: (workspaceId: string) => Promise<DeliveryPolicyState>;
  readonly readAutoIntegrate?: (workspaceId: string) => Promise<boolean>;
  /**
   * In-process delivery evidence read. The trusted-only Gateway request surface
   * is unavailable to locally installed plugins, so the scheduler must not
   * depend on it for the status that decides every integration dispatch.
   */
  readonly readDeliveryStatus?: (workspaceId: string, ticketId: string) => Promise<SchedulerDeliveryStatus | undefined>;
  /** Read-only Gateway inventory used to release stale-reservation parking. */
  readonly readWorktreeInventory?: () => Promise<readonly ManagedWorktreeInventoryEntry[]>;
  /** Read-only snapshot/target ancestry assistance; injectable for fixtures. */
  readonly inspectRetirement?: (
    input: Parameters<typeof inspectWorktreeRetirement>[0],
  ) => Promise<ParkedWorktreeReservation["repair"]>;
  /** Host preflight for a separate agent review execution. */
  readonly reviewCapability?: () => Promise<boolean>;
  readonly runtime?: SchedulerRuntimeLike;
  readonly repository?: Pick<FactoryRepository, "body" | "write"> &
    Partial<Pick<FactoryRepository, "comments" | "readFresh">>;
  readonly workspaceRoot?: (workspaceId: string) => string;
  readonly invalidate?: (workspaceId: string) => void;
  /**
   * Managed-worktree policy advertised by the plugin config. A backend launch
   * resolves the same plan as a browser launch, so it must not carry its own.
   */
  readonly workspacePolicy?: SessionWorkspacePolicy;
  readonly closeCompletedEpics?: (workspaceId: string, scope: SelectionScope, isCurrent: () => boolean) => Promise<void>;
  readonly cleanupOrphanSessionsFor?: (workspaceId: string) => boolean;
  readonly unblockWhenDependenciesClosedFor?: (workspaceId: string) => boolean;
  readonly resolveCleanupTicket?: Parameters<typeof cleanupSchedulerSessions>[0]["resolveTicket"];
  /**
   * Per-dashboard capacity for one store. The plugin value stays the global
   * cap, so a store value can only narrow the pass capacity.
   */
  readonly capacityFor?: (workspaceId: string) => number;
  /** Per-dashboard worktree policy for one store; resolved per pass. */
  readonly workspacePolicyFor?: (workspaceId: string) => SessionWorkspacePolicy;
  readonly now?: () => number;
  readonly randomSeed?: () => string;
  readonly log?: (message: string) => void;
  readonly onChange?: (status: SchedulerStatus) => void;
  /** The plugin generation remains authoritative after asynchronous startup. */
  readonly isCurrent?: () => boolean;
  /**
   * Read per pass, not once at load: the operator's
   * `sessions.archiveOnDeparture` switch applies without a plugin reload.
   */
  readonly archivePolicy?: (workspaceId: string) => DepartureArchivePolicy;
  /** Service-owned declaration reconciliation; failures are reported in status. */
  readonly reconcileAutomation?: (ctx: SchedulerServiceContext) => Promise<SchedulerAutomationStatus>;
  /** Read-only automation inspection; never mutates the declared job. */
  readonly inspectAutomation?: (ctx: SchedulerServiceContext) => Promise<SchedulerAutomationStatus>;
}

export interface FactorySchedulerControl {
  status(): SchedulerStatus;
  start(input: { readonly workspaceId: string; readonly boardFilter: string }): Promise<SchedulerStatus>;
  pause(): Promise<SchedulerStatus>;
  confirmLaunch(input: SchedulerLaunchConfirmation): Promise<SchedulerStatus>;
  /** Merge the scheduled dispatcher's run into the last-scan summary. */
  reportScan(report: SchedulerScanReport): Promise<SchedulerStatus>;
  /**
   * Fresh read-only automation health for a focus/presentation refresh. It never
   * declares, repairs or re-enables the job, and throws when the read fails so
   * the page keeps its last known state.
   */
  checkAutomation(): Promise<SchedulerAutomationStatus>;
}

export interface FactorySchedulerService extends FactorySchedulerControl {
  /** Test seam: one pass, no timer. */
  tick(): Promise<SchedulerStatus>;
  /** Resolves true only when this generation completed startup as the active owner. */
  startService(ctx: SchedulerServiceContext): Promise<boolean>;
  stopService(): Promise<void>;
  readonly registration: {
    readonly id: string;
    readonly apiVersion: 2;
    readonly start: (ctx: SchedulerServiceContext) => Promise<void>;
    readonly stop: () => Promise<void>;
  };
}

export interface SchedulerServiceContext {
  readonly scheduler: SchedulerTimer;
  readonly getCron?: () => FactorySchedulerCronService | undefined;
  /** Internal marker used by Automatic start reconciliation. */
  readonly repair?: boolean;
}

/** The slice of `PluginServiceSchedulerV1` this service uses. */
export interface SchedulerTimer {
  readonly signal: AbortSignal;
  schedule(params: {
    readonly id: string;
    readonly everyMs?: number;
    readonly delayMs?: number;
    readonly mode?: "replace" | "earliest";
    readonly run: () => void | Promise<unknown>;
  }): { readonly cancel: () => void; readonly stop: () => Promise<void> };
}
