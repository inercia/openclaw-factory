/** Versioned delivery-evidence data model. */

export const DELIVERY_EVIDENCE_SCHEMA_VERSION = 1 as const;

export interface DeliverySessionRef {
  /** Stable Gateway session key; the durable identity, not a run or PID. */
  readonly sessionKey: string;
  readonly agentId?: string;
}

export interface DeliveryRunRef {
  readonly runId: string;
  readonly sessionKey?: string;
  readonly agentId?: string;
  readonly startedAt?: string;
}

/** Stable repository identity; a local path alone is not an identity. */
export interface DeliveryRepositoryIdentity {
  /** Normalized remote identity or an explicit local identity, never a guess. */
  readonly id: string;
  /** Canonical checkout root, used only for local verification. */
  readonly root?: string;
}

export interface DeliveryWorktree {
  readonly path: string;
  readonly branch?: string;
  readonly verifiedAt?: string;
}

export interface DeliveryPrimarySession {
  readonly session: DeliverySessionRef;
  readonly linkedAt: string;
  /** Worktree verified together with this session, when one exists. */
  readonly verifiedWorktree?: string;
  /** Branch that worktree checked out when it was verified with the session. */
  readonly verifiedWorktreeBranch?: string;
  /** Provenance for the only supported replacement of a primary session. */
  readonly replaced?: {
    readonly previousSessionKey: string;
    readonly at: string;
    readonly authorizedBy: string;
    readonly reason: string;
  };
}

export interface DeliveryRoleSession {
  readonly role: "reviewer" | "helper" | "integrator";
  readonly session: DeliverySessionRef;
  readonly linkedAt: string;
}

export interface DeliveryCheck {
  readonly name: string;
  readonly status: "passed" | "failed" | "skipped" | "pending";
  readonly command?: string;
  readonly completedAt?: string;
}

export interface DeliveryImplementationEvidence {
  readonly run: DeliveryRunRef;
  readonly headSha: string;
  readonly checks: readonly DeliveryCheck[];
  readonly limitations: readonly string[];
}

export interface DeliveryReviewEvidence {
  readonly status: "pending" | "approved" | "changes_requested";
  readonly reviewerKind: "agent" | "human";
  readonly independent: boolean;
  /** Required for code approval; absent for non-code review. */
  readonly reviewedSha?: string;
  readonly reviewerSession?: DeliverySessionRef;
  readonly reviewerIdentity?: string;
  readonly reviewRunId?: string;
  readonly findings?: readonly {
    readonly severity: "error" | "warning" | "note";
    readonly summary: string;
    readonly path?: string;
    readonly line?: number;
  }[];
  readonly reviewedAt?: string;
}

export interface DeliveryPullRequestEvidence {
  readonly url: string;
  readonly state: "open" | "merged" | "closed";
  readonly number?: number;
  readonly mergeCommitSha?: string;
  readonly mergedAt?: string;
}

/** Durable publication-broker binding owned by the primary ticket session. */
export interface DeliveryPublicationBinding {
  readonly publishingSession: DeliverySessionRef;
  readonly requestId: string;
  readonly pullRequestUrl: string;
  readonly repositoryId: string;
  readonly workspace: DeliveryWorktree;
  /** HEAD after the broker's publication marker commit. */
  readonly sourceSha: string;
  readonly boundAt: string;
}

/**
 * How a source worktree was chosen when the ticket's primary session no longer
 * proves one. It is additive so schema-v1 readers that ignore it keep working.
 */
export interface DeliveryIntegrationProvenance {
  readonly kind: "operator_override";
  readonly reason: string;
  readonly at: string;
  readonly worktreePath: string;
  readonly branch: string;
  readonly expectedSha: string;
}

/** Structured reason a direct merge failed; `conflict` carries conflicting paths. */
export type DeliveryMergeFailureCode =
  | "conflict"
  | "dirty_target"
  | "target_changed"
  | "source_missing"
  | "merge_error";

export const DELIVERY_MAX_CONFLICT_PATHS = 20;

export interface DeliveryIntegrationEvidence {
  readonly mode: "direct_merge" | "pull_request" | "agent_assisted";
  readonly state: "pending" | "integrated" | "failed";
  readonly targetBranch: string;
  readonly sourceSha: string;
  readonly resultingSha?: string;
  readonly integratedAt?: string;
  readonly pullRequest?: DeliveryPullRequestEvidence;
  readonly failure?: string;
  /** Structured diagnosis for a failed direct merge. */
  readonly failureCode?: DeliveryMergeFailureCode;
  /** Repo-relative unmerged paths, bounded by the host. */
  readonly conflictPaths?: readonly string[];
  readonly recovery?: import("../../shared/contracts.ts").DeliveryRecovery;
  /** Set only when an operator explicitly selected the source worktree. */
  readonly provenance?: DeliveryIntegrationProvenance;
}

export interface DeliveryNonCodeEvidence {
  readonly rationale: string;
  readonly verification: string;
  readonly verifiedAt?: string;
}

export interface DeliveryEvidence {
  readonly schemaVersion: typeof DELIVERY_EVIDENCE_SCHEMA_VERSION;
  readonly repository: DeliveryRepositoryIdentity;
  readonly target: {
    readonly branch: string;
    readonly expectedBaseSha?: string;
  };
  readonly worktree?: DeliveryWorktree;
  readonly primarySession?: DeliveryPrimarySession;
  /** Broker publication workspace; `worktree` remains the implementation checkout. */
  readonly publication?: DeliveryPublicationBinding;
  readonly roleSessions: readonly DeliveryRoleSession[];
  readonly implementation?: DeliveryImplementationEvidence;
  readonly review?: DeliveryReviewEvidence;
  readonly integration?: DeliveryIntegrationEvidence;
  readonly nonCode?: DeliveryNonCodeEvidence;
  /** Effective mode at evidence creation, including an explicit ticket choice. */
  readonly integrationMode?: "direct_merge" | "pull_request" | "none";
  readonly integrationOverride?: "merge" | "pull_request" | "none";
}

export interface DeliveryEvidenceDiagnostic {
  readonly code: string;
  readonly path?: string;
  readonly message: string;
}

export type DeliveryEvidenceState =
  | { readonly status: "absent" }
  | {
      readonly status: "valid";
      readonly evidence: DeliveryEvidence;
      /** Original object, so unknown additive top-level fields survive a rewrite. */
      readonly raw: Readonly<Record<string, unknown>>;
    }
  | {
      readonly status: "invalid";
      readonly diagnostics: readonly DeliveryEvidenceDiagnostic[];
      readonly raw?: Readonly<Record<string, unknown>>;
    }
  | {
      readonly status: "unsupported_version";
      readonly schemaVersion: string;
      readonly diagnostics: readonly DeliveryEvidenceDiagnostic[];
      readonly raw?: Readonly<Record<string, unknown>>;
    };

export class DeliveryEvidenceValidationError extends Error {
  readonly diagnostics: readonly DeliveryEvidenceDiagnostic[];

  constructor(diagnostics: readonly DeliveryEvidenceDiagnostic[]) {
    super(diagnostics.map((diagnostic) => diagnostic.message).join("; "));
    this.name = "DeliveryEvidenceValidationError";
    this.diagnostics = diagnostics;
  }
}
