/** Phase-aware initial dispatch for delivery WIP. */

import { linkedRunState, type LinkedRunState, type LinkedSession } from "../../shared/session-link.ts";
import { linkedSessionFor, type SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { FactoryDeliverySummary } from "../../shared/contracts.ts";
import { resolveDeliveryRequirements, type DeliveryRequirements, type DeliveryPolicyState } from "../delivery/delivery-policy.ts";
import {
  formatDeliveryAgentProblems,
  preflightPhaseAgent,
  resolvePhaseAgent,
  type DeliveryAgentAccess,
} from "../delivery/delivery-agents.ts";
import { buildDeliveryPhasePrompt, effectiveIntegrationHandoff, effectiveIntegrationMode } from "../../shared/nudge-policy.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import type { PullRequestCorrectionFinding, PullRequestFailedCheck } from "../../shared/nudge-policy.ts";
import { lifecyclePolicyPromptFacts } from "../../shared/lifecycle-policy-prompt.ts";
import { classifyTicketExecution, hasTicketCodeEvidence } from "../../shared/ticket-execution-mode.ts";

export const DELIVERY_WIP_STATUSES = ["in_progress", "in_review", "ready_to_integrate"] as const;

const MAX_INTEGRATION_ATTEMPTS = 2;

/** Delivery roles: review and integration may use their own session. */
export type DeliveryPhaseRole = "primary" | "reviewer" | "integrator";

export interface DeliveryPhaseReceipt {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly phase: "review" | "publication" | "pr_changes" | "pr_checks_failed" | "integration";
  readonly episode: string;
  /** Stable delivery intent facts. Older receipts recover them from episode. */
  readonly policyRevision?: string;
  readonly sourceSha?: string;
  readonly purpose?: "integrate" | "reconcile_only";
  /** Absent only for a failed attempt that could not establish a role session. */
  readonly sessionKey?: string;
  readonly role: DeliveryPhaseRole;
  readonly sentAt: string;
  readonly reconcileOnly?: boolean;
  readonly failed?: boolean;
  readonly state?: "pending" | "sent" | "failed";
  readonly reason?: string;
  readonly attempts?: number;
  readonly decisionSource?: "agent" | "human" | "human_override";
  readonly reviewedSha?: string;
  readonly agentCommentId?: string;
  readonly humanCommentId?: string;
  readonly override?: boolean;
  readonly reviewIds?: readonly string[];
  readonly threadIds?: readonly string[];
  readonly handledIdsRecorded?: boolean;
}

export interface DeliverySchedulerCard {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly agentId?: string;
  readonly delivery?: FactoryDeliverySummary;
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly worktreeMode?: "managed" | "none";
  readonly repository?: string;
  readonly workdir?: string;
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  readonly integrationChoiceError?: string;
  readonly requirementError?: string;
  readonly deliveryReadError?: string;
  readonly requirements?: DeliveryRequirements;
}

interface DeliveryPhasePlanBase {
  readonly ticketId: string;
  readonly episode: string;
  readonly reconcileOnly?: boolean;
  readonly attempt?: number;
  readonly sourceSha?: string;
  readonly policyRevision?: string;
  readonly role: DeliveryPhaseRole;
  readonly reason: string;
  readonly sessionKey?: string;
  readonly agentId?: string;
  readonly parentSession?: {
    readonly expectedSessionKey: string;
    readonly state: "present" | "confirmed_absent";
  };
  readonly pullRequestCorrection?: {
    readonly headSha: string;
    readonly reviewIds?: readonly string[];
    readonly threadIds?: readonly string[];
    readonly findings?: readonly PullRequestCorrectionFinding[];
    readonly failedChecks?: readonly PullRequestFailedCheck[];
  };
}

export type DeliveryPhasePlan = DeliveryPhasePlanBase & (
  | {
      readonly phase: "completion";
      readonly action: "pending";
    }
  | {
      readonly phase: DeliveryPhaseReceipt["phase"];
      readonly action: "dispatch" | "pending";
    }
);

export interface PlanDeliveryPhasesInput {
  readonly workspaceId: string;
  readonly cards: readonly DeliverySchedulerCard[];
  readonly policyState: DeliveryPolicyState;
  readonly links: SessionLinkIndex;
  readonly receipts: readonly DeliveryPhaseReceipt[];
  readonly reviewCapability: boolean;
  readonly knownAgentIds?: readonly string[] | null;
  /** Legacy compatibility input. Integration is always dispatched to an agent. */
  readonly autoIntegrate?: boolean;
  /**
   * Effective checkout access per agent; absent means capability is unproven.
   * Authoritative at dispatch: a distinct integrator without verified write
   * access is blocked, never downgraded to the assignee.
   */
  readonly agentAccess?: (agentId: string) => DeliveryAgentAccess | undefined;
}

function pending(
  card: DeliverySchedulerCard,
  phase: DeliveryPhasePlan["phase"],
  episode: string,
  role: DeliveryPhaseRole,
  reason: string,
): DeliveryPhasePlan {
  return { ticketId: card.id, phase, episode, action: "pending", role, reason };
}

/**
 * Identifies the checkout an integration prompt would merge into. A recorded
 * repository identity wins because two workspaces can target the same checkout;
 * without it, the workspace plus target branch is the narrowest known identity.
 */
export function integrationTargetKey(input: {
  readonly workspaceId: string;
  readonly repositoryId?: string;
  readonly targetBranch: string;
}): string {
  const repository = input.repositoryId?.trim();
  return `${repository ? repository : `workspace:${input.workspaceId}`}\u0000${input.targetBranch.trim()}`;
}

function integrationKeyOf(
  workspaceId: string,
  card: DeliverySchedulerCard,
  targetBranch: string,
): string {
  return integrationTargetKey({
    workspaceId,
    ...(card.delivery?.repositoryId ? { repositoryId: card.delivery.repositoryId } : {}),
    targetBranch,
  });
}

interface IntegrationClaim {
  /** Ticket whose accepted or imminent prompt owns this checkout. */
  readonly ticketId: string;
  /** Why another ticket targeting the same checkout must wait. */
  readonly reason: string;
}

/**
 * An accepted prompt is not a finished merge. While the receipted ticket still
 * sits in delivery WIP, that attempt stays in flight: the prompt may be queued,
 * the session may still be running, or the merge may need recovery. Only a
 * close, a block or the recovery path leaving that status releases the key.
 */
function integrationClaims(input: {
  readonly workspaceId: string;
  readonly cards: readonly DeliverySchedulerCard[];
  readonly links: SessionLinkIndex;
  readonly receipts: readonly DeliveryPhaseReceipt[];
  readonly targetBranch: string;
}): Map<string, IntegrationClaim> {
  const cardsById = new Map(input.cards.map((card) => [card.id, card]));
  const claims = new Map<string, IntegrationClaim>();
  for (const receipt of input.receipts) {
    if (receipt.phase !== "integration" || receipt.failed || receipt.workspaceId !== input.workspaceId) continue;
    const card = cardsById.get(receipt.ticketId);
    if (!card || !DELIVERY_WIP_STATUSES.includes(card.status as (typeof DELIVERY_WIP_STATUSES)[number])) continue;
    const key = integrationKeyOf(input.workspaceId, card, card.delivery?.targetBranch ?? input.targetBranch);
    if (claims.has(key)) continue;
    const role = receipt.role;
    const session = linkedSessionFor(input.links, input.workspaceId, card.id, role);
    const runState: LinkedRunState = session ? linkedRunState(session) : "unknown";
    claims.set(key, {
      ticketId: card.id,
      reason: runState === "active"
        ? `integration for ${card.id} is running in its ${role} session for this repository and target`
        : `integration for ${card.id} is still in flight for this repository and target`,
    });
  }
  return claims;
}

export function deliveryEpisodeOf(
  card: DeliverySchedulerCard,
  policyRevision: string,
  phase: "review" | "publication" | "integration",
): string {
  const delivery = card.delivery;
  const currentSha = delivery?.headSha ?? delivery?.implementationSha ?? "no-sha";
  const work = phase === "integration"
    ? delivery?.headSha ?? delivery?.integration?.sourceSha ?? currentSha
    : currentSha;
  const target = phase === "integration" && delivery?.targetSha ? `@${delivery.targetSha}` : "";
  return `${card.status}@${policyRevision}@${work}${target}`;
}

function episodeLeaseOf(episode: string): {
  readonly status: string;
  readonly policyRevision: string;
  readonly sourceSha: string;
} | undefined {
  const [status, policyRevision, sourceSha, _targetSha, extra] = episode.split("@");
  if (!status || !policyRevision || !sourceSha || extra !== undefined) return undefined;
  // Integration episodes optionally append the observed target. Delivery intent
  // is the status, policy revision and source; target motion is an observation.
  return { status, policyRevision, sourceSha };
}

function receiptMatchesIntegrationLease(
  receipt: DeliveryPhaseReceipt,
  expected: { readonly status: string; readonly policyRevision: string; readonly sourceSha: string },
): boolean {
  const episode = episodeLeaseOf(receipt.episode);
  const status = receipt.episode.split("@", 1)[0];
  const policyRevision = receipt.policyRevision ?? episode?.policyRevision;
  const sourceSha = receipt.sourceSha ?? episode?.sourceSha;
  return policyRevision === expected.policyRevision &&
    sourceSha?.toLowerCase() === expected.sourceSha.toLowerCase() &&
    status === expected.status;
}

/** Agent id embedded in a role session key (`agent:<agentId>:factory:…`). */
function agentIdOfSession(key: string): string | undefined {
  return key.match(/^agent:([^:]+):/)?.[1];
}

function sessionPlan(input: {
  readonly card: DeliverySchedulerCard;
  readonly phase: DeliveryPhaseReceipt["phase"];
  readonly episode: string;
  readonly role: DeliveryPhaseRole;
  readonly session: LinkedSession | undefined;
  readonly receipt: DeliveryPhaseReceipt | undefined;
  readonly allowCreate: boolean;
  readonly agentId?: string;
}): DeliveryPhasePlan {
  const session = input.session;
  if (!session) {
    if (input.receipt) {
      return pending(input.card, input.phase, input.episode, input.role, `the receipted ${input.role} session is missing; reconcile it before retrying`);
    }
    if (!input.allowCreate) {
      return pending(input.card, input.phase, input.episode, input.role, "primary delivery session is missing");
    }
    if (!input.agentId) {
      return pending(input.card, input.phase, input.episode, input.role, "no eligible Gateway agent is assigned");
    }
    return {
      ticketId: input.card.id,
      phase: input.phase,
      episode: input.episode,
      action: "dispatch",
      role: input.role,
      agentId: input.agentId,
      reason: "create the dedicated role session and send the first phase prompt",
    };
  }
  if (session.archived === true) {
    return pending(input.card, input.phase, input.episode, input.role, `${input.role} session is archived; explicit recovery is required`);
  }
  if (input.receipt?.sessionKey === session.key) {
    if (input.receipt.state === "pending") {
      return pending(input.card, input.phase, input.episode, input.role,
        "phase prompt delivery is pending reconciliation");
    }
    return pending(input.card, input.phase, input.episode, input.role, "phase prompt was already accepted for this episode");
  }
  if (input.receipt && input.receipt.sessionKey !== session.key) {
    return pending(input.card, input.phase, input.episode, input.role, "the role session changed after an accepted phase prompt; explicit recovery is required");
  }
  const run = linkedRunState(session);
  if (run === "active") {
    return pending(input.card, input.phase, input.episode, input.role, `${input.role} session is active`);
  }
  if (run === "unknown") {
    return pending(input.card, input.phase, input.episode, input.role, session.runStateError
      ? `${input.role} session run state is unknown: ${session.runStateError}`
      : `${input.role} session run state is unknown`);
  }
  return {
    ticketId: input.card.id,
    phase: input.phase,
    episode: input.episode,
    action: "dispatch",
    role: input.role,
    sessionKey: session.key,
    reason: `send the first ${input.phase} prompt to the retained session`,
    ...(input.agentId ? { agentId: input.agentId } : {}),
  };
}

export function planPullRequestCorrection(input: {
  readonly card: DeliverySchedulerCard;
  readonly links: SessionLinkIndex;
  readonly receipts: readonly DeliveryPhaseReceipt[];
  readonly workspaceId: string;
  readonly episode: string;
  readonly phase: "pr_changes" | "pr_checks_failed";
  readonly headSha: string;
  readonly reviewIds?: readonly string[];
  readonly threadIds?: readonly string[];
  readonly findings?: readonly PullRequestCorrectionFinding[];
  readonly failedChecks?: readonly PullRequestFailedCheck[];
  readonly observeOnly?: boolean;
  readonly handlerAvailable: boolean;
}): DeliveryPhasePlan {
  const publication = input.card.delivery?.publication;
  const primaryKey = input.card.delivery?.primarySession?.sessionKey;
  if (!publication || !primaryKey) {
    return pending(input.card, input.phase, input.episode, "primary",
      "the exact pull-request publication binding is missing");
  }
  if (publication.publishingSessionKey !== primaryKey) {
    return pending(input.card, input.phase, input.episode, "primary",
      "primary_session_mismatch: the publishing session differs from the retained primary session");
  }
  if (!input.handlerAvailable && input.phase === "pr_changes") {
    return pending(input.card, input.phase, input.episode, "primary",
      "handled-finding persistence is unavailable; no correction prompt was sent");
  }
  if (!input.headSha || (input.phase === "pr_changes"
      ? (input.reviewIds?.length ?? 0) + (input.threadIds?.length ?? 0) === 0 || !(input.findings?.length)
      : !(input.failedChecks?.length))) {
    return pending(input.card, input.phase, input.episode, "primary",
      "the pull-request correction facts are incomplete; re-observe before dispatch");
  }
  const receipt = input.receipts.findLast((entry) =>
    entry.workspaceId === input.workspaceId && entry.ticketId === input.card.id &&
    entry.phase === input.phase && entry.episode === input.episode);
  const primary = linkedSessionFor(input.links, input.workspaceId, input.card.id, "primary");
  const planned = sessionPlan({
    card: input.card,
    phase: input.phase,
    episode: input.episode,
    role: "primary",
    session: primary,
    receipt,
    allowCreate: false,
    ...(input.card.agentId ? { agentId: input.card.agentId } : {}),
  });
  if (planned.action === "pending") return planned;
  if (!primary || primary.key !== primaryKey) {
    return pending(input.card, input.phase, input.episode, "primary",
      "primary_session_mismatch: the retained primary link does not match the publication binding");
  }
  if (input.observeOnly) {
    return pending(input.card, input.phase, input.episode, "primary",
      "the pull-request correction dispatch was observed; no prompt is sent in observe mode");
  }
  return {
    ...planned,
    pullRequestCorrection: {
      headSha: input.headSha,
      ...(input.reviewIds ? { reviewIds: input.reviewIds } : {}),
      ...(input.threadIds ? { threadIds: input.threadIds } : {}),
      ...(input.findings ? { findings: input.findings } : {}),
      ...(input.failedChecks ? { failedChecks: input.failedChecks } : {}),
    },
  };
}

export function planDeliveryPhases(input: PlanDeliveryPhasesInput): DeliveryPhasePlan[] {
  const plans: DeliveryPhasePlan[] = [];
  // One claim per repository and target branch: seeded from persisted receipts
  // and extended during this pass, so two eligible tickets never both dispatch.
  const claims = input.policyState.status === "initialized"
    ? integrationClaims({
        workspaceId: input.workspaceId,
        cards: input.cards,
        links: input.links,
        receipts: input.receipts,
        targetBranch: input.policyState.policy.targetBranch,
      })
    : new Map<string, IntegrationClaim>();
  for (const card of input.cards) {
    const statusIsDeliveryWip = DELIVERY_WIP_STATUSES.includes(card.status as (typeof DELIVERY_WIP_STATUSES)[number]);
    if (!statusIsDeliveryWip) continue;
    const execution = classifyTicketExecution({
      repository: card.repository,
      integrationOverride: card.integrationOverride,
      integrationChoiceError: card.integrationChoiceError,
      requirementError: card.requirementError,
      hasCodeEvidence: hasTicketCodeEvidence(card.delivery),
      workdir: card.workdir,
      worktree: card.worktree,
      worktreeBranch: card.worktreeBranch,
      worktreeMode: card.worktreeMode,
    }, { worktreePolicy: "off" });
    if (execution.ok && execution.mode === "no-checkout") {
      plans.push(pending(
        card,
        "completion",
        `${card.status}@no-checkout@completion`,
        "primary",
        card.status === "in_progress"
          ? "Non-code no-checkout work remains in the primary session; record task verification or completion evidence, then close from in_progress."
          : "No-checkout tickets never enter review or integration; return to in_progress and close with task verification or a completion rationale.",
      ));
      continue;
    }
    if (!execution.ok && card.integrationOverride === "none" && !card.repository) {
      plans.push(pending(
        card,
        "completion",
        `${card.status}@no-checkout@invalid`,
        "primary",
        `The repository-less non-code ticket is invalid: ${execution.detail}`,
      ));
      continue;
    }
    if (input.policyState.status !== "initialized") {
      if (card.status === "in_progress") continue;
      const diagnostic = "diagnostics" in input.policyState
        ? input.policyState.diagnostics.find((entry) => entry.message.startsWith("delivery defaults not seeded:"))?.message
        : undefined;
      plans.push(pending(
        card,
        card.status === "in_review" ? "review" : "integration",
        `${card.status}@policy:${input.policyState.status}`,
        card.status === "in_review" ? "reviewer" : "primary",
        diagnostic ?? `delivery policy is ${input.policyState.status}`,
      ));
      continue;
    }
    const policy = input.policyState.policy;
    const delivery = card.delivery;
    const inlineReady = card.status === "in_progress" &&
      effectiveIntegrationHandoff(policy.integration) === "inline" &&
      !policy.review.required &&
      delivery?.headSha !== undefined && delivery.check?.sha === delivery.headSha &&
      delivery.check.result === "OK";
    if (card.status === "in_progress" && !inlineReady) continue;
    const requirements = card.requirements ?? resolveDeliveryRequirements(policy, {
      ...(card.integrationOverride ? { choice: card.integrationOverride } : {}),
    });
    if (!requirements.integration || requirements.diagnostic) {
      plans.push(pending(card, "integration", `${card.status}@${input.policyState.revision}@none`, "primary",
        requirements.diagnostic ?? "Integration is not required; close with a completion rationale"));
      continue;
    }
    if (card.deliveryReadError) {
      plans.push(pending(card, card.status === "in_review" ? "review" : "integration", `${card.status}@policy:${input.policyState.revision}`, card.status === "in_review" ? "reviewer" : "primary", "delivery status unavailable"));
      continue;
    }
    const inlineApproved = card.status === "in_review" &&
      effectiveIntegrationHandoff(policy.integration) === "inline" &&
      (delivery?.effectiveReview?.result === "OK" ||
        delivery?.recordReview?.result === "OK" || delivery?.review?.status === "approved");
    const integrationMode = effectiveIntegrationMode(policy.integrationMode, card.integrationOverride);
    const phase = card.status === "in_review" && !inlineApproved
      ? "review"
      : integrationMode === "pull_request" && !delivery?.publication
        ? "publication"
        : "integration";
    if (!delivery || (delivery.status !== "valid" && !delivery.headSha)) {
      plans.push(pending(card, phase, `${card.status}@policy:${input.policyState.revision}`, phase === "review" ? "reviewer" : "primary", "delivery evidence is absent or invalid"));
      continue;
    }
    const currentSha = delivery.headSha ?? delivery.implementationSha ?? "no-sha";
    if (phase === "integration" && card.integrationOverride === "none") {
      plans.push(pending(card, phase, `${card.status}@${input.policyState.revision}@none`, "primary", "integration mode none has no integration phase"));
      continue;
    }
    if (!currentSha || currentSha === "no-sha") {
      plans.push(pending(card, phase, `${card.status}@${input.policyState.revision}@no-sha`, phase === "review" ? "reviewer" : "primary", "the current source SHA could not be resolved"));
      continue;
    }
    const episode = deliveryEpisodeOf(card, input.policyState.revision, phase);
    const receipt = input.receipts.findLast((entry) =>
      entry.workspaceId === input.workspaceId && entry.ticketId === card.id && entry.phase === phase && entry.episode === episode,
    );
    const primary = linkedSessionFor(input.links, input.workspaceId, card.id, "primary");
    if (phase === "review" && (!primary ||
        (delivery.primarySession?.sessionKey && delivery.primarySession.sessionKey !== primary.key))) {
      plans.push(pending(card, phase, episode, "primary", "the verified primary session link is missing or ambiguous"));
      continue;
    }
    if (phase === "review" && !delivery.primarySession?.sessionKey) {
      plans.push(pending(card, phase, episode, "primary", "the exact primary implementation session is absent from delivery evidence"));
      continue;
    }
    if (phase === "review" && primary?.archived === true) {
      plans.push(pending(card, phase, episode, "primary", "primary session is archived; explicit recovery is required"));
      continue;
    }
    const primaryRun = primary ? linkedRunState(primary) : "unknown";
    if (phase === "review" && primaryRun === "active") {
      plans.push(pending(card, phase, episode, "primary", "primary session is active"));
      continue;
    }
    if (phase === "review" && primaryRun === "unknown") {
      plans.push(pending(card, phase, episode, "primary", primary?.runStateError
        ? `primary session run state is unknown: ${primary.runStateError}`
        : "primary session run state is unknown"));
      continue;
    }

    if (phase === "review") {
      if (!policy.review.required) {
        plans.push(pending(card, "review", episode, "reviewer", "review is disabled; this ticket should hand off to ready_to_integrate"));
        continue;
      }
      if (policy.review.reviewer === "human") {
        plans.push(pending(card, "review", episode, "reviewer", "waiting for an authorized human review"));
        continue;
      }
      if (!input.reviewCapability) {
        plans.push(pending(card, "review", episode, "reviewer", "agent review capability is unavailable"));
        continue;
      }
      if (delivery.recordReview || delivery.review?.status === "approved" || delivery.review?.status === "changes_requested") {
        plans.push(pending(card, "review", episode, "reviewer", "the recorded review decision has not been reconciled to ticket status"));
        continue;
      }
      const reviewer = resolvePhaseAgent({
        policy,
        phase: "review",
        ...(card.agentId ? { assignee: card.agentId } : {}),
        roster: input.knownAgentIds ?? null,
      });
      if (!reviewer.ok) {
        plans.push(pending(card, "review", episode, "reviewer", reviewer.problem.message));
        continue;
      }
      const reviewerSession = linkedSessionFor(input.links, input.workspaceId, card.id, "reviewer");
      // A retained reviewer session embeds its agent in the key. Re-pointing it
      // would review as another agent, and creating a second one would split the
      // REVIEW evidence, so either change needs explicit recovery.
      const retainedReviewer = reviewerSession ? agentIdOfSession(reviewerSession.key) : undefined;
      if (retainedReviewer && retainedReviewer.toLowerCase() !== reviewer.agentId.toLowerCase()) {
        plans.push(pending(card, "review", episode, "reviewer",
          `the retained reviewer session belongs to ${retainedReviewer} but the review agent is ${reviewer.agentId}; explicit recovery is required`));
        continue;
      }
      if (input.agentAccess) {
        const access = input.agentAccess(reviewer.agentId);
        if (!access) {
          plans.push(pending(card, "review", episode, "reviewer",
            `the checkout access of review agent ${reviewer.agentId} could not be verified`));
          continue;
        }
        const preflight = preflightPhaseAgent({
          phase: "review",
          agentId: reviewer.agentId,
          path: card.worktree ?? card.repository ?? card.workdir ?? "the ticket checkout",
          access,
          roster: input.knownAgentIds ?? null,
        });
        if (!preflight.ok) {
          plans.push(pending(card, "review", episode, "reviewer", formatDeliveryAgentProblems(preflight.problems)));
          continue;
        }
      }
      const planned = sessionPlan({
        card,
        phase: "review",
        episode,
        role: "reviewer",
        session: reviewerSession,
        receipt,
        allowCreate: true,
        agentId: reviewer.agentId,
      });
      plans.push({
        ...planned,
        parentSession: {
          expectedSessionKey: delivery.primarySession!.sessionKey,
          state: "present",
        },
      });
      continue;
    }

    if (phase === "publication") {
      if (policy.integration.trigger !== "automatic") {
        plans.push(pending(card, phase, episode, "primary", "explicit publication is pending; automatic dispatch is disabled"));
        continue;
      }
      if (input.autoIntegrate === false) {
        plans.push(pending(card, phase, episode, "primary", "automatic publication is disabled"));
        continue;
      }
      if (delivery.targetBranch !== policy.targetBranch) {
        plans.push(pending(card, phase, episode, "primary", "recorded target branch is stale"));
        continue;
      }
      if (requirements.verification && !delivery.headSha &&
          (!delivery.checks?.length || delivery.checks.some((check) => check.status === "failed" || check.status === "pending"))) {
        plans.push(pending(card, phase, episode, "primary", "implementation checks are not all verified"));
        continue;
      }
      if (requirements.verification && delivery.headSha && delivery.check?.result !== "OK") {
        plans.push(pending(card, phase, episode, "primary", "the current HEAD has no successful CHECK record"));
        continue;
      }
      if (policy.review.required && delivery.headSha &&
          delivery.effectiveReview?.result !== "OK" && delivery.recordReview?.result !== "OK") {
        plans.push(pending(card, phase, episode, "primary", "the current implementation SHA is not approved for publication"));
        continue;
      }
      const expectedPrimaryKey = delivery.primarySession?.sessionKey;
      if (!expectedPrimaryKey) {
        plans.push(pending(card, phase, episode, "primary", "the exact primary implementation session is absent from delivery evidence"));
        continue;
      }
      if (!primary || primary.key !== expectedPrimaryKey) {
        plans.push(pending(card, phase, episode, "primary", "the verified retained primary session is missing or conflicts with delivery evidence"));
        continue;
      }
      const publicationReceipt = input.receipts.findLast((entry) =>
        entry.workspaceId === input.workspaceId && entry.ticketId === card.id &&
        entry.phase === "publication" && entry.episode === episode && entry.role === "primary",
      );
      plans.push(sessionPlan({
        card,
        phase,
        episode,
        role: "primary",
        session: primary,
        receipt: publicationReceipt,
        allowCreate: false,
        ...(card.agentId ? { agentId: card.agentId } : {}),
      }));
      continue;
    }

    if (delivery.integrationMode === "none") {
      plans.push(pending(card, "integration", episode, "primary", "factory.integration=none has no integration phase"));
      continue;
    }
    if (policy.integration.trigger !== "automatic") {
      plans.push(pending(card, "integration", episode, "primary", "explicit integration is pending; automatic dispatch is disabled"));
      continue;
    }
    if (input.autoIntegrate === false) {
      plans.push(pending(card, "integration", episode, "integrator", "automatic integration is disabled"));
      continue;
    }
    if (delivery.targetBranch !== policy.targetBranch) {
      plans.push(pending(card, "integration", episode, "primary", "recorded target branch is stale"));
      continue;
    }
    // Integration always gets its own role session, even when the resolved
    // agent is the ticket assignee. The primary session remains provenance.
    const integrator = resolvePhaseAgent({
      policy,
      phase: "integration",
      ...(card.agentId ? { assignee: card.agentId } : {}),
      ...(input.knownAgentIds ? { roster: input.knownAgentIds } : {}),
    });
    if (!integrator.ok) {
      plans.push(pending(card, "integration", episode, "primary", integrator.problem.message));
      continue;
    }
    const integrationRole: DeliveryPhaseRole = "integrator";
    const worktree = delivery.worktreePath ?? card.worktree;
    if (!worktree) {
      plans.push(pending(card, "integration", episode, "integrator",
        "the verified ticket worktree is missing; a dedicated integrator session needs it as cwd"));
      continue;
    }
    const access = input.agentAccess?.(integrator.agentId);
    if (!access) {
      plans.push(pending(card, "integration", episode, "integrator",
        `the checkout access of integration agent ${integrator.agentId} could not be verified`));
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
      plans.push(pending(card, "integration", episode, "integrator",
        formatDeliveryAgentProblems(preflight.problems)));
      continue;
    }
    if (requirements.verification && !delivery.headSha && (!delivery.checks?.length || delivery.checks.some((check) => check.status === "failed" || check.status === "pending"))) {
      plans.push(pending(card, "integration", episode, "primary", "implementation checks are not all verified"));
      continue;
    }
    if (requirements.verification && delivery.headSha && delivery.check?.result !== "OK") {
      plans.push(pending(card, "integration", episode, "primary", "the current HEAD has no successful CHECK record"));
      continue;
    }
    if (policy.review.required && delivery.headSha &&
        delivery.effectiveReview?.result !== "OK" && delivery.recordReview?.result !== "OK") {
      plans.push(pending(card, "integration", episode, "primary", "the current implementation SHA is not approved for integration"));
      continue;
    }
    if (policy.review.required && !delivery.headSha && (
      delivery.review?.status !== "approved" || delivery.review.reviewedSha !== delivery.implementationSha
    )) {
      plans.push(pending(card, "integration", episode, "primary", "current implementation SHA is not approved for integration"));
      continue;
    }
    const expectedPrimaryKey = delivery.primarySession?.sessionKey;
    if (!expectedPrimaryKey) {
      plans.push(pending(card, "integration", episode, "integrator",
        "the exact primary implementation session is absent from delivery evidence"));
      continue;
    }
    if (primary && primary.key !== expectedPrimaryKey) {
      plans.push(pending(card, "integration", episode, "integrator",
        "the verified primary session link is ambiguous or conflicts with delivery evidence"));
      continue;
    }
    if (!primary) {
      plans.push(pending(card, "integration", episode, "integrator",
        "the exact primary implementation session is missing from the retained links"));
      continue;
    }
    const parentSession = {
      expectedSessionKey: expectedPrimaryKey,
      state: "present" as const,
    };
    const reconcileOnly = effectiveIntegrationMode(policy.integrationMode, card.integrationOverride) === "direct_merge" &&
      delivery.blockerCodes?.includes("nothing_to_integrate") === true;
    const integratorSession = linkedSessionFor(input.links, input.workspaceId, card.id, "integrator");
    const attempts = input.receipts.filter((entry) =>
      entry.workspaceId === input.workspaceId && entry.ticketId === card.id &&
      entry.phase === "integration" && entry.episode === episode && entry.role === integrationRole,
    );
    const lease = {
      status: card.status,
      policyRevision: input.policyState.revision,
      sourceSha: currentSha,
    };
    const leaseReceipts = input.receipts.filter((entry) =>
      entry.workspaceId === input.workspaceId && entry.ticketId === card.id &&
      entry.phase === "integration" && entry.role === integrationRole &&
      !entry.failed && receiptMatchesIntegrationLease(entry, lease),
    );
    const acceptedNormal = leaseReceipts.findLast((entry) =>
      (entry.purpose ?? (entry.reconcileOnly ? "reconcile_only" : "integrate")) === "integrate");
    const acceptedReconcile = leaseReceipts.findLast((entry) =>
      (entry.purpose ?? (entry.reconcileOnly ? "reconcile_only" : "integrate")) === "reconcile_only");
    const accepted = reconcileOnly ? acceptedReconcile : acceptedNormal;
    // Legacy primary receipts never satisfy the dedicated-role episode. An
    // accepted integrator link, however, remains exact and cannot be swapped.
    const expectedSessionKey = integratorSession?.key;
    const changedSession = expectedSessionKey !== undefined &&
      leaseReceipts.some((entry) => entry.sessionKey !== expectedSessionKey);
    if (changedSession) {
      plans.push(pending(card, "integration", episode, integrationRole,
        `the ${integrationRole} session changed after an accepted integration prompt; explicit recovery is required`));
      continue;
    }
    const attemptCount = attempts.reduce((count, entry) =>
      count + Math.max(1, entry.attempts ?? 1), 0);
    if (attemptCount >= MAX_INTEGRATION_ATTEMPTS) {
      plans.push(pending(card, "integration", episode, integrationRole,
        `integration attempt limit reached (${MAX_INTEGRATION_ATTEMPTS}) for this source and target; explicit recovery is required`));
      continue;
    }
    const integratorRun = integratorSession ? linkedRunState(integratorSession) : undefined;
    if (acceptedNormal && integratorSession?.key === acceptedNormal.sessionKey &&
        (integratorRun === "active" || integratorRun === "unknown") &&
        (reconcileOnly || episode !== acceptedNormal.episode)) {
      plans.push(pending(card, "integration", episode, integrationRole,
        "the accepted integration for this source is still active or uncertain; no duplicate prompt is sent after target movement"));
      continue;
    }
    if (!reconcileOnly && delivery.blockerCodes?.includes("target_advanced")) {
      plans.push(pending(card, "integration", episode, integrationRole,
        "the target advanced before a verified integration receipt; revalidate the new target before any integration effect"));
      continue;
    }
    const planned = sessionPlan({
      card,
      phase: "integration",
      episode,
      role: integrationRole,
      session: integratorSession,
      receipt: accepted,
      allowCreate: true,
      agentId: integrator.agentId,
    });
    if (planned.action !== "dispatch") {
      plans.push(planned);
      continue;
    }
    const key = integrationKeyOf(input.workspaceId, card, policy.targetBranch);
    const claim = claims.get(key);
    if (claim && claim.ticketId !== card.id) {
      plans.push(pending(card, "integration", episode, integrationRole, claim.reason));
      continue;
    }
    if (!claim) {
      claims.set(key, {
        ticketId: card.id,
        reason: `integration for ${card.id} is already scheduled in this pass for this repository and target`,
      });
    }
    plans.push({
      ...planned,
      parentSession,
      reconcileOnly,
      attempt: attemptCount + 1,
      sourceSha: currentSha,
      policyRevision: input.policyState.revision,
    });
  }
  return plans;
}

export function deliveryReviewPrompt(
  card: DeliverySchedulerCard,
  policy?: Extract<DeliveryPolicyState, { status: "initialized" }>["policy"],
  sessionKey = "",
): string {
  if (!sessionKey) throw new TypeError("The reviewer session key is required");
  const agentId = sessionKey.match(/^agent:([^:]+):/)?.[1] ?? card.agentId ?? "";
  if (!agentId) throw new TypeError("The reviewer agent id is required");
  const delivery = card.delivery;
  return buildDeliveryPhasePrompt({
    ticketId: card.id,
    title: card.title,
    phase: "review",
    actor: deliveryActor("reviewer", agentId, sessionKey),
    assignee: card.agentId ?? "",
    integrationMode: effectiveIntegrationMode(policy?.integrationMode ?? "direct_merge", card.integrationOverride),
    targetBranch: policy?.targetBranch ?? delivery?.targetBranch ?? "read from the live policy",
    reviewRequired: true,
    ...(policy ? { handoff: effectiveIntegrationHandoff(policy.integration) } : {}),
    ...(delivery?.headSha ?? delivery?.implementationSha
      ? { sourceSha: delivery.headSha ?? delivery.implementationSha }
      : {}),
    ...(policy ? {
      lifecyclePolicy: lifecyclePolicyPromptFacts({
        policy,
        revision: "live-policy",
        requirements: card.requirements ?? resolveDeliveryRequirements(policy, {
          ...(card.integrationOverride ? { choice: card.integrationOverride } : {}),
        }),
      }),
    } : {}),
  });
}

export function deliveryIntegrationPrompt(
  card: DeliverySchedulerCard,
  policy: Extract<DeliveryPolicyState, { status: "initialized" }>["policy"],
  facts: {
    readonly targetSha?: string;
    readonly reconcileOnly?: boolean;
    readonly episode?: string;
    readonly policyRevision?: string;
    readonly sessionKey: string;
  },
): string {
  const agentId = facts.sessionKey.match(/^agent:([^:]+):/)?.[1] ?? card.agentId ?? "";
  if (!agentId) throw new TypeError("The integrator agent id is required");
  const delivery = card.delivery;
  const sourceSha = delivery?.headSha ?? delivery?.implementationSha;
  const assignee = card.agentId ?? delivery?.primarySession?.agentId;
  const repositoryRoot = delivery?.repositoryRoot ?? card.repository ?? card.workdir;
  const worktree = delivery?.worktreePath ?? card.worktree;
  const targetSha = facts.targetSha ?? delivery?.targetSha;
  return buildDeliveryPhasePrompt({
    ticketId: card.id,
    title: card.title,
    phase: "integration",
    actor: deliveryActor("integrator", agentId, facts.sessionKey),
    integrationMode: effectiveIntegrationMode(policy.integrationMode, card.integrationOverride),
    targetBranch: policy.targetBranch,
    reviewRequired: policy.review.required,
    lifecyclePolicy: lifecyclePolicyPromptFacts({
      policy,
      revision: facts.policyRevision ?? "live-policy",
      requirements: card.requirements ?? resolveDeliveryRequirements(policy, {
        ...(card.integrationOverride ? { choice: card.integrationOverride } : {}),
      }),
    }),
    handoff: effectiveIntegrationHandoff(policy.integration),
    ...(sourceSha ? { sourceSha } : {}),
    ...(facts.reconcileOnly ? { reconcileOnly: true } : {}),
    assignee: assignee ?? "",
    ...(repositoryRoot ? { repositoryRoot } : {}),
    ...(targetSha ? { targetSha } : {}),
    ...(worktree ? { worktree } : {}),
    ...(facts.episode ? { episode: facts.episode } : {}),
    ...(facts.policyRevision ? { policyRevision: facts.policyRevision } : {}),
    ...(delivery?.blockerCodes ? { readinessBlockers: delivery.blockerCodes } : {}),
    ...(delivery?.check ? { check: delivery.check } : {}),
    ...(delivery?.recordReview
      ? { review: delivery.recordReview }
      : delivery?.review ? { review: { sha: delivery.review.reviewedSha, status: delivery.review.status } } : {}),
  });
}
