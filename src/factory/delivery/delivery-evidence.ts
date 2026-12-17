/**
 * Per-ticket delivery evidence completion and lifecycle rules.
 *
 * The versioned model and validation live in focused sibling modules. This
 * module remains the stable public entry point for delivery evidence.
 */

import type { DeliveryReadiness } from "./delivery-record-state.ts";
import type { DeliveryPolicy, DeliveryPolicyState } from "./delivery-policy.ts";
import type {
  DeliveryEvidence,
  DeliveryPrimarySession,
  DeliveryPublicationBinding,
  DeliveryRoleSession,
  DeliverySessionRef,
  DeliveryWorktree,
} from "./delivery-evidence-model.ts";
import {
  isAbsolutePath,
  isOptionalAbsolutePath,
  isOptionalText,
  isSha,
  isText,
} from "./delivery-evidence-validation.ts";

export * from "./delivery-evidence-model.ts";
export {
  isDeliveryConflictPath,
  parseDeliveryEvidence,
  readDeliveryEvidenceMetadata,
  serializeDeliveryEvidence,
} from "./delivery-evidence-validation.ts";

export type DeliveryCompletionKind = "code" | "non_code" | "container";

export interface DeliveryCompletionInput {
  readonly policyState: DeliveryPolicyState;
  readonly kind: DeliveryCompletionKind;
  /** Closed children; a container with open children cannot be done. */
  readonly openChildren?: number;
  readonly evidence?: DeliveryEvidence;
  /** Comment/Git readiness supplied by host-aware callers. */
  readonly readiness?: DeliveryReadiness;
  readonly requirements?: import("./delivery-policy.ts").DeliveryRequirements;
}

export interface DeliveryCompletionDecision {
  readonly ready: boolean;
  readonly blockers: readonly string[];
}

function sameSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function reviewBlockers(policy: DeliveryPolicy, evidence: DeliveryEvidence): string[] {
  if (!policy.review.required) return [];
  const review = evidence.review;
  if (!review) return ["review_missing"];
  const blockers: string[] = [];
  if (review.status !== "approved") blockers.push("review_not_approved");
  if (!review.reviewerIdentity) blockers.push("reviewer_identity_unverified");
  if (review.reviewerKind === "agent") {
    if (!review.reviewerSession?.sessionKey) blockers.push("reviewer_session_missing");
    if (!review.reviewRunId) blockers.push("review_run_missing");
  }
  const primary = evidence.primarySession?.session.sessionKey;
  const reviewer = review.reviewerSession?.sessionKey;
  const implementationRun = evidence.implementation?.run.runId;
  if (primary && reviewer && primary === reviewer) blockers.push("review_not_independent");
  if (implementationRun && review.reviewRunId && implementationRun === review.reviewRunId) {
    blockers.push("review_not_independent");
  }
  if (policy.review.independent && !review.independent) blockers.push("review_not_independent");
  if (policy.review.reviewer === "both" && review.reviewerKind === "agent") {
    blockers.push("review_missing");
  } else if (policy.review.reviewer !== "either" && policy.review.reviewer !== "both" &&
      review.reviewerKind !== policy.review.reviewer) {
    blockers.push("reviewer_kind_mismatch");
  }
  return blockers;
}

/**
 * Decides whether the ticket may close under the current policy.
 *
 * Code requires verified integration; review is optional and independent only
 * when configured. Non-code work requires explicit non-code evidence instead of
 * a fictitious merge. A container needs only its children to be closed. An
 * uninitialized, invalid or unsupported policy always blocks closure.
 */
export function evaluateDeliveryCompletion(input: DeliveryCompletionInput): DeliveryCompletionDecision {
  const state = input.policyState;
  if (state.status === "uninitialized") {
    return { ready: false, blockers: ["delivery_policy_uninitialized"] };
  }
  if (state.status === "unsupported_version") {
    return { ready: false, blockers: ["delivery_policy_unsupported_version"] };
  }
  if (state.status === "invalid") {
    return { ready: false, blockers: [`delivery_policy_invalid:${state.code}`] };
  }
  const blockers: string[] = [];
  if ((input.openChildren ?? 0) > 0) blockers.push("open_children");

  if (input.kind === "container") {
    return { ready: blockers.length === 0, blockers };
  }

  const evidence = input.evidence;
  if (!evidence && !input.readiness) return { ready: false, blockers: [...blockers, "delivery_evidence_missing"] };

  if (input.kind === "non_code") {
    if (!evidence) return { ready: false, blockers: [...blockers, "delivery_evidence_missing"] };
    if (!evidence.nonCode) blockers.push("non_code_evidence_missing");
    if (evidence.integrationMode !== "none" || evidence.implementation) {
      blockers.push(...reviewBlockers(state.policy, evidence));
    }
    return { ready: blockers.length === 0, blockers };
  }

  if (input.readiness) {
    blockers.push(...input.readiness.blockers);
  } else if (evidence) {
    const implementation = evidence.implementation;
    if (!implementation) blockers.push("implementation_evidence_missing");
    blockers.push(...reviewBlockers(state.policy, evidence));
    if (implementation && state.policy.review.required) {
      if (evidence.review?.status === "approved" && evidence.review.reviewedSha) {
        if (!sameSha(evidence.review.reviewedSha, implementation.headSha)) {
          blockers.push("review_sha_stale");
        }
      } else if (evidence.review?.status === "approved") {
        blockers.push("review_sha_missing");
      }
    }
  }

  if (!evidence) return { ready: false, blockers: [...blockers, "integration_missing"] };
  const integration = evidence.integration;
  if (!integration) {
    blockers.push("integration_missing");
  } else {
    if (integration.state !== "integrated") blockers.push("integration_not_verified");
    const effectiveMode = input.requirements?.mode ?? (evidence.integrationMode === "none"
      ? undefined
      : evidence.integrationMode ?? state.policy.integrationMode);
    if (integration.mode !== effectiveMode && !(integration.mode === "agent_assisted" && effectiveMode === "direct_merge")) blockers.push("integration_mode_mismatch");
    if (integration.targetBranch !== state.policy.targetBranch) blockers.push("integration_target_mismatch");
    const expectedSourceSha = evidence.publication?.sourceSha ?? input.readiness?.headSha ?? evidence.implementation?.headSha;
    if (expectedSourceSha && !sameSha(integration.sourceSha, expectedSourceSha)) {
      blockers.push("integration_source_sha_stale");
    }
    if (integration.state === "integrated") {
      if ((integration.mode === "direct_merge" || integration.mode === "agent_assisted") && !integration.resultingSha) {
        blockers.push("integration_resulting_sha_missing");
      }
      if (integration.mode === "pull_request") {
        if (integration.pullRequest?.state !== "merged") blockers.push("pull_request_not_merged");
        if (!integration.pullRequest?.mergeCommitSha && !integration.resultingSha) {
          blockers.push("pull_request_merge_commit_missing");
        }
      }
    }
  }
  return { ready: blockers.length === 0, blockers };
}

export interface PrimarySessionBindingInput {
  readonly session: DeliverySessionRef;
  readonly linkedAt: string;
  readonly verifiedWorktree?: string;
}

export interface PrimarySessionReplacement {
  readonly authorizedBy: string;
  readonly reason: string;
  readonly at: string;
}

export type PrimarySessionBindingResult =
  | { readonly ok: true; readonly evidence: DeliveryEvidence }
  | {
      readonly ok: false;
      readonly code: "invalid_session" | "replacement_requires_authorization";
      readonly message: string;
    };

/**
 * Binds the one primary implementation session for a ticket.
 *
 * Replacing a different session requires explicit provenance; a role session
 * can never silently become primary. The previous identity is kept in the
 * replacement record, not discarded.
 */
export function bindPrimarySession(
  evidence: DeliveryEvidence,
  input: PrimarySessionBindingInput,
  replacement?: PrimarySessionReplacement,
): PrimarySessionBindingResult {
  if (
    !isText(input.session.sessionKey, 300) ||
    !isText(input.linkedAt, 100) ||
    !isOptionalAbsolutePath(input.verifiedWorktree)
  ) {
    return { ok: false, code: "invalid_session", message: "The primary session reference is invalid" };
  }
  const current = evidence.primarySession;
  if (current) {
    if (current.session.sessionKey === input.session.sessionKey) {
      return {
        ok: true,
        evidence: {
          ...evidence,
          primarySession: {
            ...current,
            session: input.session,
            linkedAt: input.linkedAt,
            ...(input.verifiedWorktree ? { verifiedWorktree: input.verifiedWorktree } : {}),
          },
        },
      };
    }
    if (
      !replacement ||
      !isText(replacement.authorizedBy, 200) ||
      !isText(replacement.reason, 1000) ||
      !isText(replacement.at, 100)
    ) {
      return {
        ok: false,
        code: "replacement_requires_authorization",
        message: "Replacing the primary implementation session requires explicit authorized provenance",
      };
    }
    return {
      ok: true,
      evidence: {
        ...evidence,
        primarySession: {
          session: input.session,
          linkedAt: input.linkedAt,
          ...(input.verifiedWorktree ? { verifiedWorktree: input.verifiedWorktree } : {}),
          replaced: {
            previousSessionKey: current.session.sessionKey,
            at: replacement.at,
            authorizedBy: replacement.authorizedBy,
            reason: replacement.reason,
          },
        },
      },
    };
  }
  return {
    ok: true,
    evidence: {
      ...evidence,
      primarySession: {
        session: input.session,
        linkedAt: input.linkedAt,
        ...(input.verifiedWorktree ? { verifiedWorktree: input.verifiedWorktree } : {}),
      },
    },
  };
}

export type PublicationBindingResult =
  | { readonly ok: true; readonly evidence: DeliveryEvidence; readonly duplicate: boolean }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_publication"
        | "primary_session_missing"
        | "primary_session_mismatch"
        | "repository_mismatch"
        | "implementation_worktree_missing"
        | "binding_conflict";
      readonly message: string;
    };

/**
 * Records a broker adoption receipt without replacing the primary role or
 * discarding the implementation checkout. A later publication may update only
 * the exact session/PR/request binding; unrelated adoption is explicit recovery.
 */
export function bindPublicationWorkspace(
  evidence: DeliveryEvidence,
  input: DeliveryPublicationBinding,
): PublicationBindingResult {
  const valid =
    isText(input.publishingSession?.sessionKey, 300) &&
    isOptionalText(input.publishingSession?.agentId, 200) &&
    isText(input.requestId, 200) &&
    isText(input.pullRequestUrl, 2000) &&
    isText(input.repositoryId, 1000) &&
    isAbsolutePath(input.workspace?.path) &&
    isOptionalText(input.workspace?.branch, 200) &&
    isOptionalText(input.workspace?.verifiedAt, 100) &&
    isSha(input.sourceSha) &&
    isText(input.boundAt, 100);
  if (!valid) {
    return { ok: false, code: "invalid_publication", message: "Publication binding facts are invalid" };
  }
  const primary = evidence.primarySession?.session.sessionKey;
  if (!primary) {
    return { ok: false, code: "primary_session_missing", message: "The primary session is not bound" };
  }
  if (primary !== input.publishingSession.sessionKey) {
    return {
      ok: false,
      code: "primary_session_mismatch",
      message: "The publication session must be the retained primary session",
    };
  }
  if (input.repositoryId !== evidence.repository.id) {
    return { ok: false, code: "repository_mismatch", message: "The publication belongs to another repository" };
  }
  if (!evidence.worktree) {
    return {
      ok: false,
      code: "implementation_worktree_missing",
      message: "The original implementation worktree must be retained before publication adoption",
    };
  }
  const current = evidence.publication;
  if (current && (
    current.publishingSession.sessionKey !== input.publishingSession.sessionKey ||
    current.requestId !== input.requestId ||
    current.pullRequestUrl !== input.pullRequestUrl ||
    current.repositoryId !== input.repositoryId
  )) {
    return {
      ok: false,
      code: "binding_conflict",
      message: "A different publication binding is already retained; explicit recovery is required",
    };
  }
  if (current && JSON.stringify(current) === JSON.stringify(input)) {
    return { ok: true, evidence, duplicate: true };
  }
  return {
    ok: true,
    duplicate: false,
    evidence: {
      ...evidence,
      publication: input,
      primarySession: evidence.primarySession
        ? {
            ...evidence.primarySession,
            verifiedWorktree: input.workspace.path,
            ...(input.workspace.branch
              ? { verifiedWorktreeBranch: input.workspace.branch }
              : {}),
          }
        : evidence.primarySession,
    },
  };
}

/** Every checkout that remains part of an unfinished delivery. */
export function retainedDeliveryWorktrees(evidence: DeliveryEvidence): readonly DeliveryWorktree[] {
  const paths = new Map<string, DeliveryWorktree>();
  if (evidence.worktree) paths.set(evidence.worktree.path, evidence.worktree);
  if (evidence.publication?.workspace) {
    paths.set(evidence.publication.workspace.path, evidence.publication.workspace);
  }
  return [...paths.values()];
}

/** The checkout that integration must verify after broker publication. */
export function deliverySourceWorktree(evidence: DeliveryEvidence): DeliveryWorktree | undefined {
  return evidence.publication?.workspace ?? evidence.worktree;
}

/** Adds a reviewer/helper/integrator link without touching the primary session. */
export function addRoleSession(
  evidence: DeliveryEvidence,
  role: DeliveryRoleSession,
): DeliveryEvidence {
  return { ...evidence, roleSessions: [...evidence.roleSessions, role] };
}

/**
 * Automatic cleanup is allowed only after verified done. Before that, explicit
 * operator discard/recovery is a separate authorized decision, not cleanup.
 */
export function automaticSessionCleanupAllowed(completion: DeliveryCompletionDecision): boolean {
  return completion.ready;
}

/** Retention is the default until a verified completion or explicit discard. */
export function primarySessionRetentionRequired(completion: DeliveryCompletionDecision): boolean {
  return !completion.ready;
}
