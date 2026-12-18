/** Pure recovery planning for scheduler-owned delivery episodes. */

import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import { linkedSessionFor } from "../../shared/scheduler-discovery.ts";
import { linkedRunState } from "../../shared/session-link.ts";
import {
  resolveDeliveryRequirements,
  type DeliveryPolicy,
  type DeliveryPolicyState,
} from "../delivery/delivery-policy.ts";
import {
  formatDeliveryAgentProblems,
  preflightPhaseAgent,
  resolvePhaseAgent,
  type DeliveryAgentAccess,
} from "../delivery/delivery-agents.ts";
import {
  buildBlockerRecoveryActionPrompt,
  deliveryBlockerViews,
  type DeliveryRecoveryActionId,
  type DeliveryRecoveryCapabilities,
} from "../../shared/delivery-blockers.ts";
import {
  DEFAULT_DELIVERY_NUDGE_PROMPT,
  DEFAULT_WAKE_UP_PROMPT,
  buildDeliveryNudgePrompt,
} from "../../shared/prompts.ts";
import {
  DEFAULT_NUDGE_POLICY,
  buildWakeUpNudgePrompt,
  buildDeliveryPhasePrompt,
  decideNudge,
  effectiveIntegrationHandoff,
  effectiveIntegrationMode,
  requestedChangesPromptFacts,
  type DeliveryPhase,
  type NudgePolicyConfig,
} from "../../shared/nudge-policy.ts";
import {
  deliveryEpisodeOf,
  type DeliveryPhaseReceipt,
  type DeliveryPhaseRole,
  type DeliverySchedulerCard,
} from "./scheduler-delivery.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import type { PromptBoardContext, PromptTemplateContext } from "../../shared/prompt-context.ts";
import { lifecyclePolicyPromptFacts } from "../../shared/lifecycle-policy-prompt.ts";
import { classifyTicketExecution, hasTicketCodeEvidence } from "../../shared/ticket-execution-mode.ts";

import type {
  DeliveryNudgeReceipt,
  RecoveryEpisodeRecord,
  RecoveryPlan,
  RecoveryTicketSummary,
} from "./scheduler-recovery-types.ts";

export interface RetryableDeliveryBlocker {
  readonly code: string;
  readonly action: DeliveryRecoveryActionId;
  readonly message: string;
}

const FULL_RECOVERY_CAPABILITIES: DeliveryRecoveryCapabilities = {
  writesEnabled: true,
  sessionsEnabled: true,
  reviewAgent: true,
  sourceRecovery: true,
};

function noCheckoutRecoveryGuidance(): string {
  return [
    "## No-checkout recovery",
    "This ticket is repository-less non-code work. Continue only in the retained no-checkout session; do not create or edit a repository, branch, commit, pull request, or worktree. If code changes are required, keep or move the ticket to `blocked` and post `PROGRESS: BLOCKED:` plus `QUESTION:` asking to close this non-code ticket and file a code ticket.",
  ].join("\n\n");
}

function capturedLifecyclePolicy(
  policy: DeliveryPolicy,
  card: PassCard,
  revision: string,
) {
  return lifecyclePolicyPromptFacts({
    policy,
    revision,
    requirements: card.requirements ?? resolveDeliveryRequirements(policy, {
      ...(card.integrationOverride ? { choice: card.integrationOverride } : {}),
      overrides: {
        ...(card.requireVerification !== undefined ? { requireVerification: card.requireVerification } : {}),
        ...(card.requireIntegration !== undefined ? { requireIntegration: card.requireIntegration } : {}),
      },
      ...(card.integrationChoiceError || card.requirementError
        ? { diagnostic: card.integrationChoiceError ?? card.requirementError }
        : {}),
    }),
  });
}

/**
 * The scheduler only retries a delivery blocker when the shared blocker catalog
 * advertises an enabled prompt action for it. Operator-required, informational
 * and unknown blockers are never woken here: they keep their manual resolution
 * action instead of repeating agent prompts.
 */
function retryableDeliveryBlocker(input: {
  readonly card: PassCard;
  readonly policy: DeliveryPolicy;
  readonly capabilities: DeliveryRecoveryCapabilities;
  readonly phase?: DeliveryPhase;
}): RetryableDeliveryBlocker | undefined {
  const codes = input.card.delivery?.blockerCodes ?? [];
  if (!codes.length) return undefined;
  const delivery = input.card.delivery;
  const headSha = delivery?.headSha ?? delivery?.implementationSha;
  // Scheduler cards carry the resolved requirements the delivery read returned.
  const requirements = (input.card as DeliverySchedulerCard).requirements;
  const views = deliveryBlockerViews(codes, {
    status: input.card.status,
    ...(input.card.agentId ? { assignee: input.card.agentId } : {}),
    ...(headSha ? { headSha } : {}),
    targetBranch: input.policy.targetBranch,
    ...(requirements ? { requirements } : {}),
    reviewRequired: requirements?.review ?? input.policy.review.required,
    reviewReviewer: input.policy.review.reviewer,
    integrationMode: effectiveIntegrationMode(input.policy.integrationMode, input.card.integrationOverride),
    capabilities: input.capabilities,
  });
  // The action must match the phase whose session receives the prompt. A
  // review request to the primary, or an integration request from evidence,
  // would name the wrong responsible session.
  const allowed: readonly DeliveryRecoveryActionId[] = input.phase === "evidence" ||
      input.phase === "blocked_delivery" || input.card.status === "blocked"
    ? ["request_verification", "open_session"]
    : input.phase === "integration"
      ? ["request_integration", "open_session"]
      : ["request_verification", "request_review", "request_integration", "open_session"];
  for (const view of views) {
    if (view.severity !== "action_required") continue;
    for (const id of allowed) {
      const action = view.actions.find((entry) =>
        entry.id === id && entry.enabled && entry.effect === "prompt",
      );
      if (action) return { code: view.code, action: action.id, message: view.message };
    }
  }
  return undefined;
}


function textAt(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function recoverySummary(
  record: RecoveryEpisodeRecord,
  state: RecoveryTicketSummary["state"],
  limit: number,
  reason: string,
): RecoveryTicketSummary {
  return {
    ticketId: record.ticketId,
    phase: record.phase,
    state,
    attempts: record.accepted.length,
    limit,
    reason: reason.trim().slice(0, 500),
    episode: record.episode.slice(0, 1_000),
  };
}

function recordId(input: {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly phase: DeliveryPhase;
  readonly episode: string;
  readonly role: DeliveryPhaseRole;
  readonly sessionKey: string;
}): string {
  return [input.workspaceId, input.ticketId, input.phase, input.episode, input.role, input.sessionKey].join("#");
}

function stableDeliveryRecoveryEpisode(
  card: DeliverySchedulerCard,
  policyRevision: string,
  phase: "review" | "publication" | "integration",
): string {
  if (phase !== "integration") return deliveryEpisodeOf(card, policyRevision, phase);
  const delivery = card.delivery;
  const sourceSha = delivery?.headSha ?? delivery?.integration?.sourceSha ??
    delivery?.implementationSha ?? "no-sha";
  // Target HEAD is a readiness observation, not the semantic integration work.
  return `${card.status}@${policyRevision}@${sourceSha}`;
}

function blockerEpisodeSuffix(blocker: RetryableDeliveryBlocker | undefined): string {
  return blocker ? `@blocker:${blocker.code}@action:${blocker.action}` : "";
}

/** Run state of any other role session already linked to this ticket. */
function otherRoleRunState(
  links: SessionLinkIndex,
  workspaceId: string,
  ticketId: string,
  role: DeliveryPhaseRole,
): "active" | "quiet" | "unknown" | undefined {
  let state: "quiet" | "unknown" | undefined;
  for (const candidate of ["primary", "reviewer", "integrator"] as const) {
    if (candidate === role) continue;
    const session = linkedSessionFor(links, workspaceId, ticketId, candidate);
    if (!session) continue;
    const run = linkedRunState(session);
    if (run === "active") return "active";
    if (run === "unknown") state = "unknown";
  }
  return state;
}

/**
 * A missing primary session is created only from a proven-absent link: the
 * ticket is in progress, no live or archived link exists, no run is active and
 * no reservation or parked checkout holds the ticket. Reviewer/integrator roles
 * keep the escalation they already have; their delivery phase owns creation.
 * Failures are bounded by the same attempt budget as recovery sends.
 */
function planMissingSession(input: {
  readonly card: PassCard;
  readonly phase: DeliveryPhase;
  readonly role: DeliveryPhaseRole;
  readonly episode: string;
  readonly recordId: string;
  readonly previous: RecoveryEpisodeRecord | undefined;
  readonly config: NudgePolicyConfig;
  readonly now: number;
  readonly readinessRevision?: string;
  readonly recoveryAction?: string;
  readonly blockerCode?: string;
  readonly authority?: { readonly canSend: boolean; readonly reason?: string };
  readonly reserved: boolean;
  readonly parked: boolean;
  readonly otherRun: "active" | "quiet" | "unknown" | undefined;
  readonly message: (sessionKey: string) => string;
}): RecoveryPlan {
  const missing = `the ${input.role} session is missing`;
  const pending = (reason: string): RecoveryPlan => ({
    action: "pending",
    ticketId: input.card.id,
    phase: input.phase,
    reason,
  });
  if (input.previous?.escalatedAt) {
    return pending(`${missing}; explicit recovery is required; operator escalation already recorded`);
  }
  const escalate = (reason: string): RecoveryPlan => ({
    action: "escalate",
    ticketId: input.card.id,
    phase: input.phase,
    episode: input.episode,
    recordId: input.recordId,
    role: input.role,
    reason,
    status: "preserve",
    expectedStatus: input.card.status as "in_progress" | "in_review" | "ready_to_integrate" | "blocked",
  });
  // Status and role decide who may create; an absent role link on other phases
  // is a delivery-phase decision, never this recovery planner's.
  if (input.role !== "primary" || input.card.status !== "in_progress" || !input.card.agentId) {
    return escalate(`${missing}; explicit recovery is required`);
  }
  if (input.authority?.canSend === false) {
    return pending(input.authority.reason ?? "scheduler send authority or capacity is unavailable");
  }
  if (input.reserved) {
    return pending(`${missing}; a live launch reservation already holds this ticket`);
  }
  if (input.parked) {
    return pending(`${missing}; the ticket is parked on a managed-checkout conflict`);
  }
  if (input.otherRun === "active") {
    return pending(`${missing}; another role session for this ticket has an active run`);
  }
  if (input.otherRun === "unknown") {
    return pending(`${missing}; another role session's run state is unknown`);
  }
  if (input.previous?.uncertainAt) {
    return pending(`${missing}; a prior session creation outcome is uncertain and must be reconciled before retrying`);
  }
  const attempts = input.previous?.conflicts ?? 0;
  if (attempts >= input.config.maxPerTicket) {
    return escalate(`${missing}; session creation failed ${attempts} time(s); operator escalation required`);
  }
  const retryAt = textAt(input.previous?.actionableAt);
  if (retryAt !== undefined && input.now < retryAt) {
    return pending(`${missing}; waiting for the next session creation attempt`);
  }
  return {
    action: "create",
    ticketId: input.card.id,
    phase: input.phase,
    episode: input.episode,
    recordId: input.recordId,
    role: input.role,
    agentId: input.card.agentId,
    reason: `${missing}; create and prompt the ticket session`,
    message: input.message,
    actionableAt: new Date(input.now).toISOString(),
    ...(input.readinessRevision ? { readinessRevision: input.readinessRevision } : {}),
    ...(input.recoveryAction ? { recoveryAction: input.recoveryAction } : {}),
    ...(input.blockerCode ? { blockerCode: input.blockerCode } : {}),
  };
}

/** Persist only accepted sends. Retries and prompt replies never consume budget. */

export function planRecoveryNudges(input: {
  readonly workspaceId: string;
  readonly cards: readonly PassCard[];
  readonly links: SessionLinkIndex;
  readonly policyState: DeliveryPolicyState;
  readonly deliveryReceipts: readonly DeliveryPhaseReceipt[];
  readonly records: ReadonlyMap<string, RecoveryEpisodeRecord>;
  readonly config?: NudgePolicyConfig;
  /** Move only eligible in-progress implementation/evidence exhaustion to blocked. */
  readonly autoBlockOnExhaustion?: boolean;
  /** Effective dashboard/plugin delivery-nudge wrapper text. */
  readonly promptTemplate?: string;
  /** Effective dashboard/plugin retained-session wake-up envelope. */
  readonly wakeUpTemplate?: string;
  /** Host send authority and scheduler capacity, resolved just before the pass. */
  readonly authority?: { readonly canSend: boolean; readonly reason?: string };
  readonly capabilities?: DeliveryRecoveryCapabilities;
  readonly now: number;
  readonly knownAgentIds?: readonly string[] | null;
  /** Effective checkout access for a distinct integration agent. */
  readonly agentAccess?: (agentId: string) => DeliveryAgentAccess | undefined;
  /** Tickets a live launch reservation already occupies in this pass. */
  readonly reservedTicketIds?: ReadonlySet<string>;
  /** Tickets parked on an owned/unsafe managed checkout; never re-provision them. */
  readonly parkedTicketIds?: ReadonlySet<string>;
  readonly promptContexts?: ReadonlyMap<string, PromptBoardContext | PromptTemplateContext>;
}): RecoveryPlan[] {
  const plans: RecoveryPlan[] = [];
  const config = input.config ?? DEFAULT_NUDGE_POLICY;
  const autoBlockOnExhaustion = input.autoBlockOnExhaustion !== false;
  if (!config.enabled) {
    return input.cards.map((card) => ({ action: "pending" as const, ticketId: card.id, reason: "recovery nudges are disabled" }));
  }
  if (input.policyState.status !== "initialized") {
    return input.cards.map((card) => ({ action: "pending" as const, ticketId: card.id, reason: `delivery policy is ${input.policyState.status}` }));
  }
  const policy = input.policyState.policy;
  const policyRevision = input.policyState.revision;
  const capabilities = input.capabilities ?? FULL_RECOVERY_CAPABILITIES;
  for (const card of input.cards) {
    if (card.status === "open") {
      plans.push({
        action: "pending",
        ticketId: card.id,
        phase: "implementation",
        reason: "open work is routed through scheduler selection and retained-session admission",
      });
      continue;
    }
    const actionable = card.status === "in_progress" || card.status === "in_review" ||
      card.status === "ready_to_integrate" || card.status === "blocked";
    if (!actionable) {
      plans.push({
        action: "pending",
        ticketId: card.id,
        reason: card.status === "open"
          ? "open work is covered by initial scheduler dispatch"
          : card.status === "closed"
            ? "closed tickets are terminal"
            : card.status === "deferred"
              ? "deferred work requires an explicit wake episode"
              : `ticket status ${card.status} is not an actionable recovery phase`,
      });
      continue;
    }
    // A blocked ticket is only eligible for a known retryable delivery blocker
    // or an already answered question. Arbitrary blocked work is never woken.
    const blockedDeliveryBlocker = card.status === "blocked" && !card.blockedRecovery
      ? retryableDeliveryBlocker({ card, policy, capabilities, phase: "blocked_delivery" })
      : undefined;
    if (card.status === "blocked" && !card.blockedRecovery && !blockedDeliveryBlocker) {
      plans.push({ action: "pending", ticketId: card.id, reason: "blocked ticket has no retryable delivery blocker" });
      continue;
    }
    if (!card.agentId || (input.knownAgentIds && !input.knownAgentIds.includes(card.agentId))) {
      plans.push({ action: "pending", ticketId: card.id, reason: "the current assignee is not an eligible Gateway agent" });
      continue;
    }
    const delivery = card.delivery;
    const execution = classifyTicketExecution({
      repository: card.repository,
      worktree: card.worktree,
      worktreeBranch: card.worktreeBranch,
      worktreeMode: card.worktreeMode,
      integrationOverride: card.integrationOverride,
      integrationChoiceError: card.integrationChoiceError,
      requirementError: card.requirementError,
      hasCodeEvidence: hasTicketCodeEvidence(card.delivery),
      workdir: card.workdir,
    }, { worktreePolicy: "off" });
    const noCheckout = execution.ok && execution.mode === "no-checkout";
    if (!execution.ok && card.integrationOverride === "none" && !card.repository) {
      plans.push({
        action: "pending",
        ticketId: card.id,
        phase: "completion",
        reason: `The repository-less non-code ticket cannot be recovered safely: ${execution.detail}`,
      });
      continue;
    }
    const currentSha = delivery?.headSha ?? delivery?.implementationSha;
    const needsEvidence = delivery?.check === undefined || (
      currentSha !== undefined && delivery.check.sha !== currentSha
    );
    const correctionDecision = requestedChangesPromptFacts({
      delivery: card.delivery,
      defaultMaxRounds: policy.review.maxRounds ?? 5,
    });
    const requestedChanges = card.status === "in_progress" && correctionDecision.rejected;
    const inlineApproved = card.status === "in_review" &&
      effectiveIntegrationHandoff(policy.integration) === "inline" &&
      (delivery?.recordReview?.result === "OK" || delivery?.review?.status === "approved");
    const inlineReady = card.status === "in_progress" &&
      effectiveIntegrationHandoff(policy.integration) === "inline" &&
      !policy.review.required &&
      !needsEvidence && delivery?.check?.result === "OK";
    const needsPublication = effectiveIntegrationMode(policy.integrationMode, card.integrationOverride) === "pull_request" &&
      delivery?.publication === undefined;
    const phase: DeliveryPhase = noCheckout && card.status !== "blocked"
      ? "completion"
      : card.status === "blocked"
      ? card.blockedRecovery ? "blocked_answer" : "blocked_delivery"
      : inlineReady
        ? needsPublication ? "publication" : "integration"
        : needsEvidence
      ? "evidence"
      : card.status === "in_review"
        ? inlineApproved ? needsPublication ? "publication" : "integration" : "review"
        : card.status === "ready_to_integrate"
          ? needsPublication ? "publication" : "integration"
          : requestedChanges ? "requested_changes" : "implementation";
    if (phase === "requested_changes" && !correctionDecision.correction) {
      plans.push({
        action: "pending",
        ticketId: card.id,
        phase,
        reason: "the effective rejected review is missing its exact SHA, accepted comment id, findings, or round",
      });
      continue;
    }
    if (phase === "integration" && card.integrationOverride === "none") {
      plans.push({ action: "pending", ticketId: card.id, phase, reason: "integration mode none has no integration recovery phase" });
      continue;
    }
    let role: DeliveryPhaseRole = phase === "review" ? "reviewer" : "primary";
    let phaseAgentId = card.agentId ?? "";
    if (phase === "integration") {
      // Recovery targets the same resolved integrator as the first dispatch; a
      // distinct agent is never silently replaced by the assignee.
      const integrator = resolvePhaseAgent({
        policy,
        phase: "integration",
        assignee: card.agentId ?? "",
        ...(input.knownAgentIds ? { roster: input.knownAgentIds } : {}),
      });
      if (!integrator.ok) {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: integrator.problem.message });
        continue;
      }
      phaseAgentId = integrator.agentId;
      const worktree = delivery?.worktreePath ?? card.worktree;
      if (!worktree) {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: "the verified ticket worktree is missing; a dedicated integrator session needs it as cwd" });
        continue;
      }
      const access = input.agentAccess?.(integrator.agentId);
      if (!access) {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: `the checkout access of integration agent ${integrator.agentId} could not be verified` });
        continue;
      }
      const preflight = preflightPhaseAgent({
        phase: "integration",
        agentId: integrator.agentId,
        path: worktree,
        access,
        ...(input.knownAgentIds ? { roster: input.knownAgentIds } : {}),
      });
      if (!preflight.ok) {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: formatDeliveryAgentProblems(preflight.problems) });
        continue;
      }
      role = "integrator";
    }
    const deliveryBlocker = phase === "blocked_delivery"
      ? blockedDeliveryBlocker
      : phase === "evidence" || phase === "integration"
        ? retryableDeliveryBlocker({ card, policy, capabilities, phase })
        : undefined;
    const readinessRevision = delivery?.readinessRevision;
    const session = linkedSessionFor(input.links, input.workspaceId, card.id, role);
    if (!session) {
      if (phase === "publication") {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: "publication requires the exact retained primary session" });
        continue;
      }
      const episode = card.blockedRecovery?.episode ??
        `${phase}@${card.status}@${input.policyState.revision}@${currentSha ?? "no-sha"}` +
        `@assignee:${card.agentId}@role:${role}${blockerEpisodeSuffix(deliveryBlocker)}`;
      const id = recordId({ workspaceId: input.workspaceId, ticketId: card.id, phase, episode, role, sessionKey: "missing" });
      plans.push(planMissingSession({
        card,
        phase,
        role,
        episode,
        recordId: id,
        previous: input.records.get(id),
        config,
        now: input.now,
        ...(readinessRevision ? { readinessRevision } : {}),
        ...(deliveryBlocker ? {
          recoveryAction: deliveryBlocker.action,
          blockerCode: deliveryBlocker.code,
        } : {}),
        ...(input.authority ? { authority: input.authority } : {}),
        reserved: input.reservedTicketIds?.has(card.id) === true,
        parked: input.parkedTicketIds?.has(card.id) === true,
        otherRun: otherRoleRunState(input.links, input.workspaceId, card.id, role),
        message: (sessionKey) => buildDeliveryPhasePrompt({
          ticketId: card.id,
          title: card.title,
          phase,
          actor: deliveryActor(role, phaseAgentId ?? card.agentId ?? "", sessionKey),
          assignee: card.agentId ?? "",
          integrationMode: effectiveIntegrationMode(policy.integrationMode, card.integrationOverride),
          handoff: effectiveIntegrationHandoff(policy.integration),
          targetBranch: policy.targetBranch,
          reviewRequired: policy.review.required,
          lifecyclePolicy: capturedLifecyclePolicy(policy, card, policyRevision),
          ...(currentSha ? { sourceSha: currentSha } : {}),
          ...(correctionDecision.correction ? { reviewCorrection: correctionDecision.correction } : {}),
        }),
      }));
      continue;
    }
    // An archived link still holds this ticket's conversation and observed
    // session id. Restore that exact session through the shared launch helper,
    // which patches archived:false and then prompts it, instead of escalating.
    // Without the observed id a restore would be a guess, so that episode keeps
    // escalating with the concrete reason.
    if (session.archived === true && !session.sessionId) {
      const reason = `${role} session is archived and has no observed session id; explicit recovery is required`;
      const episode = card.blockedRecovery?.episode ??
        `${phase}@${card.status}@${input.policyState.revision}@${currentSha ?? "no-sha"}` +
        `@assignee:${card.agentId}@role:${role}${blockerEpisodeSuffix(deliveryBlocker)}`;
      const id = recordId({ workspaceId: input.workspaceId, ticketId: card.id, phase, episode, role, sessionKey: "archived" });
      const previous = input.records.get(id);
      plans.push(previous?.escalatedAt
        ? { action: "pending", ticketId: card.id, phase, reason: `${reason}; operator escalation already recorded` }
        : { action: "escalate", ticketId: card.id, phase, episode, recordId: id, role, reason, status: "preserve", expectedStatus: card.status as "in_progress" | "in_review" | "ready_to_integrate" | "blocked" });
      continue;
    }
    if ((phase === "implementation" || phase === "evidence" || phase === "publication" || phase === "blocked_answer") && delivery?.primarySession?.sessionKey !== undefined && delivery.primarySession.sessionKey !== session.key) {
      plans.push({ action: "pending", ticketId: card.id, phase, reason: "delivery evidence no longer names the retained primary session" });
      continue;
    }
    // An archived session has no run to observe: the plan restores it before
    // prompting, so its pre-restore run state must not read as a live unknown.
    const run = session.archived === true ? "quiet" : linkedRunState(session);
    if (run === "active") {
      plans.push({ action: "pending", ticketId: card.id, phase, reason: `${role} session run state is ${run}` });
      continue;
    }
    if (run === "unknown") {
      const reason = `${role} session run state is ${run}; explicit recovery is required`;
      const episode = card.blockedRecovery?.episode ??
        `${phase}@${card.status}@${input.policyState.revision}@${currentSha ?? "no-sha"}` +
        `@assignee:${card.agentId}@role:${role}${blockerEpisodeSuffix(deliveryBlocker)}`;
      const id = recordId({ workspaceId: input.workspaceId, ticketId: card.id, phase, episode, role, sessionKey: "unknown" });
      const previous = input.records.get(id);
      plans.push(previous?.escalatedAt
        ? { action: "pending", ticketId: card.id, phase, reason: `${reason}; operator escalation already recorded` }
        : { action: "escalate", ticketId: card.id, phase, episode, recordId: id, role, reason, status: "preserve", expectedStatus: card.status as "in_progress" | "in_review" | "ready_to_integrate" | "blocked" });
      continue;
    }

    let episode: string;
    let actionableAt: number | undefined;
    if (phase === "review" || phase === "publication" || phase === "integration") {
      if (!delivery || !currentSha) {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: "the current source SHA could not be resolved" });
        continue;
      }
      const primaryKey = linkedSessionFor(input.links, input.workspaceId, card.id, "primary")?.key;
      if (!primaryKey || (delivery?.primarySession?.sessionKey && delivery.primarySession.sessionKey !== primaryKey) ||
          (phase === "publication" && (!delivery.primarySession?.sessionKey || delivery.primarySession.sessionKey !== primaryKey))) {
        plans.push({ action: "pending", ticketId: card.id, phase, reason: "the retained primary session is missing or no longer matches the legacy assignment" });
        continue;
      }
      const dispatchEpisode = stableDeliveryRecoveryEpisode(
        card as DeliverySchedulerCard,
        input.policyState.revision,
        phase,
      );
      const initialReceiptEpisode = deliveryEpisodeOf(card as DeliverySchedulerCard, input.policyState.revision, phase);
      const initial = input.deliveryReceipts.findLast((receipt) =>
        receipt.workspaceId === input.workspaceId && receipt.ticketId === card.id &&
        receipt.phase === phase && (
          receipt.episode === initialReceiptEpisode ||
          (phase === "integration" && receipt.episode.startsWith(`${dispatchEpisode}@`))
        ) && receipt.role === role &&
        receipt.sessionKey === session.key,
      );
      actionableAt = textAt(initial?.sentAt) ?? textAt(session.link.startedAt);
      episode = `${dispatchEpisode}@assignee:${card.agentId}@session:${session.key}`;
      if (phase === "review") {
        const recordedReviewer = delivery.roleSessions?.findLast((entry) => entry.role === "reviewer");
        if (recordedReviewer && (recordedReviewer.sessionKey !== session.key || (
          recordedReviewer.agentId && recordedReviewer.agentId !== card.agentId
        ))) {
          plans.push({ action: "pending", ticketId: card.id, phase, reason: "the current reviewer assignment no longer matches delivery evidence" });
          continue;
        }
        if (policy.review.reviewer === "human" || !policy.review.required) {
          plans.push({ action: "pending", ticketId: card.id, phase, reason: policy.review.reviewer === "human" ? "waiting for human review" : "review is not an actionable agent episode" });
          continue;
        }
        if (delivery.recordReview || delivery.review?.status === "approved" || delivery.review?.status === "changes_requested") {
          plans.push({ action: "pending", ticketId: card.id, phase, reason: "the review record is present and must be reconciled before another recovery send" });
          continue;
        }
      } else {
        if (delivery.targetBranch && delivery.targetBranch !== policy.targetBranch) {
          plans.push({ action: "pending", ticketId: card.id, phase, reason: "recorded target branch is stale" });
          continue;
        }
      }
    } else if (phase === "blocked_answer") {
      episode = card.blockedRecovery?.episode ?? "blocked-answer@unknown";
      actionableAt = textAt(card.blockedRecovery?.actionableAt);
    } else if (phase === "blocked_delivery") {
      episode = `blocked-delivery@${blockedDeliveryBlocker?.code ?? "unknown"}` +
        (blockedDeliveryBlocker ? `@action:${blockedDeliveryBlocker.action}` : "");
      actionableAt = textAt(session.link.startedAt);
    } else if (phase === "evidence") {
      episode = `evidence@${currentSha ?? "no-sha"}`;
      actionableAt = textAt(session.link.startedAt);
    } else {
      const progress = [
        card.status,
        card.agentId,
        session.key,
        input.policyState.revision,
        delivery?.headSha ?? delivery?.implementationSha ?? "no-sha",
        delivery?.recordReview?.result ?? delivery?.review?.status ?? "no-review",
      ].join("@");
      episode = `${phase}@${progress}`;
      actionableAt = textAt(session.link.startedAt);
      if (phase === "requested_changes") {
        actionableAt = textAt(delivery?.review?.reviewedAt) ?? actionableAt;
      }
    }

    // A blocker-specific retry is scoped to semantic work. Volatile readiness
    // facts remain a send-time guard rather than resetting this budget.
    if (deliveryBlocker && phase !== "blocked_delivery") {
      episode = `${episode}${blockerEpisodeSuffix(deliveryBlocker)}`;
    }
    if (phase === "blocked_delivery" && !deliveryBlocker) {
      plans.push({ action: "pending", ticketId: card.id, phase, reason: "the delivery blocker is no longer retryable" });
      continue;
    }
    const id = recordId({ workspaceId: input.workspaceId, ticketId: card.id, phase, episode, role, sessionKey: session.key });
    const previous = input.records.get(id);
    const start = actionableAt ?? textAt(previous?.actionableAt);
    const idleAt = session.lastActivityAt ?? session.updatedAt;
    const record: RecoveryEpisodeRecord = previous ?? {
      id,
      workspaceId: input.workspaceId,
      ticketId: card.id,
      phase,
      episode,
      role,
      sessionKey: session.key,
      policyRevision: input.policyState.revision,
      ...(currentSha ? { sourceSha: currentSha } : {}),
      actionableAt: new Date(start ?? input.now).toISOString(),
      accepted: [],
      conflicts: 0,
    };
    if (record.uncertainAt) {
      plans.push({ action: "pending", ticketId: card.id, phase, reason: "a prior send outcome is uncertain; reconcile the session before retrying" });
      continue;
    }
    // A restore that failed cannot be retried by prompting again; the episode
    // waits for the operator instead of repeating the same refused restore.
    if (record.escalatedAt) {
      const reason = record.escalationReason ?? "a prior recovery attempt escalated; operator action is required";
      plans.push({
        action: "pending",
        ticketId: card.id,
        phase,
        reason,
        ...(record.accepted.length >= config.maxPerTicket
          ? { recovery: recoverySummary(record, "exhausted", config.maxPerTicket, reason) }
          : {}),
      });
      continue;
    }
    // Eligibility is fully resolved above; only then does missing host
    // authority or scheduler capacity turn the episode into a visible wait.
    if (input.authority?.canSend === false) {
      plans.push({
        action: "pending",
        ticketId: card.id,
        phase,
        reason: input.authority.reason ?? "scheduler send authority or capacity is unavailable",
      });
      continue;
    }
    const attempts = record.accepted.length;
    const last = textAt(record.lastAcceptedAt);
    const decision = decideNudge({
      ticketState: card.status,
      actionableStates: [card.status],
      hasActiveRun: false,
      idleMs: idleAt === undefined ? undefined : Math.max(0, input.now - idleAt),
      inProgressMs: start === undefined ? undefined : Math.max(0, input.now - start),
      archived: false,
      attempts,
      sinceLastNudgeMs: last === undefined ? undefined : Math.max(0, input.now - last),
    }, config);

    if (decision.action === "skip" && attempts >= config.maxPerTicket) {
      const sinceFinal = last === undefined ? undefined : input.now - last;
      if (!record.escalatedAt && sinceFinal !== undefined && sinceFinal >= config.cooldownMinutes * 60_000) {
        const reason = phase === "evidence"
          ? "delivery evidence recovery budget exhausted after the final cooldown"
          : phase === "implementation" || phase === "requested_changes"
            ? "implementation recovery budget exhausted after the final cooldown"
            : "delivery recovery budget exhausted after the final cooldown";
        const canAutoBlock = autoBlockOnExhaustion && card.status === "in_progress" &&
          (phase === "completion" || phase === "implementation" || phase === "requested_changes" || phase === "evidence");
        plans.push({
          action: "escalate",
          ticketId: card.id,
          phase,
          episode,
          recordId: id,
          role,
          reason,
          status: canAutoBlock ? "blocked" : "preserve",
          expectedStatus: card.status as "open" | "in_progress" | "in_review" | "ready_to_integrate" | "blocked",
          recovery: recoverySummary(record, "exhausted", config.maxPerTicket, reason),
        });
        continue;
      }
    }
    if (decision.action === "skip") {
      plans.push({
        action: "pending",
        ticketId: card.id,
        phase,
        reason: decision.reason,
        ...(attempts >= config.maxPerTicket
          ? { recovery: recoverySummary(record, "waiting", config.maxPerTicket, `Recovery attempts reached the limit; waiting for the final cooldown: ${decision.reason}`) }
          : {}),
      });
      continue;
    }
    const sourceSha = delivery?.headSha ?? delivery?.implementationSha;
    const reconcileOnly = phase === "integration" &&
      effectiveIntegrationMode(policy.integrationMode, card.integrationOverride) === "direct_merge" &&
      delivery?.blockerCodes?.includes("nothing_to_integrate") === true;
    const actor = deliveryActor(role, phaseAgentId || card.agentId || "", session.key);
    const lifecyclePolicy = capturedLifecyclePolicy(policy, card, policyRevision);
    let message = phase === "blocked_answer"
      ? buildWakeUpNudgePrompt({
          ticketId: card.id,
          title: card.title,
          status: card.status,
          actor,
          assignee: card.agentId,
          lifecyclePolicy,
          ...(input.promptContexts?.has(card.id)
            ? {
                context: "available" in input.promptContexts.get(card.id)!
                  ? { board: input.promptContexts.get(card.id) as PromptBoardContext }
                  : input.promptContexts.get(card.id) as PromptTemplateContext,
              }
            : {}),
        }, input.wakeUpTemplate ?? DEFAULT_WAKE_UP_PROMPT)
      : deliveryBlocker
      ? buildDeliveryNudgePrompt(input.promptTemplate ?? DEFAULT_DELIVERY_NUDGE_PROMPT, {
          ticketId: card.id,
          title: card.title,
          assignee: card.agentId ?? "",
          phase,
          blocker: deliveryBlocker.code,
          blockerMessage: deliveryBlocker.message,
          action: deliveryBlocker.action,
          ...(sourceSha ? { sha: sourceSha } : {}),
          branch: policy.targetBranch,
          integrationMode: effectiveIntegrationMode(policy.integrationMode, card.integrationOverride),
          reviewRequired: policy.review.required,
          attempt: attempts + 1,
          limit: config.maxPerTicket,
          actor,
          nextAction: buildBlockerRecoveryActionPrompt({
            action: deliveryBlocker.action,
            blockerCode: deliveryBlocker.code,
            blockerMessage: deliveryBlocker.message,
            ticketId: card.id,
            title: card.title,
            actor,
            assignee: card.agentId ?? "",
            ...(sourceSha ? { sha: sourceSha } : {}),
            targetBranch: policy.targetBranch,
            integrationMode: effectiveIntegrationMode(policy.integrationMode, card.integrationOverride),
            reviewRequired: policy.review.required,
          }),
          ...(input.promptContexts?.has(card.id)
            ? {
                context: "available" in input.promptContexts.get(card.id)!
                  ? { board: input.promptContexts.get(card.id) as PromptBoardContext }
                  : input.promptContexts.get(card.id) as PromptTemplateContext,
              }
            : {}),
        })
      : buildDeliveryPhasePrompt({
          ticketId: card.id,
          title: card.title,
          phase,
          actor,
          assignee: card.agentId ?? "",
          integrationMode: lifecyclePolicy.integrationMode ?? effectiveIntegrationMode(policy.integrationMode, card.integrationOverride),
          handoff: effectiveIntegrationHandoff(policy.integration),
          targetBranch: policy.targetBranch,
          reviewRequired: lifecyclePolicy.reviewRequired ?? policy.review.required,
          lifecyclePolicy,
          ...(sourceSha ? { sourceSha } : {}),
          ...(reconcileOnly ? { reconcileOnly: true } : {}),
          ...(correctionDecision.correction ? { reviewCorrection: correctionDecision.correction } : {}),
        });
    if (noCheckout && phase !== "completion") {
      message = `${message}\n\n${noCheckoutRecoveryGuidance()}`;
    }
    plans.push({
      action: "nudge",
      ticketId: card.id,
      phase,
      episode,
      recordId: id,
      role,
      sessionKey: session.key,
      agentId: phaseAgentId || card.agentId || "",
      actionableAt: new Date(start ?? input.now).toISOString(),
      reason: decision.reason,
      message,
      ...(readinessRevision ? { readinessRevision } : {}),
      ...(deliveryBlocker ? {
        recoveryAction: deliveryBlocker.action,
        blockerCode: deliveryBlocker.code,
      } : {}),
      ...(reconcileOnly ? { reconcileOnly: true as const } : {}),
    });
  }
  return plans;
}

/** Recreate record shape for a newly discovered episode without charging a send. */
