import type { DeliveryRequirements, DeliveryReviewer } from "./delivery-policy.ts";
import type { DeliveryEvidenceState } from "./delivery-evidence.ts";
import type {
  DeliveryRecordDiagnostic,
  DeliveryRecordState,
  RegisteredHumanReview,
  RejectedDeliveryReview,
  ResolvedDeliveryRecord,
} from "../../shared/delivery-records.ts";
import {
  deliveryReviewRound,
  latestDeliveryRecord,
  resolveDeliveryReviews,
  resolveEffectiveDeliveryReview,
} from "../../shared/delivery-records.ts";
import { parseDeliveryActor } from "../../shared/delivery-actors.ts";

export interface DeliveryReadiness {
  readonly headSha: string;
  readonly worktreeClean: boolean;
  readonly repositoryId: string;
  readonly repositoryRoot: string;
  readonly worktreePath: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly targetSha: string;
  /** Reviewed/checked source when a publication head is proven equivalent. */
  readonly coveredSourceSha?: string;
  readonly check?: DeliveryRecordState;
  readonly review?: DeliveryRecordState;
  /** Independently attributable automated-agent review for the current SHA. */
  readonly agentReview?: DeliveryRecordState;
  /** Independently attributable human/operator review for the current SHA. */
  readonly humanReview?: DeliveryRecordState;
  /** Effective result after applying schema-version reviewer precedence. */
  readonly effectiveReview?: DeliveryRecordState;
  /** One plus the number of distinct older source SHAs with accepted effective failures. */
  readonly reviewRound: number;
  /** Store policy cap for review rounds, when delivery policy is available. */
  readonly reviewMaxRounds?: number;
  /** Current or stale review records rejected by attribution/SHA rules. */
  readonly rejectedReviews: readonly RejectedDeliveryReview[];
  /** Newest record of that kind that names a different commit, read-only. */
  readonly staleCheck?: DeliveryRecordState;
  readonly staleReview?: DeliveryRecordState;
  readonly diagnostics: readonly DeliveryRecordDiagnostic[];
  readonly blockers: readonly string[];
  readonly legacy: boolean;
  readonly requirements?: DeliveryRequirements;
}

function validLegacyCheck(state: DeliveryEvidenceState, headSha: string): DeliveryRecordState | undefined {
  if (state.status !== "valid") return undefined;
  const implementation = state.evidence.implementation;
  if (!implementation || implementation.headSha.toLowerCase() !== headSha.toLowerCase()) return undefined;
  if (implementation.checks.length === 0 || implementation.checks.some((check) => check.status !== "passed")) return undefined;
  return {
    sha: implementation.headSha.toLowerCase(),
    result: "OK",
    text: "Legacy verified implementation checks",
    commentId: "legacy:openclawDelivery",
    createdAt: "",
  };
}

export interface DeliveryReviewIdentity {
  readonly primarySessionKey: string;
  readonly primaryActor: string;
  readonly primaryAgentId?: string;
  readonly primaryRunId?: string;
  readonly reviewerSessionKey: string;
  readonly reviewerActor: string;
  readonly reviewerAgentId?: string;
  readonly reviewerRunId?: string;
  readonly reviewerHasActiveRun?: boolean;
  readonly reviewerStatus?: string;
  readonly reviewerRunStateError?: string;
}

function latestForeignRecord(
  records: readonly ResolvedDeliveryRecord[],
  kind: "check" | "review",
  headSha: string,
): DeliveryRecordState | undefined {
  const candidates = records.filter(
    (record) => record.kind === kind && record.resolvedSha !== headSha,
  );
  const record = candidates.at(-1);
  return record
    ? {
        sha: record.resolvedSha,
        result: record.result,
        text: record.text,
        commentId: record.commentId,
        createdAt: record.createdAt,
        ...(record.author ? { author: record.author } : {}),
      }
    : undefined;
}

function rejectedReviewBlocker(reason: RejectedDeliveryReview["reason"]): string {
  switch (reason) {
    case "review_sha_stale":
      return "review_sha_stale";
    case "review_agent_primary_session":
    case "review_agent_run_reused":
      return "review_not_independent";
    case "review_agent_run_unverifiable":
      return "reviewer_run_unverifiable";
    case "review_human_unregistered":
      return "review_human_unregistered";
    case "review_author_missing":
    case "review_agent_actor_unverified":
    case "review_author_unknown":
      return "reviewer_identity_unverified";
  }
}

export function buildDeliveryReadiness(input: {
  readonly headSha: string;
  readonly worktreeClean: boolean;
  /** Commits ahead of the target tip; zero or a matching tip means nothing to integrate. */
  readonly commitsAhead?: number;
  readonly records: readonly ResolvedDeliveryRecord[];
  readonly diagnostics?: readonly DeliveryRecordDiagnostic[];
  readonly evidenceState: DeliveryEvidenceState;
  readonly requireReview?: boolean;
  readonly reviewIndependent?: boolean;
  readonly reviewSchemaVersion?: number;
  readonly reviewReviewer?: DeliveryReviewer;
  readonly reviewMaxRounds?: number;
  readonly reviewIdentity?: DeliveryReviewIdentity;
  readonly registeredHumanReviews?: readonly RegisteredHumanReview[];
  readonly reviewerSessionAmbiguous?: boolean;
  readonly requirements?: DeliveryRequirements;
  readonly repositoryId: string;
  readonly repositoryRoot: string;
  readonly worktreePath: string;
  readonly sourceBranch: string;
  readonly targetBranch: string;
  readonly targetSha: string;
  readonly publicationCoverage?: {
    readonly reviewedSha: string;
    readonly covered: boolean;
  };
}): DeliveryReadiness {
  const headSha = input.headSha.toLowerCase();
  const recordSha = input.publicationCoverage?.covered
    ? input.publicationCoverage.reviewedSha.toLowerCase()
    : headSha;
  const checkRecord = latestDeliveryRecord(input.records, "check", recordSha);
  const currentReviews = input.records.filter((record) =>
    record.kind === "review" && record.resolvedSha === recordSha,
  );
  const identity = input.reviewIdentity;
  const accepted = resolveDeliveryReviews({
    records: input.records,
    headSha: recordSha,
    ...(identity ? {
      attribution: {
        primarySessionKey: identity.primarySessionKey,
        primaryActor: identity.primaryActor,
        ...(identity.primaryRunId ? { primaryRunId: identity.primaryRunId } : {}),
        reviewerSessionKey: identity.reviewerSessionKey,
        reviewerActor: identity.reviewerActor,
        ...(identity.reviewerAgentId ? { reviewerAgentId: identity.reviewerAgentId } : {}),
        ...(identity.reviewerRunId ? { reviewerRunId: identity.reviewerRunId } : {}),
      },
    } : {}),
    ...(input.registeredHumanReviews
      ? { registeredHumanReviews: input.registeredHumanReviews }
      : {}),
  });
  const { agentReview, humanReview } = accepted;
  const mode = input.reviewReviewer;
  const effectiveReview = resolveEffectiveDeliveryReview({
    reviewer: mode ?? "agent",
    ...(agentReview ? { agentReview } : {}),
    ...(humanReview ? { humanReview } : {}),
  });
  const roundContext = {
    reviewer: mode ?? "agent",
    ...(identity ? {
      attribution: {
        primarySessionKey: identity.primarySessionKey,
        primaryActor: identity.primaryActor,
        ...(identity.primaryRunId ? { primaryRunId: identity.primaryRunId } : {}),
        reviewerSessionKey: identity.reviewerSessionKey,
        reviewerActor: identity.reviewerActor,
        ...(identity.reviewerAgentId ? { reviewerAgentId: identity.reviewerAgentId } : {}),
        ...(identity.reviewerRunId ? { reviewerRunId: identity.reviewerRunId } : {}),
      },
    } : {}),
    ...(input.registeredHumanReviews
      ? { registeredHumanReviews: input.registeredHumanReviews }
      : {}),
  } as const;
  const reviewRound = deliveryReviewRound(input.records, recordSha, roundContext);
  const legacy = checkRecord ? undefined : validLegacyCheck(input.evidenceState, recordSha);
  const check = checkRecord ?? legacy;
  const staleCheck = check ? undefined : latestForeignRecord(input.records, "check", recordSha);
  const staleReview = effectiveReview ? undefined : latestForeignRecord(input.records, "review", recordSha);
  const diagnostics = input.diagnostics ?? [];
  const blockers: string[] = diagnostics
    .filter((entry) => entry.code === "comments_unavailable")
    .map((entry) => entry.code);
  if (input.publicationCoverage && !input.publicationCoverage.covered) {
    const reviewedSha = input.publicationCoverage.reviewedSha.toLowerCase();
    const reviewed = resolveDeliveryReviews({
      records: input.records,
      headSha: reviewedSha,
      ...(identity ? {
        attribution: {
          primarySessionKey: identity.primarySessionKey,
          primaryActor: identity.primaryActor,
          ...(identity.primaryRunId ? { primaryRunId: identity.primaryRunId } : {}),
          reviewerSessionKey: identity.reviewerSessionKey,
          reviewerActor: identity.reviewerActor,
          ...(identity.reviewerAgentId ? { reviewerAgentId: identity.reviewerAgentId } : {}),
          ...(identity.reviewerRunId ? { reviewerRunId: identity.reviewerRunId } : {}),
        },
      } : {}),
      ...(input.registeredHumanReviews
        ? { registeredHumanReviews: input.registeredHumanReviews }
        : {}),
    });
    if (input.records.some((record) => record.kind === "check" && record.resolvedSha === reviewedSha)) {
      blockers.push("check_source_stale");
    }
    if (reviewed.agentReview) blockers.push("agent_review_source_stale");
    if (reviewed.humanReview) blockers.push("human_review_source_stale");
  }
  if (!input.worktreeClean) blockers.push("worktree_dirty");
  if (input.commitsAhead === 0 || headSha === input.targetSha.toLowerCase()) {
    blockers.push("nothing_to_integrate");
  }
  if (input.requirements?.verification !== false && !check) {
    const stale = input.records.some((record) => record.kind === "check" && record.resolvedSha !== recordSha);
    blockers.push(stale ? "check_stale" : "check_missing");
  } else if (input.requirements?.verification !== false && check?.result !== "OK") {
    blockers.push("check_failed");
  }
  if (input.requireReview) {
    const humanRejected = humanReview?.result === "FAILED";
    const humanOverrode = humanReview?.result === "OK" && humanReview.override === true;
    const agentRequired = mode !== "human" && !humanRejected && !humanOverrode;
    if (agentRequired) {
      if (input.reviewerSessionAmbiguous) blockers.push("reviewer_session_ambiguous");
      if (identity?.reviewerHasActiveRun === true || identity?.reviewerStatus === "running" || identity?.reviewerStatus === "queued") {
        blockers.push("reviewer_session_active");
      } else if (identity && (identity.reviewerHasActiveRun === undefined || identity.reviewerRunStateError)) {
        blockers.push("reviewer_run_unverifiable");
      }
    }
    const effectiveApproved = effectiveReview?.result === "OK";
    if (!effectiveApproved) {
      if (mode === "human" || mode === "both") {
        if (!humanReview) blockers.push("review_human_missing");
        if (mode === "both" && !agentReview) blockers.push("review_agent_missing");
      } else if (!effectiveReview) {
        blockers.push("review_missing");
      }
      if (effectiveReview?.result === "FAILED") {
        blockers.push(effectiveReview === humanReview ? "review_human_rejected" : "review_failed");
      }
      if (mode !== "human" && currentReviews.length > 0 && !identity) {
        blockers.push("reviewer_identity_unverified");
      } else if (mode !== "human" && currentReviews.length > 0 && identity &&
          !currentReviews.some((record) => record.author === identity.reviewerActor)) {
        const hasHumanRecord = humanReview || currentReviews.some((record) =>
          parseDeliveryActor(record.author ?? "")?.kind === "operator"
        );
        if (!hasHumanRecord) blockers.push("reviewer_identity_unverified");
      }
      for (const rejected of accepted.rejectedReviews) {
        blockers.push(rejectedReviewBlocker(rejected.reason));
      }
      for (const diagnostic of diagnostics) {
        if (diagnostic.kind === "review" && parseDeliveryActor(diagnostic.author ?? "")?.kind === "operator") {
          blockers.push("review_human_record_malformed");
        }
      }
    }
    if (input.reviewIndependent && agentRequired) {
      if (!identity) blockers.push("reviewer_identity_unverified");
      else if (
        identity.reviewerSessionKey === identity.primarySessionKey ||
        identity.reviewerActor === identity.primaryActor ||
        (identity.reviewerAgentId && identity.primaryAgentId &&
          identity.reviewerAgentId.toLowerCase() === identity.primaryAgentId.toLowerCase() &&
          identity.reviewerRunId === identity.primaryRunId)
      ) {
        blockers.push("review_not_independent");
      } else if (!identity.reviewerRunId) {
        blockers.push("review_run_missing");
      }
    }
  }
  return {
    headSha,
    worktreeClean: input.worktreeClean,
    repositoryId: input.repositoryId,
    repositoryRoot: input.repositoryRoot,
    worktreePath: input.worktreePath,
    sourceBranch: input.sourceBranch,
    targetBranch: input.targetBranch,
    targetSha: input.targetSha,
    ...(input.publicationCoverage?.covered ? { coveredSourceSha: recordSha } : {}),
    ...(check ? { check } : {}),
    ...(effectiveReview ? { review: effectiveReview, effectiveReview } : {}),
    ...(agentReview ? { agentReview } : {}),
    ...(humanReview ? { humanReview } : {}),
    reviewRound,
    ...(input.reviewMaxRounds !== undefined ? { reviewMaxRounds: input.reviewMaxRounds } : {}),
    rejectedReviews: accepted.rejectedReviews,
    ...(staleCheck ? { staleCheck } : {}),
    ...(staleReview ? { staleReview } : {}),
    diagnostics,
    blockers: [...new Set(blockers)],
    legacy: Boolean(legacy),
    ...(input.requirements ? { requirements: input.requirements } : {}),
  };
}
