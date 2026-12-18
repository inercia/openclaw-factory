import { ReadPathMetrics } from "../store/read-path-metrics.ts";
import type { PromptTemplateKey } from "../../shared/dashboard-prompt-keys.ts";
import type { DeliveryEvidenceHost } from "../delivery/delivery-evidence-writer.ts";
import type { DeliveryIntegrationCoordinator } from "../delivery/delivery-integration.ts";
import type { DashboardSettingsPatch, DashboardSettingsResolution } from "../store/dashboard-settings.ts";
import type { DiscoveredStoreCandidate, DiscoverySnapshot } from "../store/discovery.ts";
import type { FactoryRepository } from "../store/repository.ts";
import type { RepositoryDiscoveryResult } from "../store/repository-discovery.ts";
import type { TicketOperations } from "../delivery/ticket-operations.ts";
import type { FactoryWriteResult } from "../store/runner.ts";
import type { FactoryStoreTransport } from "../store/store-client.ts";
import type { FactorySnapshotService } from "../store/snapshots.ts";
import type { FactoryStartupPreflight } from "../store/startup-preflight.ts";
import type { StoreMetadataPatch } from "../store/store-metadata.ts";
import type { ManagedWorktreePreflight, ManagedWorktreePreflightInput, WorktreeInspection, WorktreeInput } from "../scheduler/worktree.ts";
import type { WorkspaceDisplay, WorkspaceRegistry } from "../store/workspaces.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import type { DeliveryReadiness } from "../delivery/delivery-record-state.ts";
import type { TicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import type { GatewayRequestAuthorityV1 } from "openclaw/plugin-sdk/gateway-request-authority";
import type { HumanReviewRegistry } from "../delivery/human-review-registry.ts";
import type { ReconcilerConfirmations } from "../scheduler/reconciler-confirmations.ts";

export interface FactoryViewerGatewayHost {
  registerGatewayMethod(
    method: string,
    handler: (request: FactoryViewerRequest) => Promise<void> | void,
    options?: { readonly scope?: string },
  ): void;
}

export interface FactoryViewerRequest {
  readonly params?: unknown;
  readonly client?: {
    readonly connect?: { readonly scopes?: readonly string[] };
  };
  respond(ok: boolean, payload?: unknown, error?: { code: string; message: string }): void;
}

export interface FactoryViewerCaller {
  readonly scopes: readonly string[];
  /** Host-admitted authority; callers never supply this through RPC params. */
  readonly authority?: GatewayRequestAuthorityV1;
}

export interface FactoryViewerAuthorizer {
  /** Workspace IDs this caller may read. Re-evaluated after asynchronous work. */
  allowedWorkspaces(
    caller: FactoryViewerCaller,
  ): Promise<readonly string[]> | readonly string[];
}


/** Delivery read surface shared with the Gateway-owned scheduler. */
export interface GatewayDeliveryState {
  readCachedDelivery(
    workspaceId: string,
    issueId: string,
    override?: DeliverySourceOverride,
    options?: { readonly refresh?: boolean },
  ): Promise<{
    readonly policy: DeliveryPolicyState;
    readonly row: Record<string, unknown>;
    readonly readiness: DeliveryReadiness;
  }>;
}
export interface FactoryWriteSettings {
  readonly enabled: boolean;
  readonly allowDelete: boolean;
  readonly repairAssignees?: boolean;
  /** Configured workspace ids, or ["*"] for every configured workspace. */
  readonly workspaces: readonly string[];
}

interface RecoveryCompletionStore {
  register(key: string, value: unknown): Promise<void>;
  delete(key: string): Promise<void>;
  entries(): Promise<readonly { key: string; value: unknown }[]>;
}

export interface FactoryViewerGatewayOptions {
  readonly reconcilerConfirmations?: ReconcilerConfirmations;
  readonly api: FactoryViewerGatewayHost;
  readonly recoveryWorktreesRoot?: string;
  readonly recoveryCompletionIntervalMs?: number;
  /** Receives the delivery read surface so a Gateway-owned service can reuse it. */
  readonly onDeliveryState?: (delivery: GatewayDeliveryState) => void;
  /** Reuses the guarded integration write inside the local plugin runtime. */
  readonly onDeliveryIntegration?: (
    integrate: (params: Record<string, unknown>) => Promise<unknown>,
  ) => void;
  /** Reuses the Gateway's guarded status/evidence path for scheduler reconciliation. */
  readonly onDeliveryStatusTransition?: (
    transition: (input: {
      readonly workspaceId: string;
      readonly ticketId: string;
      readonly expectedStatus: "in_progress" | "in_review" | "ready_to_integrate" | "blocked";
      readonly expectedAssignee: string;
      readonly status: "in_progress" | "ready_to_integrate" | "blocked";
      readonly expectedPolicyRevision: string;
      readonly expectedReadinessRevision?: string;
      readonly expectedHeadSha: string;
    }) => Promise<void>,
  ) => void;
  /** Authoritative host-owned ticket phase dispatcher. */
  readonly phaseDispatcher?: TicketPhaseDispatcher;
  readonly recoveryCompletionStore?: RecoveryCompletionStore;
  readonly observeRecoveryRun?: (runId: string) => Promise<boolean>;
  readonly registerRecoveryCompletion?: (start: () => Promise<void>, stop: () => Promise<void>) => void;
  /** Host lock serializing one ticket's session resolve+create. */
  readonly sessionClaim?: {
    acquire(identity: string): Promise<{ readonly held: boolean; release(): Promise<void> }>;
  };
  readonly registry: WorkspaceRegistry;
  readonly snapshots: FactorySnapshotService;
  /** The single store seam; reads, bodies and writes all go through it. */
  readonly repository: FactoryRepository;
  /** Plugin settings used only to fill missing keys in a verified store. */
  readonly deliveryDefaults?: import("../delivery/delivery-policy.ts").DeliveryPolicy;
  /** Present only when the plugin enabled mutations (docs/reference/security.md). */
  readonly writes?: FactoryWriteSettings;
  /** How sessions started for ticket work appear in the sidebar and where they run. */
  readonly sessions?: {
    /** Resolved sidebar group; empty or absent means ungrouped. */
    readonly group?: string;
    /** A manual Start opens its new session; the scheduler never does. */
    readonly openAfterStart?: boolean;
    /** Managed worktree policy; `off` keeps the ticket directory or agent default. */
    readonly worktree?: "off" | "auto" | "required";
    readonly worktreeBaseRef?: string;
    readonly worktreeName?: string;
  };
  readonly scheduler?: {
    readonly enabled: boolean;
    readonly capacity: number;
    readonly pollIntervalMs: number;
  };
  /**
   * The Gateway-owned scheduler. Absent on hosts without a runtime keyed store,
   * in which case the control methods are not registered at all.
   */
  readonly schedulerControl?: {
    status(): unknown;
    start(input: { readonly workspaceId: string; readonly boardFilter: string }): Promise<unknown>;
    pause(): Promise<unknown>;
    confirmLaunch(input: import("../scheduler/scheduler-launch-receipt.ts").SchedulerLaunchConfirmation): Promise<unknown>;
    reportScan(report: import("../scheduler/scheduler-last-scan.ts").SchedulerScanReport): Promise<unknown>;
    /** Read-only fresh automation health; registered with operator.read. */
    checkAutomation?(): Promise<unknown>;
  };
  readonly prompts?: Partial<Readonly<Record<PromptTemplateKey, string>>> & {
    readonly actions?: readonly {
      readonly icon?: string;
      readonly title: string;
      readonly text: string;
      readonly confirm: boolean;
    }[];
  };
  readonly columns?: {
    readonly hidePinnedAndHookedWhenEmpty: boolean;
    readonly autoCollapseEmpty: boolean;
  };
  /**
   * Store display metadata for the switcher (ob-gqo.1 supplies the read; this
   * ticket supplies the projection). A store without metadata keeps its
   * directory name, and a failing read never hides the store list.
   */
  readonly stores?: {
    display(
      workspaceId: string,
    ): Promise<Partial<WorkspaceDisplay> | undefined> | Partial<WorkspaceDisplay> | undefined;
    update?(workspaceId: string, patch: StoreMetadataPatch): Promise<WorkspaceDisplay>;
  };
  /**
   * Per-dashboard settings: store value > plugin config > built-in default.
   * Absent keeps every message unchanged and registers no settings method.
   */
  readonly dashboard?: {
    read(workspaceId: string): Promise<DashboardSettingsResolution>;
    update?(
      workspaceId: string,
      patch: DashboardSettingsPatch,
    ): Promise<DashboardSettingsResolution>;
  };
  readonly refreshDiscovery?: () => Promise<void>;
  readonly discovery?: () => DiscoverySnapshot;
  readonly storeBootstrap?: {
    bootstrap(): Promise<import("../../shared/store-bootstrap.ts").FactoryStoreBootstrapResult>;
  };
  readonly storeAdoption?: {
    list(): readonly DiscoveredStoreCandidate[];
    adopt(input: { workspaceId: string; fingerprint: string }): Promise<DiscoveredStoreCandidate>;
    ignore(input: { workspaceId: string; fingerprint: string }): Promise<DiscoveredStoreCandidate>;
    forget(input: { workspaceId: string }): Promise<void>;
  };
  /**
   * Per-ticket single-flight reads and serialized writes. Absent keeps the
   * previous behaviour; the store guard is authoritative either way.
   */
  readonly ticketOperations?: TicketOperations;
  /** Allowlisted write runner; required when writes are enabled. */
  readonly writer?: {
    write(
      workspaceId: string,
      request: import("../store/write-commands.ts").FactoryWriteRequest,
    ): Promise<FactoryWriteResult>;
  };
  /** Test seam and trusted runtime access for the admitted operator authority. */
  readonly readRequestAuthority?: () => GatewayRequestAuthorityV1 | undefined;
  /** Durable proof that a comment was written by the authenticated review RPC. */
  readonly humanReviewRegistry?: HumanReviewRegistry;
  /** Sends an idempotent prompt to the exact retained primary session. */
  readonly notifyHumanReview?: (input: {
    readonly sessionKey: string;
    readonly message: string;
    readonly idempotencyKey: string;
  }) => Promise<{ readonly runId?: string }>;
  /**
   * Defaults to configured workspaces admitted by current Gateway authority;
   * the sole configured workspace keeps a scope-only legacy fallback.
   */
  readonly authorizer?: FactoryViewerAuthorizer;
  readonly schemaVersion?: number;
  readonly repair?: {
    request(method: string, params: Record<string, unknown>): Promise<unknown>;
    log(message: string): void;
  };
  /** Test seam for recorded-worktree verification; production uses git. */
  readonly inspectWorktree?: (input: WorktreeInput) => Promise<WorktreeInspection>;
  /** Test seam for resolving the source checkout of managed worktrees. */
  readonly resolveWorktreeSourceRoot?: (root: string) => Promise<string>;
  /** Test seam for primary checkout validation. */
  readonly validateRepositoryPath?: (path: string) => Promise<string>;
  /** Gateway-owned bounded repository discovery; absent keeps the method unregistered. */
  readonly listRepositories?: (input: {
    readonly workspaceId: string;
    readonly refresh: boolean;
  }) => RepositoryDiscoveryResult | Promise<RepositoryDiscoveryResult>;
  /** Test seam for the leftover managed worktree preflight. */
  readonly preflightManagedWorktree?: (
    input: ManagedWorktreePreflightInput,
  ) => Promise<ManagedWorktreePreflight>;
  /** Host-verified capability preflight; absent is unavailable, never inferred. */
  readonly reviewAgentCapability?: () => Promise<boolean> | boolean;
  /** Shared, process-local delivery coordinator. Missing means capability unavailable. */
  readonly integrationCoordinator?: DeliveryIntegrationCoordinator;
  /**
   * Trusted Gateway request used only by post-integration cleanup
   * (ob-3i5.110.31). Absent keeps the retained session and worktree and reports
   * why; it never falls back to a filesystem or store write.
   */
  readonly cleanupRequest?: (
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly scopes?: readonly string[] },
  ) => Promise<unknown>;
  /** Host that verifies Git facts for the supported evidence writer. */
  readonly deliveryEvidenceHost?: DeliveryEvidenceHost;
  /** Retained provider observation for a ticket with an exact publication binding. */
  readonly readPullRequestObservation?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
  }) => Promise<import("../scheduler/pr-observation-store.ts").PrObservationEntry | undefined>;
  /** Provider bot identities allowed to produce actionable PR feedback. */
  readonly deliveryGithubBotAllowlist?: readonly string[];
  /** Resolves the durable primary session link without trusting request JSON. */
  readonly resolvePrimarySession?: (input: {
    readonly workspaceId: string;
    readonly issueId: string;
    /** The ticket's validated primary repository; absent stays unverified. */
    readonly repositoryRoot?: string;
  }) => Promise<(import("../delivery/delivery-evidence.ts").DeliveryPrimarySession & {
    readonly actor?: string;
    readonly runId?: string;
    readonly hasActiveRun?: boolean;
    readonly status?: string;
    readonly runStateError?: string;
    readonly ambiguous?: boolean;
    readonly reviewer?: {
      readonly sessionKey: string;
      readonly agentId?: string;
      readonly actor?: string;
      readonly runId?: string;
      readonly hasActiveRun?: boolean;
      readonly status?: string;
      readonly runStateError?: string;
    };
    readonly reviewerAmbiguous?: boolean;
  }) | undefined> |
    (import("../delivery/delivery-evidence.ts").DeliveryPrimarySession & {
      readonly actor?: string;
      readonly runId?: string;
      readonly hasActiveRun?: boolean;
      readonly status?: string;
      readonly runStateError?: string;
      readonly ambiguous?: boolean;
      readonly reviewer?: {
        readonly sessionKey: string;
        readonly agentId?: string;
        readonly actor?: string;
        readonly runId?: string;
        readonly hasActiveRun?: boolean;
        readonly status?: string;
        readonly runStateError?: string;
      };
      readonly reviewerAmbiguous?: boolean;
    }) | undefined;
  /**
   * Verifies or restores the durable worktree custody this ticket recorded.
   * Absent keeps the live-session-only behaviour.
   */
  readonly reconcileCustody?: (input: {
    readonly workspaceId: string;
    readonly issueId: string;
    readonly repositoryRoot: string;
    readonly restore: boolean;
  }) => Promise<{
    readonly state: "verified" | "unverified" | "skipped";
    readonly primary?: import("../delivery/delivery-evidence.ts").DeliveryPrimarySession;
    readonly message?: string;
  }>;
  readonly log?: { warn(message: string): void };
  readonly readQueueDepth?: () => { active: number; queued: number };
  /** Aggregate read-path counters; a process-local instance when absent. */
  readonly readPathMetrics?: ReadPathMetrics;
  /** Active store transport, reported in the snapshot diagnostics payload. */
  readonly storeTransport?: () => FactoryStoreTransport;
  /** Managed Dolt server state for the workspace, if server mode is on. */
  readonly readDoltServerState?: (workspaceId: string) => unknown;
  /** Bounded executable, version, server and identity check for one dashboard. */
  readonly startupPreflight?: FactoryStartupPreflight;
  /** Managed bd serve state for the workspace, when its lifecycle is enabled. */
  readonly readServeServerState?: (workspaceId: string) => unknown;
}

/** Persistence and host adapters used by delivery read-state construction. */
export type DeliveryStateOptions = Pick<
  FactoryViewerGatewayOptions,
  | "repository"
  | "reviewAgentCapability"
  | "deliveryEvidenceHost"
  | "humanReviewRegistry"
  | "resolvePrimarySession"
  | "reconcileCustody"
>;

/**
 * An operator-selected source worktree, accepted only when the primary session
 * has no verified worktree. It is re-verified like a session source and never
 * derived from branch naming alone.
 */
export interface DeliverySourceOverride {
  readonly worktreePath: string;
  readonly branch: string;
  readonly expectedSha: string;
  readonly reason?: string;
}
