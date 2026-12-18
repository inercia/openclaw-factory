import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { ExecutorClient } from "../../shared/scheduler-executor.ts";
import { createHash } from "node:crypto";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { TicketSessionClaim } from "../../shared/session-launch.ts";
import type { DeliveryAgentAccess } from "../delivery/delivery-agents.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import {
  planDeliveryPhases,
  planPullRequestCorrection,
  type DeliveryPhasePlan,
  type DeliveryPhaseReceipt,
} from "./scheduler-delivery.ts";
import type { TicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import type { SchedulerReconcilerPlan } from "./scheduler-reconciler.ts";
import type { NativeAutoFixState } from "../delivery/delivery-reconciler.ts";

export interface SchedulerDeliveryOrchestrationInput {
  readonly workspaceId: string;
  readonly cards: readonly PassCard[];
  readonly links: SessionLinkIndex;
  readonly backendLaunch: boolean;
  readonly exclusiveOwnerId?: string;
  readonly token: string;
  readonly group?: string;
  readonly sessionClaim?: TicketSessionClaim;
  readonly receipts: Map<string, DeliveryPhaseReceipt>;
  readonly knownAgentIds: readonly string[] | null;
  readonly agentAccess: (agentId: string) => DeliveryAgentAccess;
  readonly readPolicy: (workspaceId: string) => Promise<DeliveryPolicyState>;
  readonly readAutoIntegrate?: (workspaceId: string) => Promise<boolean>;
  readonly reviewCapability?: () => Promise<boolean>;
  readonly readCards: (workspaceId: string) => Promise<readonly PassCard[]>;
  readonly readLinks: (workspaceId: string) => Promise<SessionLinkIndex>;
  readonly cardsWithDeliveryRecords: (workspaceId: string, cards: readonly PassCard[]) => Promise<readonly PassCard[]>;
  readonly client: () => ExecutorClient;
  readonly phaseDispatcher?: TicketPhaseDispatcher;
  readonly runStateOf: (links: SessionLinkIndex) => (key: string) => boolean | undefined;
  readonly persist: (required?: boolean) => Promise<boolean>;
  readonly recordFailure: (reason: string) => void;
  readonly recordPhasePrompt: (
    workspaceId: string,
    ticketId: string,
    phase: DeliveryPhasePlan["phase"],
    reconcileOnly: boolean,
  ) => Promise<void>;
  readonly recordIntegrationReceipt: (input: {
    readonly id: string;
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly title: string;
    readonly sessionKey: string;
    readonly schedulerToken: string;
  }) => Promise<void>;
  readonly now: () => number;
  readonly log: (message: string) => void;
  readonly readNativeAutoFix?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly fresh?: boolean;
  }) => Promise<NativeAutoFixState | undefined>;
  readonly reconcilerMode?: "off" | "observe" | "apply";
  readonly reconcilerPlans?: readonly SchedulerReconcilerPlan[];
  readonly markPrObservationHandled?: (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly reviewIds?: readonly string[];
    readonly threadIds?: readonly string[];
  }) => Promise<unknown>;
}

export async function runSchedulerDeliveryOrchestration(
  input: SchedulerDeliveryOrchestrationInput,
): Promise<{ readonly plans: DeliveryPhasePlan[]; readonly dispatches: number }> {
  const { workspaceId, cards, links, backendLaunch, exclusiveOwnerId, token, receipts: deliveryReceipts } = input;

    if (input.markPrObservationHandled) {
      for (const receipt of [...deliveryReceipts.values()]) {
        if (receipt.workspaceId !== workspaceId || receipt.phase !== "pr_changes" ||
            receipt.state !== "sent" || receipt.handledIdsRecorded === true ||
            (!receipt.reviewIds?.length && !receipt.threadIds?.length)) continue;
        try {
          await input.markPrObservationHandled({
            workspaceId,
            ticketId: receipt.ticketId,
            ...(receipt.reviewIds ? { reviewIds: receipt.reviewIds } : {}),
            ...(receipt.threadIds ? { threadIds: receipt.threadIds } : {}),
          });
          deliveryReceipts.set(receipt.id, { ...receipt, handledIdsRecorded: true });
          await input.persist(true);
        } catch (error) {
          input.recordFailure(`${receipt.ticketId}: sent PR finding ids could not be recorded: ${String(error)}`);
        }
      }
    }

    const policyState = await input.readPolicy(workspaceId);
    const autoIntegrate = input.readAutoIntegrate
      ? await input.readAutoIntegrate(workspaceId).catch(() => false)
      : undefined;
    const reviewCapability = backendLaunch &&
      (input.reviewCapability ? await input.reviewCapability() : true);
    const enrichedCards = await input.cardsWithDeliveryRecords(
      workspaceId,
      exclusiveOwnerId ? cards.filter((card) => card.id === exclusiveOwnerId) : cards,
    );
    let plans = planDeliveryPhases({
      workspaceId,
      cards: enrichedCards,
      policyState,
      links,
      receipts: [...deliveryReceipts.values()],
      reviewCapability,
      knownAgentIds: input.knownAgentIds,
      agentAccess: input.agentAccess,
      ...(autoIntegrate === undefined ? {} : { autoIntegrate }),
    });
    for (const reconciler of input.reconcilerPlans ?? []) {
      const decision = reconciler.decision;
      if (decision.action !== "dispatch" ||
          (decision.phase !== "pr_changes" && decision.phase !== "pr_checks_failed")) continue;
      const card = enrichedCards.find((entry) => entry.id === reconciler.ticketId);
      if (!card) continue;
      plans = plans.filter((plan) => plan.ticketId !== card.id);
      plans.push(planPullRequestCorrection({
        card,
        links,
        receipts: [...deliveryReceipts.values()],
        workspaceId,
        episode: reconciler.episode,
        phase: decision.phase,
        headSha: decision.pullRequestHeadSha ?? card.delivery?.headSha ?? card.delivery?.implementationSha ?? "",
        ...(decision.reviewIds ? { reviewIds: decision.reviewIds } : {}),
        ...(decision.threadIds ? { threadIds: decision.threadIds } : {}),
        ...(decision.findings ? { findings: decision.findings } : {}),
        ...(decision.failedChecks ? { failedChecks: decision.failedChecks } : {}),
        observeOnly: input.reconcilerMode === "observe",
        handlerAvailable: Boolean(input.markPrObservationHandled),
      }));
    }
    if (input.reconcilerMode) {
      plans = plans.map((plan) => {
        const reconciler = input.reconcilerPlans?.find((entry) => entry.ticketId === plan.ticketId);
        if (!reconciler) return plan;
        if (reconciler.action === "wait") {
          return { ...plan, action: "pending" as const, reason: reconciler.decision.reason };
        }
        if (plan.action !== "dispatch" || (plan.phase !== "publication" && plan.phase !== "integration")) return plan;
        const reconcilerPhase = reconciler.decision.action === "dispatch" ? reconciler.decision.phase : undefined;
        const dispatchAllowed = (input.reconcilerMode === "apply" || input.reconcilerMode === "off") &&
          reconciler.action === "dispatch" && reconcilerPhase === plan.phase;
        return dispatchAllowed ? plan : {
          ...plan,
          action: "pending" as const,
          reason: input.reconcilerMode === "observe"
            ? `observed ${reconciler.decision.reason}; no ${plan.phase} prompt is sent in observe mode`
            : reconcilerPhase !== undefined && reconcilerPhase !== plan.phase
              ? `reconciler requires ${reconcilerPhase}, but the freshly planned phase is ${plan.phase}`
              : reconciler.decision.reason,
        };
      });
    }
    let dispatches = 0;
    for (const plan of [...plans]) {
      if (plan.action !== "dispatch" || !backendLaunch) continue;
      const freshCards = await input.readCards(workspaceId);
      const freshPolicy = await input.readPolicy(workspaceId);
      const freshLinks = await input.readLinks(workspaceId);
      // Keep the freshly read delivery evidence for the prompt as well as the
      // decision, so an accepted plan can never merge a stale source SHA.
      const plannedCards = await input.cardsWithDeliveryRecords(
        workspaceId,
        freshCards.filter((entry) => entry.id === plan.ticketId),
      );
      const correction = plan.phase === "pr_changes" || plan.phase === "pr_checks_failed";
      const freshCard = plannedCards.find((entry) => entry.id === plan.ticketId);
      const revalidated = correction && freshCard && plan.pullRequestCorrection
        ? planPullRequestCorrection({
            card: freshCard,
            links: freshLinks,
            receipts: [...deliveryReceipts.values()],
            workspaceId,
            episode: plan.episode,
            phase: plan.phase,
            ...plan.pullRequestCorrection,
            handlerAvailable: Boolean(input.markPrObservationHandled),
          })
        : planDeliveryPhases({
            workspaceId,
            cards: plannedCards,
            policyState: freshPolicy,
            links: freshLinks,
            receipts: [...deliveryReceipts.values()],
            reviewCapability,
            knownAgentIds: input.knownAgentIds,
            agentAccess: input.agentAccess,
            ...(input.readAutoIntegrate
              ? { autoIntegrate: await input.readAutoIntegrate(workspaceId).catch(() => false) }
              : {}),
          }).find((entry) => entry.ticketId === plan.ticketId && entry.phase === plan.phase);
      plans = plans.filter((entry) => entry !== plan);
      if (!revalidated || revalidated.action !== "dispatch" || revalidated.episode !== plan.episode ||
        revalidated.role !== plan.role || revalidated.agentId !== plan.agentId) {
        if (revalidated) plans.push(revalidated);
        else plans.push({ ...plan, action: "pending", reason: "ticket is no longer in this delivery phase" });
        continue;
      }
      const card = plannedCards.find((entry) => entry.id === plan.ticketId)
        ?? freshCards.find((entry) => entry.id === plan.ticketId);
      if (!card) {
        plans.push({ ...plan, action: "pending", reason: "ticket could not be re-read before dispatch" });
        continue;
      }
      if (correction && input.readNativeAutoFix) {
        let nativeAutoFix: NativeAutoFixState | undefined;
        try {
          nativeAutoFix = await input.readNativeAutoFix({
            workspaceId,
            ticketId: card.id,
            fresh: true,
          });
        } catch {
          nativeAutoFix = "unknown";
        }
        if (nativeAutoFix === "enabled" || nativeAutoFix === "unknown") {
          plans.push({
            ...revalidated,
            action: "pending",
            reason: nativeAutoFix === "enabled"
              ? "native Auto-fix enabled before correction dispatch"
              : "native Auto-fix ownership is unknown before correction dispatch",
          });
          continue;
        }
      }
      const handledIds = [
        ...(revalidated.pullRequestCorrection?.reviewIds ?? []),
        ...(revalidated.pullRequestCorrection?.threadIds ?? []),
      ].toSorted();
      const idsHash = createHash("sha256").update(handledIds.join("\0"), "utf8").digest("hex");
      const receiptId = revalidated.phase === "pr_changes"
        ? `pr_changes:${revalidated.episode}:${idsHash}`
        : revalidated.phase === "pr_checks_failed"
          ? `pr_checks_failed:${revalidated.episode}:${idsHash || "none"}`
          : revalidated.phase === "integration"
            ? `delivery:${workspaceId}:${card.id}:${revalidated.episode}:${revalidated.reconcileOnly ? "reconcile_only" : "integrate"}`
            : `delivery:${workspaceId}:${card.id}:${revalidated.episode}`;
      const effectiveReview = card.delivery?.effectiveReview;
      const humanReview = card.delivery?.humanReview;
      const decisionSource = effectiveReview?.commentId && effectiveReview.commentId === humanReview?.commentId
        ? (humanReview.override === true ? "human_override" as const : "human" as const)
        : effectiveReview ? "agent" as const : undefined;
      const receiptFacts = {
        id: receiptId,
        workspaceId,
        ticketId: card.id,
        phase: revalidated.phase,
        episode: revalidated.episode,
        role: revalidated.role,
        ...(revalidated.policyRevision ? { policyRevision: revalidated.policyRevision } : {}),
        ...(revalidated.sourceSha ? { sourceSha: revalidated.sourceSha } : {}),
        ...(revalidated.phase === "integration"
          ? { purpose: revalidated.reconcileOnly ? "reconcile_only" as const : "integrate" as const }
          : {}),
        sentAt: new Date(input.now()).toISOString(),
        ...(revalidated.reconcileOnly ? { reconcileOnly: true } : {}),
        ...(decisionSource ? { decisionSource } : {}),
        ...(effectiveReview?.sha ? { reviewedSha: effectiveReview.sha } : {}),
        ...(card.delivery?.agentReview?.commentId
          ? { agentCommentId: card.delivery.agentReview.commentId }
          : {}),
        ...(card.delivery?.humanReview?.commentId
          ? { humanCommentId: card.delivery.humanReview.commentId }
          : {}),
        ...(decisionSource === "human_override" ? { override: true } : {}),
        ...(revalidated.pullRequestCorrection?.reviewIds
          ? { reviewIds: revalidated.pullRequestCorrection.reviewIds }
          : {}),
        ...(revalidated.pullRequestCorrection?.threadIds
          ? { threadIds: revalidated.pullRequestCorrection.threadIds }
          : {}),
      };
      try {
        if (!input.phaseDispatcher) {
          throw new Error("The authoritative ticket phase dispatcher is unavailable");
        }
        const outcome = await input.phaseDispatcher.dispatch({
          workspaceId,
          ticketId: card.id,
          phase: revalidated.phase,
          initiator: "scheduler",
          schedulerToken: token,
          ...(revalidated.reconcileOnly ? { reconcileOnly: true } : {}),
          ...(revalidated.pullRequestCorrection
            ? { pullRequestCorrection: revalidated.pullRequestCorrection }
            : {}),
        });
        if (outcome.state !== "accepted" || !outcome.sessionKey) {
          if (outcome.state === "partial" && outcome.sessionKey &&
              outcome.code === "ORDER_RECONCILIATION_REQUIRED") {
            deliveryReceipts.set(receiptId, {
              ...receiptFacts,
              sessionKey: outcome.sessionKey,
              state: "pending",
              attempts: 1,
              ...(outcome.reason ? { reason: outcome.reason } : {}),
            });
            try {
              await input.persist(true);
            } catch (persistError) {
              input.recordFailure(`${card.id}: delivery pending state persistence failed: ${String(persistError)}`);
            }
            plans.push({
              ...revalidated,
              action: "pending",
              sessionKey: outcome.sessionKey,
              reason: "phase prompt delivery is pending reconciliation",
            });
            continue;
          }
          throw Object.assign(new Error(outcome.reason ?? `${outcome.state} phase dispatch was not accepted`), {
            code: outcome.code,
          });
        }
        const receipt: DeliveryPhaseReceipt = {
          ...receiptFacts,
          sessionKey: outcome.sessionKey,
          state: "sent",
          attempts: 1,
        };
        deliveryReceipts.set(receipt.id, receipt);
        // The prompt was accepted, so the receipt must survive a restart before
        // the next pass: losing it would allow a second concurrent integration.
        try {
          await input.persist(true);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          input.log(`tickets scheduler: ${card.id} delivery receipt could not be persisted: ${reason}`);
          input.recordFailure(`${card.id}: delivery receipt persistence failed: ${reason}`);
        }
        dispatches += 1;
        if (revalidated.phase === "pr_changes" && input.markPrObservationHandled) {
          try {
            await input.markPrObservationHandled({
              workspaceId,
              ticketId: card.id,
              ...(revalidated.pullRequestCorrection?.reviewIds
                ? { reviewIds: revalidated.pullRequestCorrection.reviewIds }
                : {}),
              ...(revalidated.pullRequestCorrection?.threadIds
                ? { threadIds: revalidated.pullRequestCorrection.threadIds }
                : {}),
            });
            deliveryReceipts.set(receipt.id, { ...receipt, handledIdsRecorded: true });
            await input.persist(true);
          } catch (error) {
            input.recordFailure(`${card.id}: handled PR finding ids could not be recorded after send: ${String(error)}`);
          }
        }
        await input.recordPhasePrompt(workspaceId, card.id, revalidated.phase, revalidated.reconcileOnly === true);
        if (revalidated.phase === "integration") {
          try {
            await input.recordIntegrationReceipt({
              id: `integration:${workspaceId}:${card.id}:${revalidated.episode}`,
              workspaceId,
              ticketId: card.id,
              title: card.title,
              sessionKey: outcome.sessionKey,
              schedulerToken: token,
            });
          } catch (error) {
            input.log(`tickets scheduler: ${card.id} integration receipt could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        plans.push({ ...revalidated, action: "pending", sessionKey: outcome.sessionKey, reason: "phase prompt accepted" });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        if (revalidated.phase === "publication" || revalidated.phase === "integration") {
          const previous = deliveryReceipts.get(receiptId);
          deliveryReceipts.set(receiptId, {
            ...receiptFacts,
            ...(revalidated.sessionKey ? { sessionKey: revalidated.sessionKey } : {}),
            failed: true,
            state: "failed",
            attempts: Math.min(1000, previous ? Math.max(1, previous.attempts ?? 1) + 1 : 1),
            reason,
          });
          try {
            await input.persist(true);
          } catch (persistError) {
            input.recordFailure(`${card.id}: delivery attempt persistence failed: ${String(persistError)}`);
          }
        }
        input.recordFailure(`${plan.ticketId}: delivery ${plan.phase} dispatch failed: ${reason}`);
        plans.push({ ...revalidated, action: "pending", reason: `delivery dispatch failed: ${reason}` });
      }
    }
    return { plans, dispatches };
  }
