/**
 * Browser-side DTOs for the read-only Factory viewer.
 *
 * These mirror the `factory.viewer.*` payloads (src/shared/gateway.ts) and nothing
 * else: no Workboard card contract, no execution/dispatch fields, no database
 * revision. Every reference is scoped by workspace plus native issue ID.
 */

export type ViewerHealth = "ok" | "stale" | "error";

export interface ViewerDeliveryPolicyState {
  readonly status: "initialized" | "uninitialized" | "invalid" | "unsupported_version";
  readonly revision?: string;
  readonly schemaVersion?: string;
  readonly policy?: {
    readonly integrationMode: "direct_merge" | "pull_request";
    readonly targetBranch: string;
    readonly review: {
      readonly required: boolean;
      readonly reviewer: "agent" | "human" | "either" | "both";
      readonly maxRounds: number;
      readonly independent: boolean;
      readonly agent?: string;
    };
    readonly pullRequest: {
      readonly merge: "manual" | "automatic";
      readonly method: "merge" | "squash" | "rebase";
    };
    readonly cleanup: { readonly afterIntegration: "manual" | "automatic" };
    readonly integration: {
      readonly execution: "manual" | "linked_session_prompt";
      readonly trigger: "explicit" | "automatic";
      readonly handoff?: "staged" | "inline";
      readonly recovery?: "agent" | "manual";
    };
  };
  readonly diagnostics?: readonly string[];
}

export interface ViewerDeliveryStatus {
  readonly headSha: string;
  /** Current target tip, used to detect that there is nothing to integrate. */
  readonly targetSha?: string;
  /** The effective requirements the read resolved for this ticket. */
  readonly requirements?: {
    readonly integration: boolean;
    readonly verification: boolean;
    readonly review: boolean;
    readonly diagnostic?: string;
  };
  readonly check?: {
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly text: string;
    readonly commentId: string;
    readonly createdAt: string;
    readonly author?: string;
    readonly override?: boolean;
  };
  readonly review?: ViewerDeliveryStatus["check"];
  readonly agentReview?: ViewerDeliveryStatus["check"];
  readonly humanReview?: ViewerDeliveryStatus["check"];
  readonly effectiveReview?: ViewerDeliveryStatus["check"];
  /** Derived from distinct older SHAs with an accepted effective FAILED result. */
  readonly reviewRound?: number;
  readonly reviewMaxRounds?: number;
  /** Exact scheduler/UI decision when a reconciler projection is available. */
  readonly reconcilerDecision?: {
    readonly action: "transition" | "dispatch" | "wait";
    readonly code?: string;
    readonly reason: string;
    readonly decisionSource?: "agent" | "human" | "human_override";
    readonly targetStatus?: string;
  };
  readonly rejectedReviews?: readonly {
    readonly commentId: string;
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly author?: string;
    readonly reason: string;
  }[];
  /** Newest record of that kind for a different commit, when the current one is absent. */
  readonly staleCheck?: ViewerDeliveryStatus["check"];
  readonly staleReview?: ViewerDeliveryStatus["check"];
  readonly integration?: {
    readonly mode: "direct_merge" | "pull_request" | "agent_assisted";
    readonly state: "pending" | "integrated" | "failed";
    readonly sourceSha: string;
    readonly resultingSha?: string;
    readonly targetBranch: string;
    readonly pullRequestUrl?: string;
    readonly failure?: string;
    readonly failureCode?: string;
    readonly conflictPaths?: readonly string[];
    readonly recovery?: import("./contracts.ts").DeliveryRecovery;
  };
  readonly publication?: {
    readonly publishingSessionKey: string;
    readonly requestId: string;
    readonly pullRequestUrl: string;
    readonly repositoryId: string;
    readonly sourceSha: string;
    readonly branch?: string;
    readonly workspacePath: string;
    readonly boundAt: string;
  };
  readonly nativeAutomations?: {
    readonly autoFix: {
      readonly state: "absent" | "enabled" | "disabled" | "unknown";
      readonly owner: "openclaw" | "factory";
    };
    readonly autoMerge: {
      readonly state: "absent" | "enabled" | "disabled" | "unknown";
      readonly owner: "openclaw" | "factory";
    };
    readonly autoArchive: {
      readonly state: "absent" | "enabled" | "disabled" | "unknown";
      readonly owner: "openclaw" | "factory";
    };
    readonly lastBlockReasons?: {
      readonly autoMerge?: string;
      readonly autoArchive?: string;
    };
  };
  readonly pullRequestObservation?: ViewerPullRequestObservationResult;
  readonly handledReviewIds?: readonly string[];
  readonly handledThreadIds?: readonly string[];
  readonly pullRequestFindings?: {
    readonly actionableUnhandledCount: number;
    readonly handledCount: number;
  };
  readonly publicationHeadCovered?: boolean;
  readonly lastObservedAt?: string;
  readonly nextPollAt?: string;
  readonly blockers: readonly string[];
  /** Structured counterparts of `blockers`, with the actions that resolve them. */
  readonly blockerDetails?: readonly ViewerDeliveryBlocker[];
  /** Opaque revision of these readiness facts; echo it back to a recovery call. */
  readonly readinessRevision?: string;
  readonly ready?: boolean;
  readonly blocked?: boolean;
  readonly ticketStatus?: string;
  readonly assignee?: string;
  /** Original refusal code/message when the read is projected as blocked. */
  readonly readError?: { readonly code: string; readonly message: string };
  readonly diagnostics: readonly { readonly code: string; readonly message: string }[];
  readonly legacy: boolean;
}

export interface ViewerPullRequestObservation {
  readonly url: string;
  readonly number: number;
  readonly repository: string;
  readonly base: string;
  readonly head: string;
  readonly headSha: string;
  readonly state: "open" | "closed" | "merged";
  readonly isDraft: boolean;
  readonly mergeable: string;
  readonly mergeStateStatus: string;
  readonly reviewDecision: string | null;
  readonly reviews: readonly {
    readonly id: string;
    readonly author: string | null;
    readonly authorAssociation: string | null;
    readonly state: string;
    readonly commitId: string | null;
    readonly submittedAt: string | null;
  }[];
  readonly threads: readonly {
    readonly id: string;
    readonly isResolved: boolean;
    readonly isOutdated: boolean;
    readonly path: string | null;
    readonly author: string | null;
    readonly firstComment: {
      readonly author: string | null;
      readonly authorAssociation: string | null;
      readonly body: string;
      readonly createdAt: string | null;
      readonly url: string | null;
    } | null;
  }[];
  readonly checks: readonly {
    readonly name: string;
    readonly state: string;
    readonly conclusion: string | null;
    readonly url: string | null;
  }[];
  readonly mergeCommitSha: string | null;
  readonly autoMerge?: { readonly enabledAt: string; readonly mergeMethod: string };
  readonly observedAt: string;
}

export type ViewerPullRequestObservationResult =
  | {
      readonly ok: true;
      readonly observation: ViewerPullRequestObservation;
      readonly revision: string;
    }
  | {
      readonly ok: false;
      readonly kind: "unavailable" | "rate_limited" | "not_found";
      readonly retryAfterSeconds?: number;
    };

/** One readiness blocker and the safe actions a UI may offer for it. */
export interface ViewerDeliveryBlocker {
  readonly code: string;
  readonly severity: "action_required" | "operator_required" | "informational";
  readonly message: string;
  readonly actions: readonly ViewerDeliveryRecoveryAction[];
}

export interface ViewerDeliveryRecoveryAction {
  readonly id:
    | "request_verification"
    | "retry_readiness"
    | "open_session"
    | "recover_source"
    | "request_review"
    | "request_integration"
    | "open_settings"
    | "open_dependency"
    | "ask_operator";
  readonly effect: "prompt" | "read" | "navigate" | "operator";
  readonly label: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly target?: "session" | "source" | "settings" | "dependency" | "ticket";
}

/**
 * Outcome of one recovery attempt. `accepted` means the request was sent (or
 * the read re-ran); it is never proof that the blocker is resolved.
 */
export interface ViewerDeliveryRecoveryResult {
  readonly action: string;
  readonly outcome: "accepted" | "running" | "rejected";
  readonly effect: "prompt" | "read";
  readonly blockerCode?: string;
  readonly sessionKey?: string;
  readonly sha?: string;
  readonly readinessRevision?: string;
  readonly feedback: {
    readonly tone: "info" | "success" | "warning";
    readonly title: string;
    readonly message: string;
  };
  readonly code?: string;
}

/**
 * The editable requirement settings of one ticket, as the delivery authority
 * resolves them: the ticket's own overrides, the board defaults it inherits,
 * and the one effective object every transition and read uses.
 */
export interface ViewerDeliveryRequirements {
  readonly policy: "initialized" | "uninitialized" | "invalid";
  readonly overrides: {
    readonly requireVerification?: boolean;
    readonly requireIntegration?: boolean;
  };
  readonly board: {
    readonly id?: string;
    readonly requireVerification?: boolean;
    readonly requireIntegration?: boolean;
  };
  readonly requirements?: {
    readonly verification: boolean;
    readonly integration: boolean;
    readonly review: boolean;
    readonly mode: "direct_merge" | "pull_request" | "none";
    readonly diagnostic?: string;
  };
}

/**
 * A worktree that could hold a ticket's implementation when no verified
 * worktree is linked to its primary session. Suggestions only: the operator
 * selects one and the backend re-verifies it before any integration.
 */
export interface ViewerDeliverySourceCandidate {
  readonly worktreePath: string;
  readonly branch: string;
  readonly headSha: string;
  readonly dirty: boolean;
}

export interface ViewerWorkspace {
  readonly id: string;
  /** Live verification of the configured store at workspace-list time. */
  readonly availability?: "available" | "unavailable";
  /** Path-free error for an unavailable configured store. */
  readonly availabilityError?: {
    readonly code: string;
    readonly message: string;
  };
  /** Verified Beads ticket prefix; browser-only syntax prefilter, not existence authority. */
  readonly linkPrefix?: string;
  readonly shape?: "store-root" | "checkout";
  /** Store display name; the gateway falls back to the directory name. */
  readonly name?: string;
  readonly icon?: string;
  readonly description?: string;
  readonly columns?: {
    readonly hideEmpty: boolean;
    readonly autoCollapseEmpty: boolean;
  };
  /** Which values the store sets itself; absent means inherited from the plugin. */
  readonly overrides?: {
    readonly name: boolean;
    readonly icon: boolean;
    readonly description: boolean;
    readonly hideEmpty: boolean;
    readonly autoCollapseEmpty: boolean;
  };
  readonly diagnostics?: readonly string[];
  /**
   * Per-dashboard settings a store overrides. Absent when this dashboard sets
   * no value, so the client keeps the plugin layer unchanged.
   */
  readonly dashboard?: {
    readonly prompts?: {
      readonly startWork?: string;
      readonly unblock?: string;
      readonly resumeWork?: string;
      readonly discuss?: string;
      readonly actions?: readonly {
        readonly icon?: string;
        readonly title: string;
        readonly text: string;
        readonly confirm: boolean;
      }[];
    };
    readonly sources?: Readonly<Record<string, "store" | "plugin" | "default">>;
    readonly diagnostics?: readonly string[];
  };
}

/** Store display metadata returned by the store update RPC. */
export interface ViewerStoreDisplay {
  readonly name: string;
  readonly icon: string;
  readonly description?: string;
  readonly columns: {
    readonly hideEmpty: boolean;
    readonly autoCollapseEmpty: boolean;
  };
  readonly overrides?: ViewerWorkspace["overrides"];
  readonly diagnostics?: readonly string[];
}

/** Partial store metadata write; `null` restores the inherited value. */
export interface StoreSettingsPatch {
  readonly name?: string | null;
  readonly icon?: string | null;
  readonly description?: string | null;
  readonly columns?: {
    readonly hideEmpty?: boolean | null;
    readonly autoCollapseEmpty?: boolean | null;
  };
}

export interface ViewerError {
  readonly code: string;
  readonly message: string;
}

export interface ViewerRow {
  readonly id: string;
  /** Set only by the browser aggregate projection. */
  readonly workspaceId?: string;
  readonly title: string;
  readonly issueType: string;
  readonly status: string;
  readonly priority: number;
  readonly labels: readonly string[];
  readonly assignee?: string;
  /** Session this ticket started work in, when one is linked. */
  readonly sessionKey?: string;
  /** Absolute directory the work belongs to, when the ticket declares one. */
  readonly workdir?: string;
  readonly repository?: string;
  /** Absolute git worktree the ticket wants its work in, when declared. */
  readonly worktree?: string;
  /** Branch recorded for that worktree; reported, never checked out. */
  readonly worktreeBranch?: string;
  /** Per-ticket managed worktree intent, from the `worktreeMode` metadata key. */
  readonly worktreeMode?: "managed" | "none";
  readonly integrationChoice?: "merge" | "pull_request" | "none";
  readonly integrationChoiceError?: string;
  /** Per-ticket task-result verification override; absent inherits defaults. */
  readonly requireVerification?: boolean;
  /** Per-ticket Git integration override; absent inherits defaults. */
  readonly requireIntegration?: boolean;
  readonly requirementError?: string;
  /** Base ref for that managed checkout, from `worktreeBaseRef`. */
  readonly worktreeBaseRef?: string;
  /** Name prefix for that managed checkout, from `worktreeName`. */
  readonly worktreeName?: string;
  /** True when the ticket opts out of automatic starts. */
  readonly manualOnly?: boolean;
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  /** Scheduler ownership token, when this ticket belongs to a scheduler launch. */
  readonly schedulerToken?: string;
  readonly delivery?: import("./contracts.ts").FactoryDeliverySummary;
  readonly dispatchLedger?: string;
  readonly parentId?: string;
  readonly dependencyCount: number;
  readonly dependentCount: number;
  readonly commentCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt?: string;
  readonly dependencies?: readonly import("./contracts.ts").FactoryDependencyEdge[];
}

export interface ViewerColumn {
  readonly status: string;
  readonly issues: readonly ViewerRow[];
}

export interface ViewerBoard {
  readonly key: string;
  readonly epicId: string;
  readonly name: string;
  readonly icon?: string;
  readonly color?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly columns: readonly ViewerColumn[];
}

export interface ViewerBoardSummary {
  readonly key: string;
  readonly epicId: string;
  readonly name: string;
  readonly icon?: string;
  readonly color?: string;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly columns: readonly { readonly status: string; readonly count: number }[];
}

export type ViewerReadinessExclusionCode =
  | "blocked"
  | "deferred"
  | "deferred_parent"
  | "ephemeral"
  | "issue_type"
  | "pinned"
  | "status"
  | "waits_for";

/** Reduced, public explanation for why one ticket is absent from readyIds. */
export interface ViewerReadinessExplanation {
  readonly issueId: string;
  readonly code: ViewerReadinessExclusionCode;
  readonly detail: string;
  readonly blockers?: readonly {
    readonly id: string;
    readonly title: string;
  }[];
}

export interface ViewerSnapshot {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly storeSchemaVersion?: number;
  readonly doltMode?: string;
  readonly counts?: { readonly open: number; readonly inProgress: number };
  readonly generation: number;
  readonly capturedAt: string;
  readonly refreshedAt: string;
  readonly health: ViewerHealth;
  readonly source?: "live" | "cache";
  readonly ageMs?: number;
  readonly boards: readonly ViewerBoard[];
  readonly unfiled: readonly ViewerRow[];
  readonly diagnostics: readonly string[];
  /** Browser-only aggregate diagnostic when one or more stores failed. */
  readonly partialError?: string;
  /** Store-global delivery policy; absent means the read itself failed. */
  readonly delivery?: ViewerDeliveryPolicyState;
  readonly deliveryError?: ViewerError;
  /** Blocker-aware `bd ready` ids read with this snapshot; absent means unreadable. */
  readonly readyIds?: readonly string[];
  /** Reasons for the non-ready rows; absent means no explanation is available. */
  readonly readyExplanations?: readonly ViewerReadinessExplanation[];
  readonly readyError?: ViewerError;
  readonly lastError?: ViewerError;
}

export interface ViewerBoards {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly storeSchemaVersion?: number;
  readonly doltMode?: string;
  readonly counts?: { readonly open: number; readonly inProgress: number };
  readonly generation: number;
  readonly capturedAt: string;
  readonly refreshedAt: string;
  readonly health: ViewerHealth;
  readonly source?: "live" | "cache";
  readonly ageMs?: number;
  readonly boards: readonly ViewerBoardSummary[];
}

export interface ViewerIssue extends ViewerRow {
  readonly related: readonly { readonly id: string; readonly title: string }[];
  readonly description?: string;
  readonly acceptanceCriteria?: string;
}

export interface ViewerIssuePayload {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly issue: ViewerIssue;
}

export interface ViewerRefresh {
  readonly schemaVersion: 1;
  readonly workspaceId: string;
  readonly generation: number;
  readonly capturedAt: string;
  readonly refreshedAt: string;
  readonly health: ViewerHealth;
  readonly source?: "live" | "cache";
  readonly ageMs?: number;
}

export function rowKey(workspaceId: string, issueId: string): string {
  return `${workspaceId}:${issueId}`;
}
