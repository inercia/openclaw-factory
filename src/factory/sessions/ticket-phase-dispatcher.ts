import type { ExecutorClient } from "../../shared/scheduler-executor.ts";
import type { TicketSessionClaim } from "../../shared/session-launch.ts";
import { resolveTicketSession, type TicketSessionGuard, type TicketSessionResolution } from "../../shared/session-launch.ts";
import { linkSessionToTicket, readLinkedSessionScan } from "../../shared/session-link.ts";
import type { SessionLinkClient } from "../../shared/session-link.ts";
import { managedWorktreeName } from "../../shared/worktree-name.ts";
import {
  buildWakeUpNudgePrompt,
  buildDeliveryPhasePrompt,
  effectiveIntegrationHandoff,
  effectiveIntegrationMode,
  requestedChangesPromptFacts,
  type DeliveryPhase,
  type PullRequestCorrectionFinding,
  type PullRequestFailedCheck,
} from "../../shared/nudge-policy.ts";
import {
  buildActionPrompt,
  buildDiscussPrompt,
  buildResumePrompt,
  buildStartPrompt,
  buildUnblockPrompt,
  buildVerificationPrompt,
  DEFAULT_PROMPTS,
  launchWorkspaceOf,
  withWorkspaceGuidance,
} from "../../shared/prompts.ts";
import { resolvePhaseAgent } from "../delivery/delivery-agents.ts";
import {
  resolveDeliveryRequirements,
  type DeliveryRequirements,
  type DeliveryPolicyState,
} from "../delivery/delivery-policy.ts";
import { DEFAULT_DELIVERY_POLICY_DEFAULTS } from "../delivery/delivery-setup.ts";
import type { FactoryDeliverySummary } from "../../shared/contracts.ts";
import { resolveSessionWorkspace, type SessionWorkspacePolicy } from "../../shared/session-workspace.ts";
import type { ManagedWorktreePreflightResult, WorktreeInspectionResult } from "../../shared/session-workspace.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import { composeFactoryPrompt } from "../../shared/prompt-catalog.ts";
import type { PromptTemplateContext } from "../../shared/prompt-context.ts";
import { classifyTicketExecution, hasTicketCodeEvidence } from "../../shared/ticket-execution-mode.ts";
import type { TicketSchedulerMode } from "../../shared/session-link.ts";
import {
  lifecyclePolicyPromptFacts,
  unavailableLifecyclePolicyPromptFacts,
} from "../../shared/lifecycle-policy-prompt.ts";

export type TicketPhaseIntent =
  | "implementation"
  | "review"
  | "publication"
  | "pr_changes"
  | "pr_checks_failed"
  | "integration"
  | "resume"
  | "verify"
  | "unblock"
  | "recovery"
  | "discussion"
  | "action";

export interface TicketPhaseDispatchRequest {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly phase: TicketPhaseIntent;
  readonly initiator: "manual" | "scheduler";
  readonly schedulerToken?: string;
  readonly scheduler?: {
    readonly mode?: TicketSchedulerMode;
  };
  readonly reconcileOnly?: boolean;
  readonly pullRequestCorrection?: {
    readonly headSha: string;
    readonly reviewIds?: readonly string[];
    readonly threadIds?: readonly string[];
    readonly findings?: readonly PullRequestCorrectionFinding[];
    readonly failedChecks?: readonly PullRequestFailedCheck[];
  };
  readonly recovery?: {
    readonly action: string;
    readonly phase?: DeliveryPhase;
    /** Stable semantic scheduler episode; never a mutable readiness fact. */
    readonly episode?: string;
    readonly blockerCode?: string;
    /** Fresh readiness revision guarded again immediately before the send. */
    readonly readinessRevision?: string;
  };
  readonly unblock?: {
    readonly reportId: string;
    readonly blockedText?: string;
    readonly answers: readonly { readonly number: number; readonly question: string; readonly answer: string }[];
  };
  readonly discussion?: { readonly agentId?: string };
  readonly customAction?: { readonly title: string };
}

export interface TicketPhaseDispatchTicket {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly agentId?: string;
  readonly boardId?: string;
  readonly issueType?: string;
  readonly priority?: number;
  readonly labels?: readonly string[];
  readonly repository?: string;
  readonly workdir?: string;
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly worktreeMode?: "managed" | "none";
  readonly worktreeBaseRef?: string;
  readonly worktreeName?: string;
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  readonly integrationChoiceError?: string;
  readonly requireVerification?: boolean;
  readonly requireIntegration?: boolean;
  readonly requirementError?: string;
  readonly requirements?: DeliveryRequirements;
  readonly delivery?: FactoryDeliverySummary;
  readonly revision?: string;
}

export interface TicketPhaseDispatchResult {
  readonly state: "accepted" | "partial" | "failed";
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly phase: TicketPhaseIntent;
  readonly episode: string;
  readonly role: "primary" | "reviewer" | "integrator";
  readonly sessionKey?: string;
  readonly resolution?: TicketSessionResolution["resolution"];
  readonly code?: string;
  readonly reason?: string;
  readonly sourceSha?: string;
  readonly agentId?: string;
  readonly ownerConflict?: {
    readonly ownerKind: string;
    readonly ownerId: string;
    readonly worktreeName: string;
  };
}

export interface TicketPhaseDispatcherDeps {
  readonly client: () => ExecutorClient;
  readonly readTicket: (workspaceId: string, ticketId: string) => Promise<TicketPhaseDispatchTicket>;
  readonly readPolicy: (workspaceId: string) => Promise<DeliveryPolicyState>;
  readonly knownAgentIds?: () => readonly string[] | null;
  readonly groupFor?: (workspaceId: string) => string | undefined;
  readonly promptFor?: (workspaceId: string) => Promise<Partial<typeof DEFAULT_PROMPTS> & {
    readonly actions?: readonly { readonly title: string; readonly text: string; readonly confirm: boolean; readonly icon?: string }[];
  }>;
  readonly promptPlanFor?: (
    workspaceId: string,
    ticket: TicketPhaseDispatchTicket,
    policy: DeliveryPolicyState,
  ) => Promise<{
    readonly prompts: Partial<typeof DEFAULT_PROMPTS> & {
      readonly actions?: readonly { readonly title: string; readonly text: string; readonly confirm: boolean; readonly icon?: string }[];
    };
    readonly context: PromptTemplateContext;
  }>;
  readonly workspacePolicyFor?: (workspaceId: string) => SessionWorkspacePolicy;
  readonly workspaceRoot?: (workspaceId: string) => string;
  readonly sourceRoot?: (workspaceId: string, repository?: string) => Promise<string>;
  readonly preflight?: (workspaceId: string, request: {
    readonly name: string;
    readonly baseRef?: string;
  }) => Promise<ManagedWorktreePreflightResult>;
  readonly inspect?: (workspaceId: string, path: string, branch?: string, baseRef?: string) => Promise<WorktreeInspectionResult>;
  readonly readDeliverySha?: (workspaceId: string, ticketId: string) => Promise<{
    readonly headSha?: string;
    readonly targetSha?: string;
    readonly readinessRevision?: string;
  }>;
  readonly readRunState?: (workspaceId: string, ticketId: string, sessionKey: string) => Promise<boolean | undefined>;
  readonly ingestUnblockAnswers?: (
    workspaceId: string,
    ticketId: string,
    input: NonNullable<TicketPhaseDispatchRequest["unblock"]>,
  ) => Promise<NonNullable<TicketPhaseDispatchRequest["unblock"]>>;
  readonly claim?: TicketSessionClaim;
  readonly now?: () => number;
}

export type TicketPhaseDispatcher = ReturnType<typeof createTicketPhaseDispatcher>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function codeOf(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : undefined;
}

function samePath(left: string, right: string): boolean {
  const trim = (value: string) => value.length > 1 && value.endsWith("/") ? value.slice(0, -1) : value;
  return trim(left) === trim(right);
}

async function assertReplacementCheckoutRetired(
  client: ExecutorClient,
  input: { readonly ticketId: string; readonly oldSessionKey: string; readonly worktreePath: string },
): Promise<void> {
  let payload: unknown;
  try {
    payload = await client.request("worktrees.list", {});
  } catch (error) {
    throw Object.assign(new Error(
      `Factory cannot replace the primary session for ${input.ticketId} because its recorded checkout ` +
      `${input.worktreePath} could not be reconciled against the worktree registry`,
    ), { code: "SESSION_WORKTREE_UNVERIFIED", cause: error });
  }
  const rows = typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
    Array.isArray((payload as { worktrees?: unknown }).worktrees)
    ? (payload as { worktrees: readonly unknown[] }).worktrees
    : undefined;
  if (!rows) {
    throw Object.assign(new Error(
      `Factory cannot replace the primary session for ${input.ticketId}: the worktree registry is unreadable`,
    ), { code: "SESSION_WORKTREE_UNVERIFIED" });
  }
  const active = rows.some((row) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const entry = row as Record<string, unknown>;
    return typeof entry.path === "string" && entry.path === input.worktreePath && entry.removedAt === undefined;
  });
  if (active) {
    throw Object.assign(new Error(
      `Factory did not create a replacement for ${input.ticketId}: its retained session ${input.oldSessionKey} ` +
      `still has active managed checkout ${input.worktreePath}. Preserve and reconcile that checkout, then explicitly ` +
      "retire or restore it before retrying; a second active checkout would make custody ambiguous.",
    ), {
      code: "SESSION_REPLACEMENT_REQUIRES_RETIREMENT",
      sessionKey: input.oldSessionKey,
    });
  }
}

function phaseRole(phase: TicketPhaseIntent): "primary" | "reviewer" | "integrator" {
  return phase === "review" ? "reviewer" : phase === "integration" ? "integrator" : "primary";
}

function isManualPrimaryRecovery(request: TicketPhaseDispatchRequest): boolean {
  // Answering a blocker is not consent to replace the retained primary. Unblock
  // may restore and reuse that exact session, but missing/ambiguous lineage is
  // returned to the UI for the separate, explicit recovery action.
  return request.initiator === "manual" &&
    phaseRole(request.phase) === "primary" &&
    (request.phase === "implementation" || request.phase === "resume" ||
      request.phase === "recovery" ||
      request.phase === "discussion");
}

function replacementWorktreePrefix(sessionKey: string): string {
  let hash = 0x811c9dc5;
  for (const byte of new TextEncoder().encode(sessionKey)) {
    hash ^= byte;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `replacement-${hash.toString(16).padStart(8, "0")}`;
}

function sourceSha(ticket: TicketPhaseDispatchTicket): string | undefined {
  return ticket.delivery?.headSha ?? ticket.delivery?.implementationSha;
}

function hasCodeEvidence(ticket: TicketPhaseDispatchTicket): boolean {
  return hasTicketCodeEvidence(ticket.delivery);
}

function canonicalEpisode(
  request: TicketPhaseDispatchRequest,
  ticket: TicketPhaseDispatchTicket,
  policy: DeliveryPolicyState,
  source?: string,
): string {
  const policyPart = policy.status === "initialized" ? policy.revision : policy.status;
  const storedSource = sourceSha(ticket);
  const implementationAdmission = request.phase === "implementation" &&
    ticket.status === "open" && !storedSource;
  const work = implementationAdmission
    ? "implementation-admission"
    : source ?? storedSource ?? "no-sha";
  if (request.phase === "review" || request.phase === "integration") {
    return `${ticket.status}@${policyPart}@${work}${request.phase === "integration" && ticket.delivery?.targetSha
      ? `@${ticket.delivery.targetSha}` : ""}`;
  }
  const action = request.recovery
    ? request.recovery.episode
      ? `@${request.recovery.episode}`
      : `@${request.recovery.action}@${request.recovery.phase ?? "implementation"}@${request.recovery.blockerCode ?? "no-blocker"}`
    : request.unblock
      ? `@report:${request.unblock.reportId}@answers:${JSON.stringify(
          [...request.unblock.answers]
            .map((answer) => [answer.number, answer.answer])
            .toSorted(([left], [right]) => Number(left) - Number(right)),
        )}`
      : request.pullRequestCorrection
        ? `@${request.pullRequestCorrection.headSha}@${JSON.stringify({
            reviews: [...(request.pullRequestCorrection.reviewIds ?? [])].toSorted(),
            threads: [...(request.pullRequestCorrection.threadIds ?? [])].toSorted(),
            checks: [...(request.pullRequestCorrection.failedChecks ?? [])]
              .map((check) => [check.name, check.url]).toSorted(([left], [right]) => String(left).localeCompare(String(right))),
          })}`
        : "";
  return `${request.phase}@${ticket.status}@${policyPart}@${work}${action}`;
}

function phaseIdempotencyKey(
  request: TicketPhaseDispatchRequest,
  episode: string,
  role: "primary" | "reviewer" | "integrator",
  agentId: string,
): string {
  return `factory-phase:${[
    request.workspaceId,
    request.ticketId,
    episode,
    request.phase === "integration" && request.reconcileOnly ? "reconcile_only" : "normal",
    role,
    agentId,
  ].map((part) => encodeURIComponent(part)).join(":")}`;
}

function deliveryPhase(request: TicketPhaseDispatchRequest): DeliveryPhase {
  const phase = request.phase;
  if (phase === "recovery") return request.recovery?.phase ?? "implementation";
  if (phase === "review") return "review";
  if (phase === "publication") return "publication";
  if (phase === "pr_changes") return "pr_changes";
  if (phase === "pr_checks_failed") return "pr_checks_failed";
  if (phase === "integration") return "integration";
  if (phase === "verify") return "evidence";
  if (phase === "unblock") return "blocked_answer";
  if (phase === "resume") return "implementation";
  return "implementation";
}

function assertAssigned(ticket: TicketPhaseDispatchTicket): string {
  if (!ticket.agentId) {
    throw Object.assign(new Error(`Assign ticket ${ticket.id} before dispatching it`), { code: "UNASSIGNED" });
  }
  return ticket.agentId;
}

function requireInitialized(policy: DeliveryPolicyState): Extract<DeliveryPolicyState, { status: "initialized" }> {
  if (policy.status !== "initialized") {
    throw Object.assign(new Error(`Delivery policy is ${policy.status}`), { code: "DELIVERY_BLOCKED" });
  }
  return policy;
}

/**
 * Host-owned application service for every ticket wake-up and delivery phase.
 * Callers provide intent only. This service resolves the live ticket, policy,
 * canonical episode, role agent/session, checkout, prompt and idempotency.
 */
export function createTicketPhaseDispatcher(deps: TicketPhaseDispatcherDeps): {
  dispatch(request: TicketPhaseDispatchRequest): Promise<TicketPhaseDispatchResult>;
} {
  const flights = new Map<string, Promise<TicketPhaseDispatchResult>>();
  const accepted = new Map<string, TicketPhaseDispatchResult>();
  const unblockIngestions = new Map<string, Promise<NonNullable<TicketPhaseDispatchRequest["unblock"]>>>();
  const now = deps.now ?? (() => Date.now());
  const guard: TicketSessionGuard = {
    inflight: new Map(),
    recent: new Map(),
    windowMs: 15_000,
    now,
  };

  const dispatch = async (request: TicketPhaseDispatchRequest): Promise<TicketPhaseDispatchResult> => {
    let ticket: TicketPhaseDispatchTicket;
    let policyState: DeliveryPolicyState;
    try {
      ticket = await deps.readTicket(request.workspaceId, request.ticketId);
      policyState = await deps.readPolicy(request.workspaceId);
    } catch (error) {
      return {
        state: "failed",
        workspaceId: request.workspaceId,
        ticketId: request.ticketId,
        phase: request.phase,
        episode: "unresolved",
        role: phaseRole(request.phase),
        code: codeOf(error) ?? "PHASE_DISPATCH_FAILED",
        reason: message(error),
      };
    }
    let effectiveRequest = request;
    if (request.phase === "unblock") {
      if (ticket.status !== "blocked" && ticket.status !== "deferred") {
        return {
          state: "failed", workspaceId: request.workspaceId, ticketId: request.ticketId,
          phase: request.phase, episode: "unresolved", role: phaseRole(request.phase),
          code: "WRONG_STATUS", reason: `${ticket.id} is ${ticket.status} now`,
        };
      }
      if (!request.unblock) {
        return {
          state: "failed", workspaceId: request.workspaceId, ticketId: request.ticketId,
          phase: request.phase, episode: "unresolved", role: phaseRole(request.phase),
          code: "INVALID_REQUEST", reason: "Unblock dispatch requires verified answers",
        };
      }
      const input = request.unblock;
      const ingestionKey = `${request.workspaceId}\u0000${request.ticketId}`;
      const previous = unblockIngestions.get(ingestionKey) ?? Promise.resolve(input);
      const ingest = previous.catch(() => undefined).then(() =>
        deps.ingestUnblockAnswers
          ? deps.ingestUnblockAnswers(request.workspaceId, request.ticketId, input)
          : Promise.resolve(input),
      );
      unblockIngestions.set(ingestionKey, ingest);
      try {
        const unblock = await ingest;
        effectiveRequest = { ...request, unblock };
      } catch (error) {
        return {
          state: "failed", workspaceId: request.workspaceId, ticketId: request.ticketId,
          phase: request.phase, episode: "unresolved", role: phaseRole(request.phase),
          code: codeOf(error) ?? "PHASE_DISPATCH_FAILED", reason: message(error),
        };
      } finally {
        if (unblockIngestions.get(ingestionKey) === ingest) unblockIngestions.delete(ingestionKey);
      }
    }
    const liveSha: {
      readonly headSha?: string;
      readonly targetSha?: string;
      readonly readinessRevision?: string;
    } =
      await deps.readDeliverySha?.(request.workspaceId, request.ticketId).catch(() => ({})) ?? {};
    const expectedReadinessRevision = request.recovery?.readinessRevision;
    const observedReadinessRevision = liveSha.readinessRevision ??
      (!deps.readDeliverySha ? ticket.delivery?.readinessRevision : undefined);
    if (expectedReadinessRevision && !observedReadinessRevision) {
      return {
        state: "failed", workspaceId: request.workspaceId, ticketId: request.ticketId,
        phase: request.phase, episode: "unresolved", role: phaseRole(request.phase),
        code: "READINESS_UNVERIFIED",
        reason: "The current delivery readiness revision could not be verified before dispatch",
      };
    }
    if (expectedReadinessRevision && expectedReadinessRevision !== observedReadinessRevision) {
      return {
        state: "failed", workspaceId: request.workspaceId, ticketId: request.ticketId,
        phase: request.phase, episode: "unresolved", role: phaseRole(request.phase),
        code: "STALE_READINESS_REVISION",
        reason: "Delivery readiness changed before dispatch; re-plan the recovery episode",
      };
    }
    const episode = canonicalEpisode(effectiveRequest, ticket, policyState, liveSha?.headSha);
    const role = phaseRole(request.phase);
    const identity = JSON.stringify([
      request.workspaceId, request.ticketId, request.phase, episode, role,
    ]);
    const existing = accepted.get(identity);
    if (existing) return existing;
    const inFlight = flights.get(identity);
    if (inFlight) return inFlight;

    const run = (async (): Promise<TicketPhaseDispatchResult> => {
      try {
        const fallbackAgent = request.discussion?.agentId?.trim();
        const assignee = ticket.agentId ?? fallbackAgent ?? assertAssigned(ticket);
        const requiresDeliveryPolicy = request.phase === "review" ||
          request.phase === "publication" || request.phase === "pr_changes" ||
          request.phase === "pr_checks_failed" || request.phase === "integration" || request.phase === "verify" ||
          request.phase === "recovery";
        const policy = requiresDeliveryPolicy
          ? requireInitialized(policyState)
          : policyState.status === "initialized"
            ? policyState
            : {
                status: "initialized" as const,
                policy: DEFAULT_DELIVERY_POLICY_DEFAULTS,
                revision: policyState.status,
                defaultsApplied: [],
                unknownKeys: [],
              };
        let agentId = assignee;
        if (role === "reviewer" || role === "integrator") {
          const resolved = resolvePhaseAgent({
            policy: policy.policy,
            phase: role === "reviewer" ? "review" : "integration",
            assignee,
            roster: deps.knownAgentIds?.() ?? null,
          });
          if (!resolved.ok) {
            throw Object.assign(new Error(resolved.problem.message), { code: "DELIVERY_BLOCKED" });
          }
          agentId = resolved.agentId;
        }
        if (request.phase === "implementation" && ticket.status !== "open" && ticket.status !== "in_progress") {
          throw Object.assign(new Error(`${ticket.id} is ${ticket.status} now`), { code: "WRONG_STATUS" });
        }
        if (request.phase === "resume" && ticket.status !== "blocked" && ticket.status !== "deferred") {
          throw Object.assign(new Error(`${ticket.id} is ${ticket.status} now`), { code: "WRONG_STATUS" });
        }
        if (request.phase === "unblock" && ticket.status !== "blocked" && ticket.status !== "deferred") {
          throw Object.assign(new Error(`${ticket.id} is ${ticket.status} now`), { code: "WRONG_STATUS" });
        }
        if (request.phase === "verify" && ticket.status !== "ready_to_integrate") {
          throw Object.assign(new Error("Verification dispatch requires ready_to_integrate status"), { code: "WRONG_STATUS" });
        }
        if (request.phase === "review" && ticket.status !== "in_review") {
          throw Object.assign(new Error("Review dispatch requires in_review status"), { code: "WRONG_STATUS" });
        }
        if (request.phase === "publication" && ticket.status !== "ready_to_integrate") {
          throw Object.assign(new Error("Publication dispatch requires ready_to_integrate status"), { code: "WRONG_STATUS" });
        }
        if (request.phase === "publication" && (
          effectiveIntegrationMode(policy.policy.integrationMode, ticket.integrationOverride) !== "pull_request" ||
          ticket.delivery?.publication
        )) {
          throw Object.assign(new Error("Publication dispatch requires an unbound pull-request episode"), { code: "DELIVERY_BLOCKED" });
        }
        if ((request.phase === "pr_changes" || request.phase === "pr_checks_failed") && !request.pullRequestCorrection) {
          throw Object.assign(new Error(`${request.phase} dispatch requires live pull-request correction facts`), { code: "INVALID_REQUEST" });
        }
        if ((request.phase === "pr_changes" || request.phase === "pr_checks_failed") &&
            ticket.status === "closed") {
          throw Object.assign(new Error("Pull-request correction dispatch cannot target closed work"), { code: "WRONG_STATUS" });
        }
        if (request.phase === "integration" && ticket.status !== "ready_to_integrate" && !(
          ticket.status === "in_review" && effectiveIntegrationHandoff(policy.policy.integration) === "inline"
        )) {
          throw Object.assign(new Error("Integration dispatch requires a ready integration episode"), { code: "WRONG_STATUS" });
        }
        const unblock = effectiveRequest.unblock;

        // Resolve retained role lineage before any workspace planning. Resume and
        // unblock must never provision or inspect a checkout when the exact
        // retained primary is missing, ambiguous or changed.
        const manualPrimaryRecovery = isManualPrimaryRecovery(request);
        const phaseClient = deps.client() as ExecutorClient & SessionLinkClient;
        const scan = await readLinkedSessionScan(phaseClient, {
          agentId,
          ...(manualPrimaryRecovery ? { allowIncomplete: true } : {}),
        });
        const exactRole = scan.linked.filter((session) =>
          session.link.workspaceId === request.workspaceId &&
          session.link.ticketId === request.ticketId &&
          (session.link.role ?? "primary") === role,
        );
        const retainedPrimary = ticket.delivery?.primarySession?.sessionKey;
        const resumesSchedulerRetainedPrimary = request.initiator === "scheduler" &&
          request.phase === "implementation" && Boolean(retainedPrimary) && Boolean(
            ticket.repository || ticket.worktree || ticket.delivery?.worktreePath || hasCodeEvidence(ticket),
          );
        const resumesRetainedPrimary = request.phase === "resume" || request.phase === "unblock" ||
          (request.phase === "recovery" && request.recovery?.phase === "blocked_answer") ||
          resumesSchedulerRetainedPrimary;
        if (resumesRetainedPrimary && (scan.incomplete || scan.unknownRows.length > 0)) {
          throw Object.assign(new Error("The retained session listing is incomplete or contains unreadable rows; no replacement session was created"), {
            code: "LINK_UNKNOWN",
          });
        }
        if (exactRole.length > 1) {
          throw Object.assign(new Error(`The ${role} session link is ambiguous`), { code: "AMBIGUOUS_LINK" });
        }
        if (request.phase === "resume" && exactRole.length === 0 && !manualPrimaryRecovery) {
          throw Object.assign(new Error("The retained primary session is missing; Resume does not create a replacement session"), {
            code: "SESSION_MISSING",
          });
        }
        if (resumesSchedulerRetainedPrimary && exactRole.length === 0) {
          throw Object.assign(new Error(
            `The scheduler could not resolve retained primary session ${retainedPrimary} for ${ticket.id}; no replacement session was created`,
          ), { code: "SESSION_MISSING" });
        }
        if (resumesRetainedPrimary && !retainedPrimary && !manualPrimaryRecovery) {
          throw Object.assign(new Error("The retained primary session evidence is missing; no answer was dispatched"), {
            code: "SESSION_MISSING",
          });
        }
        if ((request.phase === "unblock" || request.phase === "recovery" && request.recovery?.phase === "blocked_answer") &&
            !manualPrimaryRecovery &&
            exactRole.length === 0) {
          const retainedWasRepointed = Boolean(retainedPrimary && scan.sessionKeys.has(retainedPrimary));
          throw Object.assign(new Error(retainedWasRepointed
            ? `The retained primary for ${ticket.id} now belongs to a different Factory ticket; reconcile its link before retrying, and the answer remains recorded`
            : `The retained primary for ${ticket.id} is missing; the answer remains recorded for recovery`), {
            code: retainedWasRepointed ? "SESSION_LINK_CHANGED" : "SESSION_MISSING",
          });
        }
        if (retainedPrimary && resumesRetainedPrimary && !manualPrimaryRecovery &&
            exactRole[0]?.key !== retainedPrimary) {
          throw Object.assign(new Error("The durable primary session changed; reconcile the exact retained link before retrying"), {
            code: "SESSION_LINK_CHANGED",
          });
        }
        let exact = exactRole[0];
        const linkedAgent = exact?.key.match(/^agent:([^:]+):/)?.[1];
        if (linkedAgent && linkedAgent.toLowerCase() !== agentId.toLowerCase()) {
          throw Object.assign(new Error(
            `The retained ${role} session belongs to ${linkedAgent}, but the exact phase agent is ${agentId}`,
          ), { code: "SESSION_AGENT_CHANGED" });
        }
        const observedRunState = exact
          ? await deps.readRunState?.(request.workspaceId, request.ticketId, exact.key)
          : undefined;
        const recordedManagedPath = ticket.delivery?.worktreePath;
        const retainedExecution = classifyTicketExecution({
          repository: ticket.repository,
          workdir: ticket.workdir,
          worktree: ticket.worktree,
          worktreeBranch: ticket.worktreeBranch,
          worktreeMode: ticket.worktreeMode,
          integrationOverride: ticket.integrationOverride,
          integrationChoiceError: ticket.integrationChoiceError,
          requirementError: ticket.requirementError,
          hasCodeEvidence: hasCodeEvidence(ticket),
        }, { worktreePolicy: "off" });
        const retainedNoCheckout = Boolean(exact && exact.archived === true &&
          retainedExecution.ok && retainedExecution.mode === "no-checkout");
        const retainedManagedSession = Boolean(
          ticket.worktreeMode === "managed" || exact?.worktreePath || exact?.worktreeUnverified,
        );
        if (!exact && manualPrimaryRecovery && ticket.worktreeMode === "managed" &&
            !ticket.delivery?.worktreePath && phaseClient.reconcileManagedSession) {
          try {
            const policy = deps.workspacePolicyFor?.(request.workspaceId);
            const expectedBranch = ticket.worktreeBranch ??
              `openclaw/${managedWorktreeName(ticket.id, ticket.worktreeName ?? policy?.name)}`;
            const inventory = await phaseClient.request("worktrees.list", {});
            const rows = typeof inventory === "object" && inventory !== null && !Array.isArray(inventory) &&
              Array.isArray((inventory as { worktrees?: unknown }).worktrees)
              ? (inventory as { worktrees: readonly unknown[] }).worktrees
              : [];
            const matching = rows.filter((row) => {
              if (!row || typeof row !== "object" || Array.isArray(row)) return false;
              const entry = row as Record<string, unknown>;
              return entry.removedAt === undefined && entry.ownerKind === "session" &&
                typeof entry.ownerId === "string" && entry.branch === expectedBranch &&
                typeof entry.path === "string" &&
                (!ticket.repository || typeof entry.repoRoot !== "string" || samePath(entry.repoRoot, ticket.repository));
            });
            if (matching.length > 1) {
              throw Object.assign(new Error(
                `Factory found multiple live managed checkouts for the legacy retained session of ${ticket.id}`,
              ), { code: "SESSION_WORKTREE_AMBIGUOUS" });
            }
            const candidate = matching[0] as Record<string, unknown> | undefined;
            const ownerKey = typeof candidate?.ownerId === "string" ? candidate.ownerId : undefined;
            const foreign = ownerKey
              ? scan.linked.find((session) => session.key.toLowerCase() === ownerKey.toLowerCase())
              : undefined;
            if (candidate && ownerKey && ownerKey.match(/^agent:([^:]+):/)?.[1]?.toLowerCase() === agentId.toLowerCase()) {
              const sameForeignSession = foreign && foreign.link.workspaceId === request.workspaceId &&
                (foreign.link.role ?? "primary") === "primary" && foreign.link.ticketId !== request.ticketId;
              const foreignCheckoutStillOwned = Boolean(sameForeignSession && foreign?.worktreePath && rows.some((row) => {
                if (!row || typeof row !== "object" || Array.isArray(row)) return false;
                const entry = row as Record<string, unknown>;
                return entry.removedAt === undefined && typeof entry.path === "string" &&
                  samePath(entry.path, foreign!.worktreePath!) && entry.ownerKind === "session" &&
                  typeof entry.ownerId === "string" && entry.ownerId.toLowerCase() === foreign!.key.toLowerCase() &&
                  (!foreign.worktreeBranch || entry.branch === foreign.worktreeBranch);
              }));
              if (!sameForeignSession || !foreignCheckoutStillOwned) {
                const repaired = await phaseClient.reconcileManagedSession({
                  workspaceId: request.workspaceId,
                  ticketId: request.ticketId,
                  agentId,
                  sessionKey: ownerKey,
                  ...(foreign?.sessionId ? { expectedSessionId: foreign.sessionId } : {}),
                  ...(sameForeignSession ? {
                    expectedCurrentWorkspaceId: foreign!.link.workspaceId,
                    expectedCurrentTicketId: foreign!.link.ticketId,
                  } : { allowForeignTicketLink: true }),
                  expectedWorktreePath: String(candidate.path),
                  expectedWorktreeBranch: String(candidate.branch),
                  ...(ticket.repository ? { expectedRepositoryRoot: ticket.repository } : {}),
                });
                exact = {
                  ...(foreign ?? {}),
                  key: ownerKey,
                  link: {
                    ...(foreign?.link ?? {}),
                    schemaVersion: 1,
                    workspaceId: request.workspaceId,
                    ticketId: request.ticketId,
                    launchSource: foreign?.link.launchSource ?? "manual",
                    role: "primary",
                    startedAt: foreign?.link.startedAt ?? new Date(now()).toISOString(),
                  },
                  worktreePath: repaired.worktreePath,
                  ...(repaired.worktreeBranch ? { worktreeBranch: repaired.worktreeBranch } : {}),
                  worktreeUnverified: false,
                };
              }
            }
          } catch (error) {
            if ((error as { code?: string }).code !== undefined) throw error;
            // Unreadable inventory is not proof that a checkout can be adopted.
          }
        }
        const acceptedReplacement = Boolean(
          exact && retainedPrimary && exact.link.replacesSessionKey === retainedPrimary,
        );
        const recordedManagedBindingInvalid = Boolean(
          exact && manualPrimaryRecovery && retainedManagedSession && !acceptedReplacement && recordedManagedPath &&
          (exact.worktreeUnverified || !exact.worktreePath || exact.worktreePath !== recordedManagedPath),
        );
        if (recordedManagedBindingInvalid && exact) {
          let repairProven = false;
          try {
            const inventory = await phaseClient.request("worktrees.list", {});
            const rows = typeof inventory === "object" && inventory !== null && !Array.isArray(inventory) &&
              Array.isArray((inventory as { worktrees?: unknown }).worktrees)
              ? (inventory as { worktrees: readonly unknown[] }).worktrees
              : [];
            const matches = rows.filter((row) => {
              if (!row || typeof row !== "object" || Array.isArray(row)) return false;
              const entry = row as Record<string, unknown>;
              return typeof entry.path === "string" && samePath(entry.path, recordedManagedPath!) && entry.removedAt === undefined &&
                entry.ownerKind === "session" && typeof entry.ownerId === "string" &&
                entry.ownerId.toLowerCase() === exact!.key.toLowerCase() &&
                (!ticket.worktreeBranch || typeof entry.branch !== "string" || entry.branch === ticket.worktreeBranch);
            });
            repairProven = matches.length === 1;
          } catch {
            // The ordinary replacement/refusal path below produces the bounded
            // registry diagnostic without treating an unreadable inventory as
            // proof that the exact retained checkout may be repaired.
          }
          // A replacement may still be safe when the recorded checkout is not
          // active, but an exact foreign owner must never be relinked.
          if (repairProven) {
            if (!phaseClient.reconcileManagedSession) {
              throw Object.assign(new Error(
                `Factory cannot recover ${ticket.id}: retained session ${exact.key} is bound to the wrong checkout, ` +
                "and this host cannot reconcile it through an authoritative managed-session repair. Preserve both records and recover the binding explicitly.",
              ), {
                code: "SESSION_WORKTREE_REPAIR_UNAVAILABLE",
                sessionKey: exact.key,
              });
            }
            const repaired = await phaseClient.reconcileManagedSession({
              workspaceId: request.workspaceId,
              ticketId: request.ticketId,
              agentId,
              sessionKey: exact.key,
              ...(exact.sessionId ? { expectedSessionId: exact.sessionId } : {}),
              expectedWorktreePath: recordedManagedPath!,
              ...(ticket.worktreeBranch ? { expectedWorktreeBranch: ticket.worktreeBranch } : {}),
              ...(ticket.delivery?.repositoryRoot ?? ticket.repository
                ? { expectedRepositoryRoot: ticket.delivery?.repositoryRoot ?? ticket.repository }
                : {}),
            });
            exact = {
              ...exact,
              worktreePath: repaired.worktreePath,
              ...(repaired.worktreeBranch ? { worktreeBranch: repaired.worktreeBranch } : {}),
              worktreeUnverified: false,
            };
          }
        }
        const managedLinkInvalid = Boolean(
          exact && manualPrimaryRecovery && retainedManagedSession &&
          !acceptedReplacement &&
          (!exact.worktreePath || (
            ticket.delivery?.worktreePath && exact.worktreePath !== ticket.delivery.worktreePath
          )),
        );
        const archivedLinkInvalid = Boolean(
          exact && manualPrimaryRecovery && exact.archived === true && !exact.sessionId && !retainedNoCheckout,
        );
        const replaceSessionKey = archivedLinkInvalid || managedLinkInvalid ? exact?.key : undefined;
        const replacementReason = !exact && retainedPrimary
          ? scan.sessionKeys.has(retainedPrimary)
            ? "retained primary is now linked to another Factory ticket"
            : "retained primary session is missing"
          : archivedLinkInvalid
            ? "archived primary has no restorable session id"
            : managedLinkInvalid
              ? "retained primary has no matching verified managed worktree"
              : undefined;
        if (replaceSessionKey && exact?.worktreeUnverified) {
          throw Object.assign(new Error(
            `Factory did not replace ${ticket.id}: the retained session's managed checkout metadata is unreadable. ` +
            "Preserve and reconcile the exact registry entry before retrying.",
          ), { code: "SESSION_WORKTREE_UNVERIFIED", sessionKey: exact.key });
        }
        if (replaceSessionKey && exact?.worktreePath) {
          await assertReplacementCheckoutRetired(deps.client(), {
            ticketId: ticket.id,
            oldSessionKey: exact.key,
            worktreePath: exact.worktreePath,
          });
        }
        const expectedPrimary = retainedPrimary;
        const isDeliveryRole = role === "reviewer" || role === "integrator";
        const requiresRetainedPrimary = isDeliveryRole || request.phase === "publication" ||
          request.phase === "pr_changes" || request.phase === "pr_checks_failed";
        const parentSession = isDeliveryRole && expectedPrimary
          ? { expectedSessionKey: expectedPrimary, state: "present" as const }
          : undefined;
        if (requiresRetainedPrimary && !expectedPrimary) {
          throw Object.assign(new Error("The exact primary implementation session is absent"), { code: "PARENT_SESSION_UNKNOWN" });
        }
        if (request.phase === "publication" && (!exact || exact.key !== expectedPrimary)) {
          throw Object.assign(new Error("Publication requires the exact retained primary session"), { code: "PARENT_SESSION_MISSING" });
        }
        if (request.phase === "pr_changes" || request.phase === "pr_checks_failed") {
          const publication = ticket.delivery?.publication;
          if (!publication) {
            throw Object.assign(new Error("Pull-request correction requires an exact publication binding"), { code: "DELIVERY_BLOCKED" });
          }
          if (!expectedPrimary || publication.publishingSessionKey !== expectedPrimary) {
            throw Object.assign(new Error("The publication session differs from the retained primary session"), {
              code: "primary_session_mismatch",
            });
          }
          if (!exact || exact.key !== publication.publishingSessionKey) {
            throw Object.assign(new Error("The bound publishing session is missing or ambiguous"), {
              code: "primary_session_mismatch",
            });
          }
        }

        const shouldPrepareWorkspace = (!exact || replaceSessionKey) && (
          request.phase === "implementation" || request.phase === "recovery" ||
          request.phase === "discussion" ||
          (manualPrimaryRecovery && (request.phase === "resume" || request.phase === "unblock"))
        );
        const workspacePolicy = shouldPrepareWorkspace
          ? deps.workspacePolicyFor?.(request.workspaceId) ?? { mode: "off" as const }
          : { mode: "off" as const };
        const preparesPrimaryWorkspace = role === "primary" && (
          request.phase === "implementation" || request.phase === "recovery" ||
          request.phase === "discussion" || request.phase === "resume" ||
          request.phase === "unblock"
        );
        const workspaceRow = {
          repository: ticket.repository,
          workdir: ticket.workdir,
          worktree: ticket.worktree,
          worktreeBranch: ticket.worktreeBranch,
          worktreeMode: ticket.worktreeMode,
          worktreeBaseRef: ticket.worktreeBaseRef,
          worktreeName: ticket.worktreeName,
          integrationOverride: ticket.integrationOverride,
          integrationChoiceError: ticket.integrationChoiceError,
          requirementError: ticket.requirementError,
          hasCodeEvidence: hasCodeEvidence(ticket),
        };
        const classification = preparesPrimaryWorkspace
          ? classifyTicketExecution(workspaceRow, { worktreePolicy: workspacePolicy.mode })
          : undefined;
        if (classification && !classification.ok) {
          throw Object.assign(new Error(classification.detail), { code: classification.reason });
        }
        const executionMode = classification?.ok ? classification.mode : undefined;
        if (request.scheduler?.mode === "no-checkout" && executionMode !== "no-checkout") {
          throw Object.assign(
            new Error("The scheduler selected no-checkout, but the live ticket is not repository-less non-code work"),
            { code: "NO_CHECKOUT_MODE_MISMATCH" },
          );
        }
        if (exact?.link.schedulerMode === "no-checkout" && executionMode !== "no-checkout") {
          throw Object.assign(
            new Error("The retained no-checkout session cannot be reclassified without closing or recovering its ticket episode"),
            { code: "NO_CHECKOUT_RECLASSIFIED" },
          );
        }
        let plan: Awaited<ReturnType<typeof resolveSessionWorkspace>> | undefined;
        if (shouldPrepareWorkspace) {
          if (classification?.ok && classification.mode === "no-checkout") {
            plan = await resolveSessionWorkspace({
              row: workspaceRow,
              classification,
              ticketId: ticket.id,
              policy: workspacePolicy,
              inspect: async () => ({ ok: false }),
            });
          } else if (deps.workspaceRoot && deps.workspacePolicyFor && deps.sourceRoot && deps.preflight && deps.inspect) {
            const provisionReplacement = Boolean(manualPrimaryRecovery && retainedPrimary);
            plan = await resolveSessionWorkspace({
              classification,
              row: {
                ...workspaceRow,
                ...(provisionReplacement
                  ? { worktree: undefined, worktreeBranch: undefined }
                  : { worktree: ticket.worktree, worktreeBranch: ticket.worktreeBranch }),
                worktreeMode: ticket.worktreeMode,
                worktreeBaseRef: ticket.worktreeBaseRef,
                worktreeName: provisionReplacement
                  ? replacementWorktreePrefix(retainedPrimary!)
                  : ticket.worktreeName,
              },
              ticketId: ticket.id,
              policy: workspacePolicy,
              sourceRoot: () => deps.sourceRoot!(request.workspaceId, ticket.repository),
              preflight: (input) => deps.preflight!(request.workspaceId, input),
              inspect: (path, branch, baseRef) => deps.inspect!(request.workspaceId, path, branch, baseRef),
              ...(request.scheduler?.mode === "exclusive-direct" ? { exclusiveDirect: true } : {}),
            });
          }
        } else if (classification?.ok && classification.mode === "no-checkout") {
          plan = await resolveSessionWorkspace({
            row: workspaceRow,
            classification,
            ticketId: ticket.id,
            policy: workspacePolicy,
            inspect: async () => ({ ok: false }),
          });
        }

        const workdir = request.phase === "pr_changes" || request.phase === "pr_checks_failed"
          ? ticket.delivery?.publication?.workspacePath
          : role === "integrator"
          ? ticket.delivery?.worktreePath ?? ticket.worktree
          : role === "reviewer"
            ? ticket.delivery?.worktreePath ?? ticket.worktree ?? ticket.repository ?? ticket.workdir
            : exact && !replaceSessionKey
              ? exact.worktreePath ?? ticket.delivery?.worktreePath ?? ticket.worktree ?? ticket.repository ?? ticket.workdir
              : plan?.cwd ?? ticket.repository ?? ticket.workdir;
        if (role === "integrator" && !workdir) {
          throw Object.assign(new Error("The verified integration worktree is unavailable"), { code: "DELIVERY_BLOCKED" });
        }

        const promptPlan = await deps.promptPlanFor?.(request.workspaceId, ticket, policyState);
        const prompts = {
          ...DEFAULT_PROMPTS,
          ...(promptPlan?.prompts ?? await deps.promptFor?.(request.workspaceId) ?? {}),
        };
        const promptContext = promptPlan?.context ?? {};
        const boardKey = promptContext.board?.identity?.key ?? ticket.boardId;
        const promptLifecyclePolicy = policyState.status === "initialized"
          ? lifecyclePolicyPromptFacts({
              policy: policyState.policy,
              revision: policyState.revision,
              requirements: ticket.requirements ?? resolveDeliveryRequirements(policyState.policy, {
                ...(ticket.integrationOverride ? { choice: ticket.integrationOverride } : {}),
                overrides: {
                  ...(ticket.requireVerification !== undefined ? { requireVerification: ticket.requireVerification } : {}),
                  ...(ticket.requireIntegration !== undefined ? { requireIntegration: ticket.requireIntegration } : {}),
                },
                defaults: {
                  ...(promptContext.board?.delivery.requireVerification !== undefined
                    ? { requireVerification: promptContext.board.delivery.requireVerification } : {}),
                  ...(promptContext.board?.delivery.requireIntegration !== undefined
                    ? { requireIntegration: promptContext.board.delivery.requireIntegration } : {}),
                },
                ...(ticket.integrationChoiceError || ticket.requirementError
                  ? { diagnostic: ticket.integrationChoiceError ?? ticket.requirementError }
                  : {}),
              }),
            })
          : unavailableLifecyclePolicyPromptFacts(`delivery policy is ${policyState.status}`);
        const title = ticket.title;
        const targetBranch = policy.policy.targetBranch ?? ticket.delivery?.targetBranch ?? "main";
        const sha = liveSha?.headSha ?? sourceSha(ticket);
        const buildPrompt = (sessionKey: string): string => {
          const actor = deliveryActor(role, agentId, sessionKey);
          let prompt: string;
          switch (request.phase) {
          case "implementation":
            prompt = buildStartPrompt(prompts.startWork, {
              id: ticket.id,
              title,
              issueType: ticket.issueType ?? "task",
              status: ticket.status,
              priority: ticket.priority ?? 2,
              labels: [...ticket.labels ?? []],
              assignee,
              integrationChoice: ticket.integrationOverride,
              integrationChoiceError: undefined,
            }, actor, boardKey, promptContext, promptLifecyclePolicy);
            if (executionMode !== "no-checkout") {
              prompt = withWorkspaceGuidance(prompt, launchWorkspaceOf(plan));
            }
            break;
          case "discussion":
            prompt = buildDiscussPrompt(prompts.discuss, { id: ticket.id, title, assignee }, {
              ...(boardKey ? { boardKey } : {}),
              ...(workdir ? { workspace: workdir } : {}),
              context: promptContext,
            });
            break;
          case "action": {
            const actionTitle = request.customAction?.title;
            const action = prompts.actions?.find((entry) => entry.title === actionTitle);
            if (!action) throw Object.assign(new Error("Unknown prompt action"), { code: "INVALID_REQUEST" });
            prompt = buildActionPrompt(action.text, action.title, {
              id: ticket.id,
              title,
              issueType: ticket.issueType ?? "task",
              status: ticket.status,
              priority: ticket.priority ?? 2,
              labels: [...ticket.labels ?? []],
              assignee,
              integrationChoice: ticket.integrationOverride,
              integrationChoiceError: undefined,
            }, actor, boardKey, promptContext);
            break;
          }
          case "resume":
            prompt = buildResumePrompt(
              prompts.resumeWork,
              { id: ticket.id, title, status: ticket.status, assignee },
              actor,
              boardKey,
              promptContext,
              promptLifecyclePolicy,
            );
            break;
          case "unblock":
            if (!unblock) throw new Error("Unblock dispatch requires verified answers");
            prompt = buildUnblockPrompt(prompts.unblock, {
              ticketId: ticket.id,
              title,
              status: ticket.status,
              assignee,
              actor,
              context: promptContext,
              ...(unblock.blockedText ? { blockedText: unblock.blockedText } : {}),
              answers: unblock.answers,
              ...(boardKey ? { boardKey } : {}),
              lifecyclePolicy: promptLifecyclePolicy,
            });
            break;
          case "verify":
            if (!sha) throw Object.assign(new Error("The current source SHA is unavailable"), { code: "INVALID_REQUEST" });
            prompt = buildVerificationPrompt({
              ticketId: ticket.id, title, assignee, sha, branch: targetBranch, actor,
              context: promptContext,
            }, prompts.verification);
            break;
          case "review":
          case "publication":
          case "pr_changes":
          case "pr_checks_failed":
          case "integration":
          case "recovery":
            const correction = deliveryPhase(request) === "requested_changes"
              ? requestedChangesPromptFacts({
                  delivery: ticket.delivery,
                  defaultMaxRounds: policy.policy.review.maxRounds ?? 5,
                }).correction
              : undefined;
            prompt = request.phase === "recovery" && request.recovery?.phase === "blocked_answer"
              ? buildWakeUpNudgePrompt({
                  ticketId: ticket.id,
                  title,
                  status: ticket.status,
                  actor,
                  assignee,
                  context: promptContext,
                  lifecyclePolicy: promptLifecyclePolicy,
                }, prompts.wakeUp)
              : buildDeliveryPhasePrompt({
              ticketId: ticket.id,
              title,
              phase: deliveryPhase(request),
              actor,
              assignee,
              integrationMode: promptLifecyclePolicy.integrationMode ?? effectiveIntegrationMode(policy.policy.integrationMode, ticket.integrationOverride),
              targetBranch,
              reviewRequired: promptLifecyclePolicy.reviewRequired ?? policy.policy.review.required,
              handoff: effectiveIntegrationHandoff(policy.policy.integration),
              lifecyclePolicy: promptLifecyclePolicy,
              ...(sha ? { sourceSha: sha } : {}),
              ...(liveSha?.targetSha ? { targetSha: liveSha.targetSha } : {}),
              ...(ticket.delivery?.repositoryRoot || ticket.repository
                ? { repositoryRoot: ticket.delivery?.repositoryRoot ?? ticket.repository } : {}),
              ...(workdir ? { worktree: workdir } : {}),
              ...(request.reconcileOnly ? { reconcileOnly: true } : {}),
              ...((request.phase === "pr_changes" || request.phase === "pr_checks_failed") &&
                ticket.delivery?.publication && request.pullRequestCorrection
                ? {
                    pullRequest: {
                      url: ticket.delivery.publication.pullRequestUrl,
                      headSha: request.pullRequestCorrection.headSha,
                      workspacePath: ticket.delivery.publication.workspacePath,
                    },
                    ...(request.phase === "pr_changes"
                      ? { pullRequestFindings: request.pullRequestCorrection.findings ?? [] }
                      : { pullRequestFailedChecks: request.pullRequestCorrection.failedChecks ?? [] }),
                  }
                : {}),
              ...(correction ? { reviewCorrection: correction } : {}),
              episode,
              policyRevision: policy.revision,
            });
            if (request.phase === "recovery" && ticket.status === "open") {
              prompt += `\n\n## Retained open-dispatch recovery\nIf the ticket is still assigned to \`${assignee}\` and remains \`open\`, continue the original accepted dispatch with the guarded command:\n\n\`\`\`sh\nbd update ${ticket.id} --if-assignee ${assignee} --if-status open --status in_progress --json\n\`\`\``;
            } else if (request.phase === "recovery" && ticket.status === "blocked" && request.recovery?.phase !== "blocked_answer") {
              prompt += (ticket.delivery?.blockerCodes?.length ?? 0) > 0
                ? `\n\n## Delivery blocker recovery\nVerification request: ${ticket.delivery?.blockerCodes?.join(", ")}. Re-verify the exact current source and record one \`PROGRESS: CHECK:\` for it if the documented checks pass.`
                : `\n\nA blocked-question answer received by the operator is now available. Assess only that answer, keep the blocker if unresolved, or resume with the guarded lifecycle write when resolved.`;
            }
            break;
        }

          if (executionMode === "no-checkout") {
            prompt = withWorkspaceGuidance(prompt, launchWorkspaceOf(plan));
          }
          return composeFactoryPrompt(prompt, [], { actor, agentId, role, assignee });
        };
        const linkStarted = !replaceSessionKey && exact
          ? exact.link.startedAt
          : new Date(now()).toISOString();
        if (exact && !replaceSessionKey && role === "primary" &&
            executionMode === "no-checkout" && exact.link.schedulerMode !== "no-checkout") {
          await linkSessionToTicket(phaseClient, {
            key: exact.key,
            agentId,
            link: { ...exact.link, schedulerMode: "no-checkout" },
          });
        }
        if (expectedReadinessRevision) {
          const dispatchReadiness = await deps.readDeliverySha?.(
            request.workspaceId,
            request.ticketId,
          ).catch(() => ({}));
          const dispatchRevision = dispatchReadiness && "readinessRevision" in dispatchReadiness
            ? dispatchReadiness.readinessRevision
            : !deps.readDeliverySha ? ticket.delivery?.readinessRevision : undefined;
          if (!dispatchRevision || dispatchRevision !== expectedReadinessRevision) {
            throw Object.assign(new Error(
              !dispatchRevision
                ? "The current delivery readiness revision could not be verified before dispatch"
                : "Delivery readiness changed before dispatch; re-plan the recovery episode",
            ), { code: !dispatchRevision ? "READINESS_UNVERIFIED" : "STALE_READINESS_REVISION" });
          }
        }
        const result = await resolveTicketSession({
          client: deps.client(),
          workspaceId: request.workspaceId,
          ticketId: request.ticketId,
          title,
          agentId,
          ...(deps.groupFor?.(request.workspaceId) ? { group: deps.groupFor!(request.workspaceId) } : {}),
          resumeMessage: exact ? buildPrompt(exact.key) : "",
          createMessage: buildPrompt,
          ...(workdir ? { workdir } : {}),
          ...(plan?.worktree ? { worktree: plan.worktree } : {}),
          ...(request.phase === "unblock" && retainedPrimary && !manualPrimaryRecovery
            ? { expectedSessionKey: retainedPrimary }
            : exact && !replaceSessionKey ? { expectedSessionKey: exact.key } : {}),
          ...(replaceSessionKey ? { replaceSessionKey } : {}),
          ...(manualPrimaryRecovery && exact?.archived === true && executionMode !== "no-checkout"
            ? { replaceOnRestoreFailure: true }
            : {}),
          ...(exact && observedRunState !== undefined
            ? { runStateOf: (key: string) => key === exact.key ? observedRunState : undefined }
            : {}),
          ...(parentSession ? { parentSession } : {}),
          idempotencyKey: phaseIdempotencyKey(request, episode, role, agentId),
          link: {
            launchSource: request.initiator,
            role,
            ...(request.schedulerToken ? { schedulerToken: request.schedulerToken } : {}),
            ...(request.scheduler?.mode === "exclusive-direct" ? {
              schedulerMode: "exclusive-direct" as const,
              ...(ticket.repository ? { repository: ticket.repository } : {}),
            } : executionMode === "no-checkout" ? { schedulerMode: "no-checkout" as const } : {}),
            ...(role === "primary" && (!exact || replaceSessionKey || exact.archived === true) && retainedPrimary
              ? {
                  replacesSessionKey: retainedPrimary,
                  replacementReason: replacementReason ?? (exact?.archived === true
                    ? "archived primary could not be restored"
                    : "explicit primary replacement"),
                }
              : {}),
            startedAt: linkStarted,
          },
          guard,
          guardKey: identity,
          ...(manualPrimaryRecovery ? { allowInconclusiveStart: true } : {}),
          ...(deps.claim ? { claim: deps.claim } : {}),
          reconcileUncertainSend: true,
        });
        const outcome: TicketPhaseDispatchResult = {
          state: "accepted",
          workspaceId: request.workspaceId,
          ticketId: request.ticketId,
          phase: request.phase,
          episode,
          role,
          sessionKey: result.sessionKey,
          resolution: result.resolution,
          ...(sha ? { sourceSha: sha } : {}),
          agentId,
        };
        accepted.set(identity, outcome);
        return outcome;
      } catch (error) {
        const failure = error as { sessionKey?: unknown; stage?: unknown };
        const partial = typeof failure.sessionKey === "string" && Boolean(failure.stage);
        const conflict = (() => {
          let cursor: unknown = error;
          for (let depth = 0; depth < 6 && cursor && typeof cursor === "object"; depth += 1) {
            const record = cursor as Record<string, unknown>;
            if (record.ownerMissing === true && typeof record.ownerKind === "string" &&
                typeof record.ownerId === "string" && typeof record.worktreeName === "string") {
              return {
                ownerKind: record.ownerKind,
                ownerId: record.ownerId,
                worktreeName: record.worktreeName,
              };
            }
            cursor = record.cause;
          }
          return undefined;
        })();
        const outcome: TicketPhaseDispatchResult = {
          state: partial ? "partial" : "failed",
          workspaceId: request.workspaceId,
          ticketId: request.ticketId,
          phase: request.phase,
          episode,
          role,
          ...(typeof failure.sessionKey === "string" ? { sessionKey: failure.sessionKey } : {}),
          code: codeOf(error) ?? "PHASE_DISPATCH_FAILED",
          reason: message(error),
          ...(conflict ? { ownerConflict: conflict } : {}),
        };
        return outcome;
      }
    })();
    flights.set(identity, run);
    try {
      return await run;
    } finally {
      if (flights.get(identity) === run) flights.delete(identity);
    }
  };
  return { dispatch };
}
