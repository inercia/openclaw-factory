import { deliveryReadinessRevision } from "../../shared/delivery-blockers.ts";
import type { GatewayDeliveryState } from "../gateway/contracts.ts";
import { appendRepositoryAutoMergeBlockers } from "../delivery/repository-auto-merge.ts";
import type { PrObservationEntry, PrObservationIdentity } from "../scheduler/pr-observation-store.ts";

export interface RecoveryReadinessObservationReader {
  read(input: PrObservationIdentity): Promise<PrObservationEntry | undefined>;
}

/** Read the exact freshness facts used to guard a recovery prompt send. */
export async function readRecoveryDispatchReadiness(input: {
  readonly delivery: GatewayDeliveryState;
  readonly observations?: RecoveryReadinessObservationReader;
  readonly workspaceId: string;
  readonly ticketId: string;
}): Promise<{ headSha: string; targetSha: string; readinessRevision: string }> {
  const { readiness, policy } = await input.delivery.readCachedDelivery(
    input.workspaceId,
    input.ticketId,
    undefined,
    { refresh: true },
  );
  const observation = input.observations
    ? await input.observations.read({ workspaceId: input.workspaceId, ticketId: input.ticketId })
    : undefined;
  const blockers = appendRepositoryAutoMergeBlockers(
    readiness.blockers,
    policy,
    readiness.requirements?.mode,
    observation?.repositoryAutoMerge,
  );
  return {
    headSha: readiness.headSha,
    targetSha: readiness.targetSha,
    readinessRevision: deliveryReadinessRevision({
      headSha: readiness.headSha,
      targetSha: readiness.targetSha,
      worktreeClean: readiness.worktreeClean,
      blockers,
      ...(readiness.check ? { check: readiness.check } : {}),
      ...(readiness.staleCheck ? { staleCheck: readiness.staleCheck } : {}),
      ...(readiness.review ? { review: readiness.review } : {}),
      ...(readiness.agentReview ? { agentReview: readiness.agentReview } : {}),
      ...(readiness.humanReview ? { humanReview: readiness.humanReview } : {}),
      ...(readiness.effectiveReview ? { effectiveReview: readiness.effectiveReview } : {}),
      reviewRound: readiness.reviewRound,
      ...(readiness.reviewMaxRounds !== undefined
        ? { reviewMaxRounds: readiness.reviewMaxRounds }
        : {}),
      ...(readiness.staleReview ? { staleReview: readiness.staleReview } : {}),
      rejectedReviews: readiness.rejectedReviews,
      ...(readiness.requirements ? { requirements: readiness.requirements } : {}),
    }),
  };
}
