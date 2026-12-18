import type { ParkedWorktreeReservation } from "../../shared/scheduler-ranking.ts";
import { liveReservations, type LaunchReservation, type TrackedTicket } from "../../shared/scheduler-lifecycle.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { linkedSessionFor } from "../../shared/scheduler-discovery.ts";
import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { ExecutorClient } from "../../shared/scheduler-executor.ts";
import type { TicketSessionClaim } from "../../shared/session-launch.ts";
import type { NudgePolicyConfig } from "../../shared/nudge-policy.ts";
import type { DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import type { DeliveryAgentAccess } from "../delivery/delivery-agents.ts";
import type { DeliveryPhaseReceipt } from "./scheduler-delivery.ts";
import type { SchedulerLaunchReceipt } from "./scheduler-launch-receipt.ts";
import { newRecoveryRecord, planRecoveryNudges, recordAcceptedRecoverySend, type RecoveryEpisodeRecord, type RecoveryPlan, type RecoveryTicketSummary } from "./scheduler-recovery.ts";
import {
  classifyProviderFailure,
  newProviderRecoveryRecord,
  planProviderRecovery,
  recordAcceptedProviderRetry,
  type ProviderRecoveryPlan,
  type ProviderRecoveryRecord,
} from "./scheduler-provider-recovery.ts";
import type { CustodyReconcileResult } from "./worktree-custody.ts";
import type { TicketPhaseDispatcher } from "../sessions/ticket-phase-dispatcher.ts";
import type { PromptBoardContext, PromptPluginContext, PromptTemplateContext } from "../../shared/prompt-context.ts";

function codeOf(error: unknown): string {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code?: unknown }).code ?? "")
    : "";
}

export interface SchedulerRecoveryOrchestrationInput {
  readonly workspaceId: string;
  readonly cards: readonly PassCard[];
  readonly links: SessionLinkIndex;
  readonly hostSend: boolean;
  readonly exclusiveOwnerId?: string;
  readonly token: string;
  readonly group?: string;
  readonly sessionClaim?: TicketSessionClaim;
  readonly tracked: Map<string, TrackedTicket>;
  readonly reservations: Map<string, LaunchReservation>;
  readonly parked: Map<string, ParkedWorktreeReservation>;
  readonly deliveryReceipts: Map<string, DeliveryPhaseReceipt>;
  readonly recoveryRecords: Map<string, RecoveryEpisodeRecord>;
  readonly providerRecoveryRecords: Map<string, ProviderRecoveryRecord>;
  readonly launchReceipts: Map<string, SchedulerLaunchReceipt>;
  readonly capacity: number;
  readonly reservationMs: number;
  readonly nudgeConfig: NudgePolicyConfig;
  readonly autoBlockOnExhaustion?: boolean;
  readonly nudgeTemplate?: string;
  readonly wakeUpTemplate?: string;
  readonly promptBoardFor?: (
    workspaceId: string,
    ticketId: string,
    policy?: DeliveryPolicyState,
  ) => Promise<PromptBoardContext>;
  readonly promptPlugin?: PromptPluginContext;
  readonly knownAgentIds: readonly string[] | null;
  readonly agentAccess: (agentId: string) => DeliveryAgentAccess;
  readonly readPolicy: (workspaceId: string) => Promise<DeliveryPolicyState>;
  readonly readCards: (workspaceId: string) => Promise<readonly PassCard[]>;
  readonly readLinks: (workspaceId: string) => Promise<SessionLinkIndex>;
  readonly cardsWithDeliveryRecords: (workspaceId: string, cards: readonly PassCard[]) => Promise<readonly PassCard[]>;
  readonly client: () => ExecutorClient;
  readonly phaseDispatcher?: TicketPhaseDispatcher;
  readonly runStateOf: (links: SessionLinkIndex) => (key: string) => boolean | undefined;
  readonly canCreateSession: boolean;
  readonly launch: (card: PassCard) => Promise<
    | { readonly ok: true; readonly sessionKey?: string }
    | {
        readonly ok: false;
        readonly sessionKey?: string;
        readonly reason: string;
        readonly uncertain?: boolean;
        readonly ownerConflict?: {
          readonly worktreeName: string;
          readonly ownerKind: string;
          readonly ownerId: string;
        };
      }
  >;
  readonly reconcileCustody?: (workspaceId: string, ticketId: string, repository: string) => Promise<CustodyReconcileResult>;
  readonly custodyGuidance: (custody: CustodyReconcileResult) => string;
  readonly persist: () => Promise<boolean>;
  readonly recordFailure: (reason: string) => void;
  readonly recordRecoveryPrompt: (workspaceId: string, plan: RecoveryPlan) => Promise<void>;
  readonly recordLaunchReceipt: (input: {
    readonly id: string; readonly workspaceId: string; readonly ticketId: string;
    readonly title: string; readonly reason?: string; readonly sessionKey: string; readonly schedulerToken: string;
  }, validateLink?: boolean) => Promise<void>;
  readonly now: () => number;
  readonly log: (message: string) => void;
}

export async function runSchedulerRecoveryOrchestration(
  input: SchedulerRecoveryOrchestrationInput,
): Promise<{
  readonly plans: (RecoveryPlan | ProviderRecoveryPlan)[];
  readonly sends: number;
  readonly escalations: number;
  readonly summaries: readonly RecoveryTicketSummary[];
}> {
  const { workspaceId, cards, links, hostSend, exclusiveOwnerId, token, tracked, reservations, parked, deliveryReceipts, recoveryRecords } = input;

    const policyState = await input.readPolicy(workspaceId);
    const capacityAvailable = input.capacity > 0;
    const authority = {
      canSend: hostSend && capacityAvailable,
      reason: !hostSend
        ? "supported host send/write capability is unavailable"
        : !capacityAvailable
          ? "scheduler capacity is exhausted"
          : undefined,
    };
    const nudgeTemplate = input.nudgeTemplate;
    const nudgeConfig = input.nudgeConfig;
    // A missing-session creation is a scheduling effect like a launch: it must
    // see the same live reservations and parked checkouts the launch pass does.
    const reservedNow = () => new Set(liveReservations([...reservations.values()], input.now()).map((entry) => entry.id));
    const group = input.group;
    const pendingPlan = (
      plan: { readonly ticketId: string; readonly phase?: RecoveryPlan["phase"] },
      reason: string,
    ): RecoveryPlan => ({
      action: "pending",
      ticketId: plan.ticketId,
      phase: plan.phase,
      reason,
    });
    const retryAfterCreationFailure = (
      plan: { readonly recordId: string },
      record: RecoveryEpisodeRecord,
      uncertain: boolean,
    ): void => {
      recoveryRecords.set(plan.recordId, {
        ...record,
        conflicts: record.conflicts + 1,
        actionableAt: new Date(input.now() + Math.max(1, nudgeConfig.cooldownMinutes) * 60_000).toISOString(),
        ...(uncertain ? { uncertainAt: new Date(input.now()).toISOString() } : {}),
      });
    };
    const recoveryOptions = (
      state: DeliveryPolicyState,
      freshCards: readonly PassCard[],
      linksNow: SessionLinkIndex,
      promptContexts?: ReadonlyMap<string, PromptTemplateContext>,
    ) => ({
      workspaceId,
      cards: exclusiveOwnerId ? freshCards.filter((card) => card.id === exclusiveOwnerId) : freshCards,
      links: linksNow,
      policyState: state,
      deliveryReceipts: [...deliveryReceipts.values()],
      records: recoveryRecords,
      config: nudgeConfig,
      autoBlockOnExhaustion: input.autoBlockOnExhaustion,
      ...(nudgeTemplate ? { promptTemplate: nudgeTemplate } : {}),
      ...(input.wakeUpTemplate ? { wakeUpTemplate: input.wakeUpTemplate } : {}),
      reservedTicketIds: reservedNow(),
      parkedTicketIds: new Set(parked.keys()),
      authority,
      capabilities: {
        writesEnabled: hostSend,
        sessionsEnabled: hostSend,
        reviewAgent: true,
        sourceRecovery: true,
      },
      now: input.now(),
      knownAgentIds: input.knownAgentIds,
      agentAccess: input.agentAccess,
      ...(promptContexts ? { promptContexts } : {}),
    });
    const promptContextsFor = async (state: DeliveryPolicyState, freshCards: readonly PassCard[]) => {
      if (!input.promptBoardFor) return undefined;
      const contexts = new Map<string, PromptTemplateContext>();
      await Promise.all(freshCards.map(async (card) => {
        try {
          contexts.set(card.id, {
            board: await input.promptBoardFor!(workspaceId, card.id, state),
            ...(input.promptPlugin ? { plugin: input.promptPlugin } : {}),
          });
        } catch {
          // The absence of one prompt snapshot never turns into fabricated config.
        }
      }));
      return contexts;
    };
    const providerCandidates = exclusiveOwnerId ? cards.filter((card) => card.id === exclusiveOwnerId) : cards;
    const providerPlans = planProviderRecovery({
      workspaceId,
      cards: providerCandidates,
      links,
      records: input.providerRecoveryRecords,
      authority: authority.canSend,
      now: input.now(),
    });
    const providerOutcomes: ProviderRecoveryPlan[] = [];
    let sends = 0;
    let escalations = 0;
    for (const plan of providerPlans) {
      if (plan.action === "pending") {
        if (plan.record) input.providerRecoveryRecords.set(plan.record.id, plan.record);
        const { record: _record, ...visible } = plan;
        providerOutcomes.push(visible);
        continue;
      }
      if (!hostSend) continue;
      const freshCards = await input.readCards(workspaceId);
      const freshLinks = await input.readLinks(workspaceId);
      const fresh = planProviderRecovery({
        workspaceId,
        cards: freshCards.filter((card) => card.id === plan.ticketId),
        links: freshLinks,
        records: input.providerRecoveryRecords,
        authority: authority.canSend,
        now: input.now(),
      }).find((candidate) => candidate.ticketId === plan.ticketId && candidate.action === plan.action);
      if (!fresh || fresh.action !== plan.action || fresh.recordId !== plan.recordId) {
        providerOutcomes.push(fresh ?? {
          action: "pending",
          ticketId: plan.ticketId,
          reason: "the provider failure left this retryable episode",
        });
        continue;
      }
      if (fresh.action === "provider_escalate") {
        const existing = input.providerRecoveryRecords.get(fresh.recordId);
        if (existing) {
          input.providerRecoveryRecords.set(fresh.recordId, {
            ...existing,
            escalatedAt: new Date(input.now()).toISOString(),
          });
          escalations += 1;
        }
        providerOutcomes.push(fresh);
        continue;
      }
      if (fresh.action !== "provider_retry") continue;
      const current = input.providerRecoveryRecords.get(fresh.recordId);
      const session = linkedSessionFor(freshLinks, workspaceId, fresh.ticketId, fresh.role);
      const classified = classifyProviderFailure(session?.lastRun);
      if (!session || !classified) {
        providerOutcomes.push({
          action: "pending",
          ticketId: fresh.ticketId,
          reason: "the terminal provider failure could not be reclassified",
        });
        continue;
      }
      const record = current ?? newProviderRecoveryRecord(fresh, classified.code, input.now());
      const card = freshCards.find((entry) => entry.id === fresh.ticketId);
      if (!card) continue;
      try {
        if (!input.phaseDispatcher) throw new Error("The authoritative ticket phase dispatcher is unavailable");
        const dispatched = await input.phaseDispatcher.dispatch({
          workspaceId,
          ticketId: fresh.ticketId,
          phase: fresh.role === "reviewer" ? "review" : fresh.role === "integrator" ? "integration" : "recovery",
          initiator: "scheduler",
          schedulerToken: token,
          recovery: { action: "provider_retry", episode: fresh.recordId },
        });
        if (dispatched.state !== "accepted") throw Object.assign(
          new Error(dispatched.reason ?? "phase dispatch was not accepted"), { code: dispatched.code },
        );
        input.providerRecoveryRecords.set(fresh.recordId, recordAcceptedProviderRetry(record, {
          id: `accepted:${fresh.recordId}:${record.accepted.length + 1}`,
          sentAt: new Date(input.now()).toISOString(),
        }, input.now()));
        sends += 1;
        providerOutcomes.push({
          action: "pending",
          ticketId: fresh.ticketId,
          reason: `${fresh.recovery} provider recovery prompt accepted`,
          providerFailure: true,
        });
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        input.providerRecoveryRecords.set(fresh.recordId, {
          ...record,
          conflicts: record.conflicts + 1,
          nextRetryAt: new Date(input.now() + 60_000).toISOString(),
        });
        input.recordFailure(`${fresh.ticketId}: provider recovery send failed: ${reason}`);
        providerOutcomes.push({
          action: "pending",
          ticketId: fresh.ticketId,
          reason: `provider recovery send failed: ${reason}`,
          providerFailure: true,
        });
      }
    }
    const providerTicketIds = new Set(providerPlans.map((plan) => plan.ticketId));
    const deliveryCards = await input.cardsWithDeliveryRecords(workspaceId, cards);
    let plans = planRecoveryNudges(recoveryOptions(
      policyState,
      deliveryCards,
      links,
      await promptContextsFor(policyState, deliveryCards),
    )).filter((plan) => !providerTicketIds.has(plan.ticketId));
    for (const plan of [...plans]) {
      if (plan.action === "pending") continue;
      if (!hostSend) {
        plans = plans.map((entry) => entry === plan
          ? { action: "pending", ticketId: plan.ticketId, phase: plan.phase, reason: "supported host send/write capability is unavailable" }
          : entry);
        continue;
      }
      const freshCards = await input.readCards(workspaceId);
      const freshLinks = await input.readLinks(workspaceId);
      const freshPolicy = await input.readPolicy(workspaceId);
      const freshCardsWithDelivery = await input.cardsWithDeliveryRecords(
        workspaceId,
        freshCards.filter((card) => card.id === plan.ticketId),
      );
      const fresh = planRecoveryNudges(recoveryOptions(
        freshPolicy,
        freshCardsWithDelivery,
        freshLinks,
        await promptContextsFor(freshPolicy, freshCardsWithDelivery),
      )).find((entry) => entry.ticketId === plan.ticketId && entry.action === plan.action && entry.phase === plan.phase);
      plans = plans.filter((entry) => entry !== plan);
      if (!fresh || fresh.action !== plan.action || fresh.episode !== plan.episode ||
          (plan.action === "nudge" && (
            fresh.action !== "nudge" || fresh.recordId !== plan.recordId ||
            fresh.sessionKey !== plan.sessionKey || fresh.agentId !== plan.agentId ||
            fresh.readinessRevision !== plan.readinessRevision
          ))) {
        plans.push(fresh ?? { action: "pending", ticketId: plan.ticketId, reason: "the ticket left this actionable episode" });
        continue;
      }
      const initialRecord = recoveryRecords.get(plan.recordId) ?? newRecoveryRecord(workspaceId, plan.action === "nudge" || plan.action === "create" ? plan : {
        ticketId: plan.ticketId,
        phase: plan.phase,
        episode: plan.episode,
        recordId: plan.recordId,
        role: plan.role,
        sessionKey: linkedSessionFor(freshLinks, workspaceId, plan.ticketId, plan.role)?.key ?? "",
        actionableAt: new Date(input.now()).toISOString(),
      }, input.now());
      const freshCard = freshCards.find((entry) => entry.id === plan.ticketId);
      const freshSourceSha = freshCard?.delivery?.headSha ?? freshCard?.delivery?.implementationSha;
      const record: RecoveryEpisodeRecord = {
        ...initialRecord,
        ...(freshPolicy.status === "initialized" ? { policyRevision: freshPolicy.revision } : {}),
        ...(freshSourceSha ? { sourceSha: freshSourceSha } : {}),
      };
      if (plan.action === "escalate") {
        try {
          if (plan.status === "blocked" || plan.status === "deferred") {
            await input.client().request("factory.write.issue.status", {
              workspaceId,
              issueId: plan.ticketId,
              status: plan.status,
              expectedStatus: plan.expectedStatus,
              reason: plan.reason,
            });
          }
          recoveryRecords.set(plan.recordId, {
            ...record,
            escalatedAt: new Date(input.now()).toISOString(),
            escalationReason: plan.reason,
            ...(plan.status === "blocked" ? { escalatedStatus: "blocked" as const } : {}),
          });
          escalations += 1;
          plans.push({
            ...plan,
            action: "pending",
            reason: plan.status === "blocked"
              ? "recovery exhausted; ticket was guarded-blocked with its session retained"
              : plan.status === "deferred"
                ? "recovery exhausted; ticket was guarded-deferred with its session retained"
                : "recovery exhausted; delivery state was preserved for operator escalation",
          } as RecoveryPlan);
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          input.recordFailure(`${plan.ticketId}: recovery ${plan.phase} escalation failed: ${reason}`);
          recoveryRecords.set(plan.recordId, { ...record, conflicts: record.conflicts + 1 });
          plans.push({ action: "pending", ticketId: plan.ticketId, phase: plan.phase, reason: `bounded escalation failed: ${error instanceof Error ? error.message : String(error)}` });
        }
        continue;
      }
      if (plan.action === "create") {
        const card = freshCards.find((entry) => entry.id === plan.ticketId)!;
        // Capacity and provisioning are re-read here, not trusted from planning:
        // an earlier creation or launch in this pass may have taken the last slot.
        const usedSlots = [...tracked.values()].filter((entry) => entry.status === "in_progress").length +
          reservedNow().size;
        if (input.capacity - usedSlots <= 0) {
          plans.push(pendingPlan(plan, "scheduler capacity is exhausted"));
          continue;
        }
        if (reservedNow().has(card.id)) {
          plans.push(pendingPlan(plan, "a live launch reservation already holds this ticket"));
          continue;
        }
        if (!input.canCreateSession) {
          plans.push(pendingPlan(plan, "session creation requires runtime provisioning, which this host did not provide"));
          continue;
        }
        if (!input.phaseDispatcher) {
          plans.push(pendingPlan(plan, "The authoritative ticket phase dispatcher is unavailable"));
          continue;
        }
        const created = await input.phaseDispatcher.dispatch({
          workspaceId,
          ticketId: plan.ticketId,
          phase: "recovery",
          initiator: "scheduler",
          schedulerToken: token,
          recovery: {
            action: plan.recoveryAction ?? "create_missing_session",
            phase: plan.phase,
            episode: plan.episode,
            ...(plan.blockerCode ? { blockerCode: plan.blockerCode } : {}),
            ...(plan.readinessRevision ? { readinessRevision: plan.readinessRevision } : {}),
          },
        }).catch((error: unknown) => {
          retryAfterCreationFailure(plan, record, codeOf(error) === "ORDER_RECONCILIATION_REQUIRED");
          input.recordFailure(`${plan.ticketId}: session creation failed: ${error instanceof Error ? error.message : String(error)}`);
          plans.push(pendingPlan(plan, `session creation failed: ${error instanceof Error ? error.message : String(error)}`));
          return undefined;
        });
        if (!created || created.state !== "accepted" || !created.sessionKey) {
          retryAfterCreationFailure(plan, record, created?.state === "partial");
          input.recordFailure(`${plan.ticketId}: session creation failed: ${created?.reason ?? "phase dispatch was not accepted"}`);
          plans.push(pendingPlan(plan, `session creation failed: ${created?.reason ?? "phase dispatch was not accepted"}`));
          continue;
        }
        const sessionKey = created.sessionKey;
        tracked.set(card.id, { id: card.id, token, status: "in_progress", sessionKey });
        try {
          recoveryRecords.set(plan.recordId, recordAcceptedRecoverySend({ ...record, sessionKey }, {
            id: `accepted:${plan.recordId}:create`,
            sentAt: new Date(input.now()).toISOString(),
          }));
          sends += 1;
          await input.recordRecoveryPrompt(workspaceId, plan);
          try {
            await input.recordLaunchReceipt({
              id: `${workspaceId}:${plan.ticketId}:${sessionKey}`,
              workspaceId,
              ticketId: plan.ticketId,
              title: card.title,
              reason: "created the missing ticket session",
              sessionKey,
              schedulerToken: token,
            }, false);
          } catch (error) {
            input.log(`tickets scheduler: ${card.id} recovery launch receipt could not be recorded: ${error instanceof Error ? error.message : String(error)}`);
          }
          plans.push(pendingPlan(plan, "missing session created and phase prompt accepted"));
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          input.recordFailure(`${plan.ticketId}: created session phase prompt failed: ${reason}`);
          retryAfterCreationFailure(plan, { ...record, sessionKey }, false);
          plans.push(pendingPlan(plan, `session created but the phase prompt failed: ${reason}`));
        }
        continue;
      }
      try {
        const card = freshCards.find((entry) => entry.id === plan.ticketId)!;
        const custody = card.repository && plan.role === "primary"
          ? await input.reconcileCustody?.(workspaceId, card.id, card.repository)
          : undefined;
        const message = custody && custody.state !== "skipped"
          ? `${plan.message}

${input.custodyGuidance(custody)}`
          : plan.message;
        if (!input.phaseDispatcher) throw new Error("The authoritative ticket phase dispatcher is unavailable");
        const dispatched = await input.phaseDispatcher.dispatch({
          workspaceId,
          ticketId: plan.ticketId,
          phase: plan.role === "reviewer" ? "review" : plan.role === "integrator" ? "integration" : "recovery",
          initiator: "scheduler",
          schedulerToken: token,
          recovery: {
            action: plan.recoveryAction ?? "phase_recovery",
            phase: plan.phase,
            episode: plan.episode,
            ...(plan.blockerCode ? { blockerCode: plan.blockerCode } : {}),
            ...(plan.readinessRevision ? { readinessRevision: plan.readinessRevision } : {}),
          },
        });
        if (dispatched.state !== "accepted") throw Object.assign(
          new Error(dispatched.reason ?? "phase dispatch was not accepted"), { code: dispatched.code },
        );
        const receipt = { id: `accepted:${plan.recordId}:${record.accepted.length + 1}`, sentAt: new Date(input.now()).toISOString() };
        recoveryRecords.set(plan.recordId, recordAcceptedRecoverySend(record, receipt));
        sends += 1;
        await input.recordRecoveryPrompt(workspaceId, plan);
        plans.push({ action: "pending", ticketId: plan.ticketId, phase: plan.phase, reason: "phase recovery prompt accepted" });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        input.recordFailure(`${plan.ticketId}: recovery ${plan.phase} send failed: ${message}`);
        const code = typeof error === "object" && error !== null && "code" in error
          ? String((error as { code?: unknown }).code ?? "")
          : "";
        // A restore that is refused, ambiguous or impossible cannot succeed on a
        // later tick. Keep the escalation plan and its concrete reason instead of
        // charging another attempt, and never discard the archived session.
        if (code === "SESSION_RESTORE_FAILED" || code === "AMBIGUOUS_LINK") {
          recoveryRecords.set(plan.recordId, {
            ...record,
            conflicts: record.conflicts + 1,
            escalatedAt: new Date(input.now()).toISOString(),
          });
          escalations += 1;
          plans.push({
            action: "pending",
            ticketId: plan.ticketId,
            phase: plan.phase,
            reason: `recovery session restore failed: ${message}; delivery state was preserved for operator escalation`,
          });
          continue;
        }
        recoveryRecords.set(plan.recordId, {
          ...record,
          conflicts: record.conflicts + 1,
          retryAt: new Date(input.now() + Math.max(1, nudgeConfig.cooldownMinutes) * 60_000).toISOString(),
          ...(code === "MESSAGE_FAILED" ? { uncertainAt: new Date(input.now()).toISOString() } : {}),
        });
        plans.push({ action: "pending", ticketId: plan.ticketId, phase: plan.phase, reason: `recovery send failed: ${message}` });
      }
    }
    await input.persist();
    const summaries = new Map<string, RecoveryTicketSummary>();
    for (const plan of plans) {
      if (plan.action === "pending" || plan.action === "escalate") {
        if (plan.recovery) summaries.set(plan.ticketId, plan.recovery);
      }
    }
    // A confirmed auto-block leaves the implementation/evidence episode. Keep
    // its stop summary only while the same blocked ticket still retains the
    // exact session that exhausted the budget; another link gets no inheritance.
    for (const record of recoveryRecords.values()) {
      if (record.workspaceId !== workspaceId || record.escalatedStatus !== "blocked" ||
          record.accepted.length < nudgeConfig.maxPerTicket) continue;
      const card = cards.find((entry) => entry.id === record.ticketId);
      const session = linkedSessionFor(links, workspaceId, record.ticketId, record.role);
      if (!card || card.status !== "blocked" || !session || session.key !== record.sessionKey) continue;
      const sourceSha = card.delivery?.headSha ?? card.delivery?.implementationSha;
      if ((policyState.status === "initialized" && record.policyRevision !== policyState.revision) ||
          record.sourceSha !== sourceSha) continue;
      const reason = record.escalationReason ?? "recovery budget exhausted after the final cooldown";
      summaries.set(record.ticketId, {
        ticketId: record.ticketId,
        phase: record.phase,
        state: "exhausted",
        attempts: record.accepted.length,
        limit: nudgeConfig.maxPerTicket,
        reason,
        episode: record.episode.slice(0, 1_000),
      });
    }
    return { plans: [...providerOutcomes, ...plans], sends, escalations, summaries: [...summaries.values()] };
  }
