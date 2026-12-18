import type { PassCard } from "../../shared/scheduler-pass.ts";
import {
  decideDeliveryReconciler,
  type DeliveryReconcilerDecision,
  type NativeAutoFixState,
  type NativeAutoMergeState,
  type ReconcilerReview,
} from "../delivery/delivery-reconciler.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import type { ReconcilerActivation } from "./reconciler-confirmations.ts";
import type { ObservePullRequestResult } from "../delivery/pull-request-observation.ts";

interface SchedulerProviderDeliveryStatus {
  readonly pullRequestObservation?: ObservePullRequestResult;
  readonly handledReviewIds?: readonly string[];
  readonly handledThreadIds?: readonly string[];
  readonly publicationHeadCovered?: boolean;
  readonly nativeAutoFix?: NativeAutoFixState;
  readonly nativeAutoMerge?: NativeAutoMergeState;
}

export interface SchedulerReconcilerReceipt {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly episode: string;
  readonly policyRevision: string;
  readonly readinessRevision?: string;
  readonly sourceStatus: string;
  readonly intendedStatus?: string;
  readonly action: "transition" | "dispatch" | "wait";
  readonly decisionSource: "agent" | "human" | "human_override";
  readonly reviewedSha: string;
  readonly decisionCommentId: string;
  readonly agentCommentId?: string;
  readonly humanCommentId?: string;
  readonly override: boolean;
  readonly state: "observed" | "applied" | "failed";
  readonly reason: string;
  readonly recordedAt: string;
}

export interface SchedulerReconcilerPlan {
  readonly ticketId: string;
  readonly episode: string;
  readonly action: DeliveryReconcilerDecision["action"];
  readonly decision: DeliveryReconcilerDecision;
  readonly policyRevision: string;
  readonly readinessRevision?: string;
  readonly expectedStatus: string;
  readonly expectedAssignee: string;
  readonly headSha: string;
}

function reviewOf(
  review: PassCard["delivery"] extends infer _T
    ? NonNullable<PassCard["delivery"]>["agentReview"]
    : never,
): ReconcilerReview | undefined {
  if (!review?.sha || !review.result || !review.commentId) return undefined;
  return {
    sha: review.sha,
    result: review.result,
    text: review.text,
    commentId: review.commentId,
    ...(review.author ? { author: review.author } : {}),
    ...(review.createdAt ? { createdAt: review.createdAt } : {}),
    ...(review.override !== undefined ? { override: review.override } : {}),
  };
}

export function schedulerReconcilerEpisode(
  card: PassCard,
  policyRevision: string,
  observationRevision?: string,
): string {
  const delivery = card.delivery;
  const effective = delivery?.effectiveReview;
  return [
    card.status,
    policyRevision,
    delivery?.headSha ?? "no-sha",
    delivery?.readinessRevision ?? "no-readiness",
    effective?.sha ?? "no-review",
    effective?.commentId ?? "no-comment",
    observationRevision ?? "no-pr-observation",
  ].join("@");
}

export function planSchedulerReconciler(input: {
  readonly cards: readonly PassCard[];
  readonly deliveryStatuses?: ReadonlyMap<string, SchedulerProviderDeliveryStatus>;
  readonly githubBotAllowlist?: readonly string[];
  readonly policyState: DeliveryPolicyState;
  readonly mode: "off" | "observe" | "apply";
  readonly activation?: ReconcilerActivation;
  readonly confirmedCommentIds?: ReadonlySet<string>;
}): readonly SchedulerReconcilerPlan[] {
  if (input.policyState.status !== "initialized") return [];
  const policy = input.policyState.policy;
  const plans: SchedulerReconcilerPlan[] = [];
  for (const card of input.cards) {
    const delivery = card.delivery;
    const deliveryStatus = input.deliveryStatuses?.get(card.id);
    const observation = deliveryStatus?.pullRequestObservation;
    const providerBound = delivery?.publication !== undefined && observation !== undefined;
    if (!providerBound && (input.mode === "off" || card.status !== "in_review")) continue;
    if (!delivery?.headSha || !delivery.readinessRevision || !card.agentId) continue;
    const agentReview = reviewOf(delivery.agentReview);
    const humanReview = reviewOf(delivery.humanReview);
    if (!providerBound && !agentReview && !humanReview) continue;
    const decision = decideDeliveryReconciler({
      status: card.status,
      headSha: delivery.headSha,
      reviewer: policy.review.reviewer === "both" ? "both" :
        policy.review.reviewer === "human" ? "human" : "agent",
      ...(agentReview ? { agentReview } : {}),
      ...(humanReview ? { humanReview } : {}),
      reviewRound: delivery.reviewRound ?? 0,
      reviewMaxRounds: delivery.reviewMaxRounds ?? policy.review.maxRounds,
      readinessBlockers: delivery.blockerCodes ?? [],
      handoff: policy.integration.handoff ?? "staged",
      integrationTrigger: policy.integration.trigger ?? "automatic",
      integrationMode: policy.integrationMode,
      pullRequestMerge: policy.pullRequest?.merge ?? "manual",
      hasPublicationBinding: delivery.publication !== undefined,
      ...(delivery.publication ? { publicationHeadSha: delivery.publication.sourceSha } : {}),
      ...(observation ? { pullRequestObservation: observation } : {}),
      ...(deliveryStatus?.handledReviewIds ? { handledReviewIds: deliveryStatus.handledReviewIds } : {}),
      ...(deliveryStatus?.handledThreadIds ? { handledThreadIds: deliveryStatus.handledThreadIds } : {}),
      ...(deliveryStatus?.publicationHeadCovered !== undefined
        ? { publicationHeadCovered: deliveryStatus.publicationHeadCovered }
        : {}),
      githubBotAllowlist: input.githubBotAllowlist ?? [],
      reviewRequired: policy.review.required,
      ...(deliveryStatus?.nativeAutoFix ? { nativeAutoFix: deliveryStatus.nativeAutoFix } : {}),
      ...(deliveryStatus?.nativeAutoMerge ? { nativeAutoMerge: deliveryStatus.nativeAutoMerge } : {}),
      ...(input.activation ? { activation: input.activation } : {}),
      confirmedCommentIds: [...(input.confirmedCommentIds ?? [])].flatMap((entry) => {
        const prefix = `${card.id}\u0000`;
        return entry.startsWith(prefix) ? [entry.slice(prefix.length)] : [entry];
      }),
    });
    const episode = schedulerReconcilerEpisode(
      card,
      input.policyState.revision,
      observation?.ok ? observation.revision : undefined,
    );
    plans.push({
      ticketId: card.id,
      episode,
      action: decision.action,
      decision,
      policyRevision: input.policyState.revision,
      ...(delivery.readinessRevision ? { readinessRevision: delivery.readinessRevision } : {}),
      expectedStatus: card.status,
      expectedAssignee: card.agentId,
      headSha: delivery.headSha,
    });
  }
  return plans.toSorted((left, right) => left.ticketId.localeCompare(right.ticketId));
}

export function reconcilerReceiptOf(input: {
  readonly workspaceId: string;
  readonly plan: SchedulerReconcilerPlan;
  readonly card: PassCard;
  readonly state: SchedulerReconcilerReceipt["state"];
  readonly recordedAt: string;
}): SchedulerReconcilerReceipt | undefined {
  const decision = input.plan.decision;
  const effectiveReview = "effectiveReview" in decision ? decision.effectiveReview : undefined;
  if (!effectiveReview?.review.commentId) return undefined;
  const delivery = input.card.delivery;
  return {
    id: `reconciler:${input.workspaceId}:${input.card.id}:${input.plan.episode}`,
    workspaceId: input.workspaceId,
    ticketId: input.card.id,
    episode: input.plan.episode,
    policyRevision: input.plan.policyRevision,
    ...(input.plan.readinessRevision ? { readinessRevision: input.plan.readinessRevision } : {}),
    sourceStatus: input.plan.expectedStatus,
    ...(decision.action === "transition" ? { intendedStatus: decision.status } : {}),
    action: decision.action,
    decisionSource: effectiveReview.source,
    reviewedSha: effectiveReview.review.sha,
    decisionCommentId: effectiveReview.review.commentId,
    ...(delivery?.agentReview?.commentId ? { agentCommentId: delivery.agentReview.commentId } : {}),
    ...(delivery?.humanReview?.commentId ? { humanCommentId: delivery.humanReview.commentId } : {}),
    override: effectiveReview.source === "human_override",
    state: input.state,
    reason: decision.reason,
    recordedAt: input.recordedAt,
  };
}
