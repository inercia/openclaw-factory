/**
 * Pure decisions for reconciling delivery review outcomes with local delivery.
 *
 * This module deliberately has no comments, sessions, store or Git dependencies.
 * Callers supply already accepted, attributable review facts and apply the single
 * returned next step through the existing guarded write/dispatch paths.
 */

import type { DeliveryRecordState } from "../../shared/delivery-records.ts";
import type { ObservePullRequestResult } from "./pull-request-observation.ts";
import type { DeliveryReviewer } from "./delivery-policy.ts";

export type DeliveryReconcilerStatus =
  | "in_progress"
  | "in_review"
  | "ready_to_integrate"
  | "blocked"
  | "open"
  | "deferred"
  | "closed"
  | (string & {});

export type ReconcilerReview = Omit<DeliveryRecordState, "createdAt"> & {
  readonly createdAt?: string;
};

export interface ReconcilerActivationFact {
  readonly activatedAt: string;
}

export interface ReconcilerConfirmationFact {
  readonly commentId: string;
  readonly sha?: string;
  readonly confirmedAt?: string;
  readonly confirmedBy?: string;
}

export type NativeAutoFixState = "absent" | "enabled" | "disabled" | "unknown";
export type NativeAutoMergeState = NativeAutoFixState;
export type NativeAutoArchiveState = NativeAutoFixState;

/** Facts already resolved by the delivery/readiness authority. */
export interface ReconcilerFacts {
  readonly status: DeliveryReconcilerStatus;
  readonly headSha: string;
  readonly reviewer: DeliveryReviewer;
  readonly agentReview?: ReconcilerReview;
  readonly humanReview?: ReconcilerReview;
  readonly reviewRound: number;
  readonly reviewMaxRounds: number;
  readonly readinessBlockers?: readonly string[];
  readonly handoff: "staged" | "inline";
  readonly integrationTrigger: "explicit" | "automatic";
  readonly integrationMode?: "direct_merge" | "pull_request" | "none";
  readonly pullRequestMerge?: "manual" | "automatic";
  readonly hasPublicationBinding?: boolean;
  /** Head recorded by the exact publication binding. */
  readonly publicationHeadSha?: string;
  /** Exact PR observation result, including bounded provider failures. */
  readonly pullRequestObservation?: ObservePullRequestResult;
  readonly handledReviewIds?: readonly string[];
  readonly handledThreadIds?: readonly string[];
  readonly githubBotAllowlist?: readonly string[];
  /** Live owner of PR correction work, when the detector is available. */
  readonly nativeAutoFix?: NativeAutoFixState;
  /** Live owner of PR landing work, when the detector is available. */
  readonly nativeAutoMerge?: NativeAutoMergeState;
  /** Whether Factory review is required independently of the provider review. */
  readonly reviewRequired?: boolean;
  /** Whether the bound published head is covered by the SHA-equivalence proof. */
  readonly publicationHeadCovered?: boolean;
  /** First apply-mode activation. Approvals older than this require confirmation. */
  readonly activation?: ReconcilerActivationFact;
  /** Exact comment confirmations, never inferred from comment text. */
  readonly confirmations?: readonly ReconcilerConfirmationFact[];
  /** Compatibility convenience when a caller already indexed exact confirmations. */
  readonly confirmedCommentIds?: readonly string[];
  readonly agentEligible?: boolean;
}

export type EffectiveDeliveryReviewSource = "agent" | "human" | "human_override";

export interface EffectiveDeliveryReview {
  readonly result: "OK" | "FAILED";
  readonly source: EffectiveDeliveryReviewSource;
  readonly review: ReconcilerReview;
}

export type DeliveryReconcilerDecision =
  | {
      readonly action: "transition";
      readonly status: "in_progress" | "ready_to_integrate" | "blocked";
      readonly reason: string;
      readonly effectiveReview?: EffectiveDeliveryReview;
      readonly blocker?: string;
    }
  | {
      readonly action: "dispatch";
      readonly phase: "review" | "publication" | "integration" | "pr_changes" | "pr_checks_failed";
      readonly role: "reviewer" | "primary" | "integrator";
      readonly reason: string;
      readonly effectiveReview?: EffectiveDeliveryReview;
      readonly reconcileOnly?: boolean;
      readonly reviewIds?: readonly string[];
      readonly threadIds?: readonly string[];
      readonly pullRequestHeadSha?: string;
      readonly findings?: readonly {
        readonly id: string;
        readonly kind: "review" | "thread";
        readonly reviewerLogin: string | null;
        readonly path: string | null;
        readonly firstComment: string | null;
        readonly firstCommentUrl: string | null;
      }[];
      readonly failedChecks?: readonly { readonly name: string; readonly url: string | null }[];
    }
  | {
      readonly action: "wait";
      readonly code: string;
      readonly reason: string;
      readonly blockers?: readonly string[];
      readonly effectiveReview?: EffectiveDeliveryReview;
      readonly ignoredReviewIds?: readonly string[];
      readonly ignoredThreadIds?: readonly string[];
    };

const REVIEW_GATE_BLOCKERS = new Set([
  "review_missing",
  "review_failed",
  "review_agent_missing",
  "review_human_missing",
  "review_human_rejected",
  "review_sha_stale",
]);

const REVIEW_DISPATCH_BLOCKERS = new Set([
  "review_human_record_malformed",
  "review_human_unregistered",
  "review_not_independent",
  "reviewer_identity_unverified",
  "reviewer_run_unverifiable",
  "review_run_missing",
  "reviewer_session_active",
  "reviewer_session_ambiguous",
]);

function sameSha(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

function currentReview(
  review: ReconcilerReview | undefined,
  headSha: string,
): ReconcilerReview | undefined {
  return review && sameSha(review.sha, headSha) ? review : undefined;
}

/** Compose accepted current-SHA source decisions under the v2 policy. */
export function resolveReconcilerEffectiveReview(
  facts: Pick<ReconcilerFacts, "headSha" | "reviewer" | "agentReview" | "humanReview">,
): EffectiveDeliveryReview | undefined {
  const agent = currentReview(facts.agentReview, facts.headSha);
  const human = currentReview(facts.humanReview, facts.headSha);
  if (human?.result === "FAILED") {
    return { result: "FAILED", source: "human", review: human };
  }
  if (human?.result === "OK" && human.override === true) {
    return { result: "OK", source: "human_override", review: human };
  }
  if (facts.reviewer === "human") {
    return human?.result === "OK"
      ? { result: "OK", source: "human", review: human }
      : undefined;
  }
  if (facts.reviewer === "agent") {
    return agent
      ? { result: agent.result, source: "agent", review: agent }
      : undefined;
  }
  if (agent?.result === "FAILED") {
    return { result: "FAILED", source: "agent", review: agent };
  }
  if (agent?.result === "OK" && human?.result === "OK") {
    return { result: "OK", source: "human", review: human };
  }
  return undefined;
}

function confirmationCovers(facts: ReconcilerFacts, review: ReconcilerReview): boolean {
  return facts.confirmedCommentIds?.includes(review.commentId) === true ||
    facts.confirmations?.some((entry) =>
      entry.commentId === review.commentId &&
      (entry.sha === undefined || sameSha(entry.sha, review.sha))) === true;
}

function pendingActivationConfirmation(
  facts: ReconcilerFacts,
  effective: EffectiveDeliveryReview,
): boolean {
  const activatedAt = facts.activation?.activatedAt;
  if (!activatedAt || effective.result !== "OK" || !effective.review.createdAt) return false;
  const activationTime = Date.parse(activatedAt);
  const reviewTime = Date.parse(effective.review.createdAt);
  if (!Number.isFinite(activationTime) || !Number.isFinite(reviewTime)) return false;
  return reviewTime < activationTime && !confirmationCovers(facts, effective.review);
}

function safetyBlockers(facts: ReconcilerFacts): readonly string[] {
  return [...new Set(facts.readinessBlockers ?? [])].filter((blocker) =>
    !REVIEW_GATE_BLOCKERS.has(blocker));
}

function waitForBlockers(blockers: readonly string[], effectiveReview?: EffectiveDeliveryReview): DeliveryReconcilerDecision {
  return {
    action: "wait",
    code: "readiness_blocked",
    reason: `readiness safety blockers remain: ${blockers.join(", ")}`,
    blockers,
    ...(effectiveReview ? { effectiveReview } : {}),
  };
}

type AutomaticDeliveryDispatch =
  | { readonly action: "dispatch"; readonly phase: "publication"; readonly role: "primary"; readonly reason: string }
  | {
      readonly action: "dispatch";
      readonly phase: "integration";
      readonly role: "integrator";
      readonly reason: string;
      readonly reconcileOnly?: boolean;
    };

function automaticDeliveryDispatch(facts: ReconcilerFacts, reason: string): AutomaticDeliveryDispatch {
  if (facts.integrationMode === "pull_request" && facts.hasPublicationBinding !== true) {
    return {
      action: "dispatch",
      phase: "publication",
      role: "primary",
      reason,
    };
  }
  return {
    action: "dispatch",
    phase: "integration",
    role: "integrator",
    reason,
  };
}

function noEffectiveDecision(facts: ReconcilerFacts): DeliveryReconcilerDecision {
  const dispatchBlockers = [...new Set(facts.readinessBlockers ?? [])]
    .filter((blocker) => REVIEW_DISPATCH_BLOCKERS.has(blocker));
  if (dispatchBlockers.length > 0) return waitForBlockers(dispatchBlockers);
  if (facts.reviewer === "human") {
    return {
      action: "wait",
      code: "review_human_pending",
      reason: "waiting for an accepted operator review of the current SHA",
    };
  }
  const agent = currentReview(facts.agentReview, facts.headSha);
  if (facts.reviewer === "both" && agent?.result === "OK") {
    return {
      action: "wait",
      code: "review_human_pending",
      reason: "agent approved the current SHA; waiting for the configured human review",
    };
  }
  if (facts.agentEligible === false) {
    return {
      action: "wait",
      code: "review_agent_ineligible",
      reason: "the configured agent reviewer is not eligible to review the current SHA",
    };
  }
  return {
    action: "dispatch",
    phase: "review",
    role: "reviewer",
    reason: agent
      ? "the accepted current-SHA agent decision is not effective approval; review remains pending"
      : "no accepted current-SHA review decision exists",
  };
}

const TRUSTED_AUTHOR_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);
const FAILED_CHECK_CONCLUSIONS = new Set(["FAILURE", "ERROR"]);
const PASSED_CHECK_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function trustedProviderAuthor(
  author: string | null,
  authorAssociation: string | null,
  botAllowlist: readonly string[],
): boolean {
  if (authorAssociation && TRUSTED_AUTHOR_ASSOCIATIONS.has(authorAssociation.toUpperCase())) return true;
  if (!author) return false;
  const login = author.toLowerCase();
  return botAllowlist.some((entry) => entry.toLowerCase() === login);
}

function decidePullRequestObservation(facts: ReconcilerFacts): DeliveryReconcilerDecision | undefined {
  if (facts.hasPublicationBinding !== true || !facts.pullRequestObservation) return undefined;
  const result = facts.pullRequestObservation;
  if (!result.ok) {
    return {
      action: "wait",
      code: "provider_unavailable",
      reason: "provider unavailable",
    };
  }

  const observation = result.observation;
  if (facts.publicationHeadSha && !sameSha(observation.headSha, facts.publicationHeadSha) &&
      facts.publicationHeadCovered !== true) {
    return {
      action: "wait",
      code: "publication_head_changed",
      reason: "published head changed; reconcile publication",
    };
  }
  if (observation.state === "merged") {
    return {
      action: "dispatch",
      phase: "integration",
      role: "integrator",
      reason: "the bound pull request is merged; reconcile and record its verified integration",
      reconcileOnly: true,
    };
  }
  if (observation.state === "closed") {
    return {
      action: "transition",
      status: "blocked",
      blocker: "pull_request_closed_unmerged",
      reason: "the bound pull request was closed without being merged",
    };
  }
  const autoMergePrerequisiteBlockers = facts.pullRequestMerge === "automatic"
    ? [...new Set(facts.readinessBlockers ?? [])].filter((blocker) =>
        blocker === "auto_merge_disallowed" || blocker === "target_branch_unprotected")
    : [];
  if (autoMergePrerequisiteBlockers.length > 0) {
    return {
      action: "wait",
      code: "readiness_blocked",
      reason: `pull-request auto-merge prerequisites remain blocked: ${autoMergePrerequisiteBlockers.join(", ")}`,
      blockers: autoMergePrerequisiteBlockers,
    };
  }
  if (observation.isDraft) {
    return { action: "wait", code: "draft", reason: "draft" };
  }

  const handledReviews = new Set(facts.handledReviewIds ?? []);
  const handledThreads = new Set(facts.handledThreadIds ?? []);
  const allowlist = facts.githubBotAllowlist ?? [];
  const ignoredReviewIds: string[] = [];
  const ignoredThreadIds: string[] = [];
  const actionableReviewIds = observation.reviews.flatMap((review) => {
    if (review.state.toUpperCase() !== "CHANGES_REQUESTED" || !review.commitId) return [];
    if (handledReviews.has(review.id)) return [];
    if (!trustedProviderAuthor(review.author, review.authorAssociation, allowlist)) {
      ignoredReviewIds.push(review.id);
      return [];
    }
    const isCurrentHead = sameSha(review.commitId, observation.headSha);
    const isUnhandledEarlierHead = !sameSha(review.commitId, observation.headSha);
    return isCurrentHead || isUnhandledEarlierHead ? [review.id] : [];
  });
  const actionableThreadIds = observation.threads.flatMap((thread) => {
    if (thread.isResolved || thread.isOutdated || handledThreads.has(thread.id)) return [];
    const first = thread.firstComment;
    if (!first || !trustedProviderAuthor(first.author, first.authorAssociation, allowlist)) {
      ignoredThreadIds.push(thread.id);
      return [];
    }
    return [thread.id];
  });
  if (actionableReviewIds.length > 0 || actionableThreadIds.length > 0) {
    if (facts.nativeAutoFix === "enabled" || facts.nativeAutoFix === "unknown") {
      return {
        action: "wait",
        code: "delegated_to_native_auto_fix",
        reason: facts.nativeAutoFix === "enabled"
          ? "native Auto-fix owns pull-request correction work"
          : "native Auto-fix ownership is unknown; suppressing competing pull-request correction work",
        ignoredReviewIds,
        ignoredThreadIds,
      };
    }
    const selectedReviews = new Set(actionableReviewIds);
    const selectedThreads = new Set(actionableThreadIds);
    return {
      action: "dispatch",
      phase: "pr_changes",
      role: "primary",
      reason: "trusted GitHub feedback requires a pull-request correction round",
      reviewIds: actionableReviewIds,
      threadIds: actionableThreadIds,
      pullRequestHeadSha: observation.headSha,
      findings: [
        ...observation.reviews.filter((review) => selectedReviews.has(review.id)).map((review) => ({
          id: review.id,
          kind: "review" as const,
          reviewerLogin: review.author,
          path: null,
          firstComment: null,
          firstCommentUrl: null,
        })),
        ...observation.threads.filter((thread) => selectedThreads.has(thread.id)).map((thread) => ({
          id: thread.id,
          kind: "thread" as const,
          reviewerLogin: thread.firstComment?.author ?? thread.author,
          path: thread.path,
          firstComment: thread.firstComment?.body ?? null,
          firstCommentUrl: thread.firstComment?.url ?? null,
        })),
      ],
    };
  }

  const failedChecks = observation.checks.some((check) =>
    check.conclusion !== null && FAILED_CHECK_CONCLUSIONS.has(check.conclusion.toUpperCase()));
  const approved = observation.reviewDecision?.toUpperCase() === "APPROVED";
  const reviewSatisfied = facts.reviewRequired !== true || approved;
  if (reviewSatisfied && failedChecks) {
    if (facts.nativeAutoFix === "enabled" || facts.nativeAutoFix === "unknown") {
      return {
        action: "wait",
        code: "delegated_to_native_auto_fix",
        reason: facts.nativeAutoFix === "enabled"
          ? "native Auto-fix owns failed-check correction work"
          : "native Auto-fix ownership is unknown; suppressing competing failed-check correction work",
      };
    }
    return {
      action: "dispatch",
      phase: "pr_checks_failed",
      role: "primary",
      reason: "a required pull-request check failed; investigate without merging",
      pullRequestHeadSha: observation.headSha,
      failedChecks: observation.checks.filter((check) =>
        check.conclusion !== null && FAILED_CHECK_CONCLUSIONS.has(check.conclusion.toUpperCase())).map((check) => ({
        name: check.name,
        url: check.url,
      })),
    };
  }
  const checksPending = observation.checks.some((check) =>
    check.conclusion === null || !PASSED_CHECK_CONCLUSIONS.has(check.conclusion.toUpperCase()));
  if (checksPending || observation.reviewDecision?.toUpperCase() === "REVIEW_REQUIRED") {
    return {
      action: "wait",
      code: checksPending ? "checks_pending" : "review_required",
      reason: checksPending ? "waiting for required pull-request checks" : "waiting for a GitHub review decision",
      ignoredReviewIds,
      ignoredThreadIds,
    };
  }
  if (approved && observation.mergeStateStatus.toUpperCase() === "CLEAN") {
    if (facts.nativeAutoMerge === "enabled" || facts.nativeAutoMerge === "unknown") {
      return {
        action: "wait",
        code: "delegated_to_native_auto_merge",
        reason: facts.nativeAutoMerge === "enabled"
          ? "native Auto-merge owns pull-request landing; GitHub auto-merge is not required"
          : "native Auto-merge ownership is unknown; deferring GitHub auto-merge guidance",
        ignoredReviewIds,
        ignoredThreadIds,
      };
    }
    if (facts.pullRequestMerge === "automatic") {
      if (observation.autoMerge) {
        return {
          action: "wait",
          code: "auto_merge_enabled",
          reason: "auto-merge enabled, waiting for GitHub",
          ignoredReviewIds,
          ignoredThreadIds,
        };
      }
      return {
        action: "wait",
        code: "auto_merge_enable_required",
        reason: "enable auto-merge on the pull request",
        ignoredReviewIds,
        ignoredThreadIds,
      };
    }
    return {
      action: "wait",
      code: "merge_ready",
      reason: "merge-ready, action required",
      ignoredReviewIds,
      ignoredThreadIds,
    };
  }
  return {
    action: "wait",
    code: "pull_request_pending",
    reason: "waiting for the bound pull request to become merge-ready",
    ignoredReviewIds,
    ignoredThreadIds,
  };
}

/** Decide at most one next step for a ticket from already authoritative facts. */
export function decideDeliveryReconciler(facts: ReconcilerFacts): DeliveryReconcilerDecision {
  if (facts.status !== "ready_to_integrate" && facts.status !== "in_review") {
    return {
      action: "wait",
      code: "status_not_reconcilable",
      reason: `delivery review reconciliation does not act from ${facts.status}`,
    };
  }

  const pullRequestDecision = decidePullRequestObservation(facts);
  if (pullRequestDecision) return pullRequestDecision;

  if (facts.status === "ready_to_integrate") {
    const blockers = [...new Set(facts.readinessBlockers ?? [])];
    const integrationBlockers = blockers.filter((blocker) => blocker !== "nothing_to_integrate");
    if (integrationBlockers.length > 0) return waitForBlockers(integrationBlockers);
    if (facts.integrationTrigger === "explicit") {
      return {
        action: "wait",
        code: "integration_explicit",
        reason: "integration is ready but the policy requires an explicit operator trigger",
      };
    }
    const decision = automaticDeliveryDispatch(facts, "ready work has automatic delivery policy");
    return decision.phase === "integration" && blockers.includes("nothing_to_integrate")
      ? { ...decision, reconcileOnly: true as const }
      : decision;
  }

  const effectiveReview = resolveReconcilerEffectiveReview(facts);
  const blockers = safetyBlockers(facts);
  if (blockers.length > 0) return waitForBlockers(blockers, effectiveReview);
  if (!effectiveReview) return noEffectiveDecision(facts);

  if (pendingActivationConfirmation(facts, effectiveReview)) {
    return {
      action: "wait",
      code: "approval_pending_confirmation",
      reason: `the accepted ${effectiveReview.source} approval predates reconciler activation and has not been confirmed`,
      effectiveReview,
    };
  }

  if (effectiveReview.result === "FAILED") {
    if (facts.reviewRound >= facts.reviewMaxRounds) {
      return {
        action: "transition",
        status: "blocked",
        reason: `review round ${facts.reviewRound} exhausted the maximum of ${facts.reviewMaxRounds}`,
        effectiveReview,
      };
    }
    return {
      action: "transition",
      status: "in_progress",
      reason: `the effective ${effectiveReview.source} review requested changes in round ${facts.reviewRound}`,
      effectiveReview,
    };
  }

  if (facts.handoff === "inline") {
    if (facts.integrationTrigger === "explicit") {
      return {
        action: "wait",
        code: "integration_explicit",
        reason: "the current SHA is approved but integration policy requires an explicit operator trigger",
        effectiveReview,
      };
    }
    return {
      ...automaticDeliveryDispatch(facts, "the effective review approved the current SHA for inline handoff"),
      effectiveReview,
    };
  }
  return {
    action: "transition",
    status: "ready_to_integrate",
    reason: "the effective review approved the current SHA for staged handoff",
    effectiveReview,
  };
}

/** Readable alias for callers phrased around a reconciliation pass. */
export const decideDeliveryReconciliation = decideDeliveryReconciler;
