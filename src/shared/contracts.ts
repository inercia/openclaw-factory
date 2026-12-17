/**
 * Plugin-owned read contracts for the Factory viewer.
 *
 * These types are deliberately narrower than the `bd` CLI schema: they carry
 * only what the viewer renders plus parent/dependency edges. The pinned CLI
 * shapes they are decoded from live in `fixtures/bd-1.3.4/` and are documented
 * in `docs/reference/store-runtime.md`. Do not add pass-through `unknown` payloads:
 * arbitrary metadata, filesystem roots and CLI stderr must not reach UI callers.
 *
 * Versioning: bump {@link FACTORY_CONTRACT_SCHEMA_VERSION} whenever a field is
 * removed, renamed or re-typed. Additive optional fields do not require a bump.
 */

export const FACTORY_CONTRACT_SCHEMA_VERSION = 1 as const;

export const FACTORY_DELIVERY_STATUSES = ["in_review", "ready_to_integrate"] as const;

/** Canonical lifecycle states shown by Factory, plus native built-in states. */
export const FACTORY_STATUSES = [
  "open",
  "in_progress",
  ...FACTORY_DELIVERY_STATUSES,
  "blocked",
  "deferred",
  "closed",
  "pinned",
  "hooked",
] as const;

/**
 * Native status, or the raw string for a custom status this build does not
 * know. Unknown values render neutrally instead of failing the whole snapshot.
 */
export type FactoryStatus = (typeof FACTORY_STATUSES)[number] | (string & {});

/**
 * Issue types rendered as work. System types (`message`, `molecule`, `gate`,
 * `event`) are filtered out by the decoder and must never reach the viewer.
 */
export const FACTORY_WORK_ISSUE_TYPES = [
  "task",
  "bug",
  "feature",
  "chore",
  "epic",
  "decision",
  "spike",
  "story",
  "milestone",
] as const;

/** Work type, or a raw additive value from a newer CLI. */
export type FactoryIssueType = (typeof FACTORY_WORK_ISSUE_TYPES)[number] | (string & {});

/** `bd` priorities 0-4; 4 is the lowest and must not be dropped from snapshots. */
export type FactoryPriority = 0 | 1 | 2 | 3 | 4;

/**
 * Dependency types observed in live `bd list`/`bd show` output (`blocks`,
 * `parent-child`). Unknown types are preserved verbatim so a newer CLI does not
 * silently lose edges; the viewer only styles the known ones.
 */
export const FACTORY_KNOWN_DEPENDENCY_TYPES = [
  "blocks",
  "parent-child",
  "related",
  "relates-to",
] as const;

export interface FactoryDependencyEdge {
  /** Type as reported by `bd`; see {@link FACTORY_KNOWN_DEPENDENCY_TYPES}. */
  readonly type: string;
  /** Dependent issue. */
  readonly issueId: string;
  /** Issue the edge points at (blocker or parent). */
  readonly dependsOnId: string;
}

export interface FactoryIssueRef {
  readonly id: string;
  readonly title: string;
  /**
   * Dependency type reported by `bd show` (`dependency_type`), such as
   * `blocks` or `parent-child`. Optional: a payload that omits the field is
   * decoded as an unknown kind, never as a guessed default.
   */
  readonly dependencyType?: string;
}

/** Validated board marker decoded from `metadata.openclawFactory`. */
export interface FactoryBoardMarker {
  readonly key: string;
  readonly icon?: string;
  readonly color?: string;
  readonly schemaVersion: number;
  /** Namespace that owns the accepted marker; updates must preserve it. */
  readonly namespace: "openclawFactory" | "openclawBeads";
}

export interface FactoryDeliverySummary {
  readonly status: "absent" | "valid" | "invalid" | "unsupported_version";
  readonly revision?: string;
  readonly diagnostics?: readonly string[];
  readonly repositoryId?: string;
  /** Canonical local root used by host verification; never a store identity. */
  readonly repositoryRoot?: string;
  readonly targetBranch?: string;
  readonly worktreePath?: string;
  readonly implementationSha?: string;
  /** Fresh on-demand delivery record state; board snapshots do not populate it. */
  readonly headSha?: string;
  /** Live target tip from the same freshness read; absent in board snapshots. */
  readonly targetSha?: string;
  /** Stable blocker codes from the same readiness read; scheduler-facing. */
  readonly blockerCodes?: readonly string[];
  /** Exact readiness revision the blocker codes were derived from. */
  readonly readinessRevision?: string;
  readonly check?: {
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly text: string;
    readonly author?: string;
    readonly commentId?: string;
  };
  readonly recordReview?: {
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly text: string;
    readonly author?: string;
    readonly commentId?: string;
    readonly createdAt?: string;
    readonly override?: boolean;
  };
  readonly agentReview?: FactoryDeliverySummary["recordReview"];
  readonly humanReview?: FactoryDeliverySummary["recordReview"];
  readonly effectiveReview?: FactoryDeliverySummary["recordReview"];
  readonly reviewRound?: number;
  readonly reviewMaxRounds?: number;
  readonly integrationMode?: "direct_merge" | "pull_request" | "none";
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  readonly checks?: readonly {
    readonly name: string;
    readonly status: "passed" | "failed" | "skipped" | "pending";
    readonly command?: string;
  }[];
  readonly limitations?: readonly string[];
  readonly primarySession?: {
    readonly sessionKey: string;
    readonly agentId?: string;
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
  readonly roleSessions?: readonly {
    readonly role: "reviewer" | "helper" | "integrator";
    readonly sessionKey: string;
    readonly agentId?: string;
  }[];
  readonly review?: {
    readonly status: "pending" | "approved" | "changes_requested";
    readonly reviewerKind: "agent" | "human";
    readonly independent: boolean;
    readonly reviewedSha?: string;
    readonly reviewerIdentity?: string;
    readonly reviewedAt?: string;
  };
  readonly integration?: {
    readonly mode: "direct_merge" | "pull_request" | "agent_assisted";
    readonly state: "pending" | "integrated" | "failed";
    readonly targetBranch: string;
    readonly sourceSha: string;
    readonly resultingSha?: string;
    readonly pullRequestUrl?: string;
    readonly failure?: string;
    readonly failureCode?: string;
    readonly conflictPaths?: readonly string[];
    readonly recovery?: DeliveryRecovery;
  };
}

export interface DeliveryRecovery {
  readonly state: "requested" | "running" | "resolved" | "failed";
  readonly attemptId: string;
  readonly requestedAt: string;
  readonly policyRevision?: string;
  readonly sourceSha: string;
  readonly targetSha: string;
  readonly targetBranch: string;
  readonly conflictPaths: readonly string[];
  readonly integrationBranch: string;
  readonly integrationWorktree?: string;
  readonly dispatch?: { readonly token: string; readonly sessionKey: string };
  readonly sessionKey?: string;
  readonly promptId?: string;
  readonly resultSha?: string;
  readonly error?: string;
}

/**
 * Row DTO. `dependencies` holds direct edges only; the viewer rebuilds the
 * hierarchy from `parentId` and does not rely on `deadline` or `metadata`.
 */
export interface FactoryIssueDto {
  readonly id: string;
  readonly title: string;
  readonly issueType: FactoryIssueType;
  readonly status: FactoryStatus;
  readonly priority: FactoryPriority;
  readonly assignee?: string;
  readonly labels: readonly string[];
  /** Direct parent ID when `bd` reports `parent`; child IDs use dotted suffixes. */
  readonly parentId?: string;
  readonly dependencyCount: number;
  readonly dependentCount: number;
  readonly commentCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Native close time; malformed or absent values are decoded as no signal. */
  readonly closedAt?: string;
  /** Dated defer wake time from `bd defer_until`; absent for undated archives. */
  readonly deferUntil?: string;
  /** Persistent-context marker; `bd` omits the field when false. */
  readonly pinned?: boolean;
  /**
   * Ephemeral (wisp) row marker; `bd` omits the field when false. Readiness
   * excludes these rows, matching `bd ready` without `--include-ephemeral`.
   */
  readonly ephemeral?: boolean;
  /** Opaque `bd` revision: never parsed, ordered or exposed as a cursor. */
  readonly revision?: string;
  /** Session link supplied by session-extension discovery, never native ticket metadata. */
  readonly sessionKey?: string;
  /** Scheduler ownership token, from the factory.scheduler metadata key. */
  readonly schedulerToken?: string;
  /** Sanitized delivery evidence; raw metadata never leaves the backend. */
  readonly delivery?: FactoryDeliverySummary;
  /** Bounded private dispatch reconciliation state; never rendered as comments. */
  readonly dispatchLedger?: string;
  /**
   * Absolute directory the work belongs to, from the factory.workdir metadata key.
   * A session started for this ticket runs there instead of the agent workspace.
   */
  readonly workdir?: string;
  /** Absolute primary Git checkout, from the `factory.repo` metadata key. */
  readonly repository?: string;
  /**
   * Absolute git worktree the ticket wants its work in, from the `worktree`
   * metadata key. Start uses it before `factory.workdir` or a managed checkout.
   */
  readonly worktree?: string;
  /** Branch recorded with `worktreeBranch`; reported, never checked out. */
  readonly worktreeBranch?: string;
  /**
   * Per-ticket managed worktree intent, from the `worktreeMode` metadata key.
   * `managed` asks Start to create an isolated checkout even when the global
   * policy is off; absent inherits that policy.
   */
  readonly worktreeMode?: "managed" | "none";
  /** Per-ticket delivery intent; absent inherits the store policy. */
  readonly integrationChoice?: "merge" | "pull_request" | "none";
  /** Invalid `factory.integration` is diagnosed, never interpreted as none. */
  readonly integrationChoiceError?: string;
  /**
   * Per-ticket override for task-result verification, from
   * `factory.requireVerification`. Absent inherits the board or store default.
   */
  readonly requireVerification?: boolean;
  /**
   * Per-ticket override for Git integration, from `factory.requireIntegration`.
   * Absent inherits the board or store default.
   */
  readonly requireIntegration?: boolean;
  /**
   * Invalid `factory.requireVerification`/`factory.requireIntegration` value.
   * Requirements read the same defect from raw metadata; the board projection
   * reuses this field so a bulk read matches the single-ticket read.
   */
  readonly requirementError?: string;
  /** Base ref for that managed checkout, from `worktreeBaseRef`. */
  readonly worktreeBaseRef?: string;
  /** Name prefix for that managed checkout, from `worktreeName`. */
  readonly worktreeName?: string;
  /** True only when `factory.manualOnly=true` excludes automatic starts. */
  readonly manualOnly?: boolean;
  /** Per-ticket integration intent; missing means inherit the store policy. */
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  readonly dependencies?: readonly FactoryDependencyEdge[];
  /** Present only when the row is an epic with a valid board marker. */
  readonly board?: FactoryBoardMarker;
  /** Set when the row carries a marker this build cannot accept. */
  readonly boardError?: string;
}

/**
 * One child of an epic, from `bd children`. It carries the fields a caller needs
 * to show the breakdown and open the child: identity, state and priority.
 */
export interface FactoryChildDto {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly issueType: string;
  readonly priority: number;
}

/** Detail DTO: the row plus the content the card view shows. */
export interface FactoryIssueDetailDto extends FactoryIssueDto {
  readonly description?: string;
  readonly acceptanceCriteria?: string;
  /** Accumulated native notes; append-only through the write surface. */
  readonly notes?: string;
  /** Enriched `bd show` dependencies; distinct from list edges. */
  readonly related: readonly FactoryIssueRef[];
}

/** Board marker decoded from `metadata.openclawFactory`. */
export interface FactoryBoardDto {
  readonly epicId: string;
  readonly key: string;
  readonly name: string;
  readonly icon?: string;
  readonly color?: string;
  readonly markerSchemaVersion: number;
}

export type FactorySnapshotHealth = "ok" | "stale" | "error";

export interface FactorySnapshotDto {
  readonly schemaVersion: typeof FACTORY_CONTRACT_SCHEMA_VERSION;
  readonly workspaceId: string;
  /** Verified Beads project identity for this projection. */
  readonly projectId?: string;
  readonly storeSchemaVersion?: number;
  readonly doltMode?: string;
  /** Authoritative open and in_progress counts from this exact snapshot. */
  readonly counts?: { readonly open: number; readonly inProgress: number };
  /** Plugin cache counter; not a Factory revision or CAS token. */
  readonly generation: number;
  readonly capturedAt: string;
  readonly health: FactorySnapshotHealth;
  readonly source: "live" | "cache";
  readonly ageMs: number;
  readonly boards: readonly FactoryBoardDto[];
  readonly issues: readonly FactoryIssueDto[];
  /** Human-readable diagnostics only; never raw CLI stderr or paths. */
  readonly diagnostics: readonly string[];
}

export interface FactoryIssueDetailResponseDto {
  readonly schemaVersion: typeof FACTORY_CONTRACT_SCHEMA_VERSION;
  readonly workspaceId: string;
  readonly fetchedAt: string;
  readonly issue: FactoryIssueDetailDto;
}

/** Error envelope returned by the read RPC surface. */
export interface FactoryReadErrorDto {
  readonly schemaVersion: typeof FACTORY_CONTRACT_SCHEMA_VERSION;
  readonly code:
    | "not_found"
    | "invalid_store"
    | "timeout"
    | "output_too_large"
    | "unauthorized"
    | "unsupported_contract";
  readonly message: string;
  readonly retryable: boolean;
}
