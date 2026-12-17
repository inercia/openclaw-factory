/** Bounded recovery for terminal Factory runs failed by a transient provider. */

import type { PassCard } from "../../shared/scheduler-pass.ts";
import type { SessionLinkIndex } from "../../shared/scheduler-discovery.ts";
import type { LinkedSession, LinkedRunOutcome } from "../../shared/session-link.ts";
import { buildMarkdownPrompt } from "../../shared/prompt-markdown.ts";
import { deliveryActor } from "../../shared/delivery-actors.ts";
import { blockedTicketGuidance } from "../../shared/blocked-ticket-guidance.ts";
import { composeFactoryPrompt } from "../../shared/prompt-catalog.ts";
import { classifyTicketExecution, hasTicketCodeEvidence } from "../../shared/ticket-execution-mode.ts";

/** Intentional defaults, kept separate from ordinary delivery-nudge timing. */
export const PROVIDER_RECOVERY_RETRY_DELAYS_MS = [
  60_000,
  2 * 60_000,
  5 * 60_000,
  15 * 60_000,
  30 * 60_000,
  60 * 60_000,
] as const;
export const PROVIDER_RECOVERY_MAX_ATTEMPTS = 12;
const PROVIDER_RECOVERY_JITTER_RATIO = 0.1;

export type ProviderFailureClass =
  | "provider_overload"
  | "provider_response_failure"
  | "transient_server_error"
  | "retryable_rate_limit"
  | "transport_failure"
  | "transient_timeout";

export interface ProviderRecoveryRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly ticketRevision: string;
  readonly sessionKey: string;
  readonly role: "primary" | "reviewer" | "integrator";
  readonly runId: string;
  readonly failureClass: ProviderFailureClass;
  readonly recovery: "replay" | "reconcile";
  readonly observedAt: string;
  readonly nextRetryAt: string;
  readonly accepted: readonly { readonly id: string; readonly sentAt: string }[];
  readonly escalatedAt?: string;
  readonly conflicts: number;
}

export type ProviderRecoveryPlan =
  | {
      readonly action: "provider_retry";
      readonly ticketId: string;
      readonly sessionKey: string;
      readonly agentId: string;
      readonly role: ProviderRecoveryRecord["role"];
      readonly recordId: string;
      readonly runId: string;
      readonly episode: string;
      readonly recovery: ProviderRecoveryRecord["recovery"];
      readonly attempt: number;
      readonly ticketRevision: string;
      readonly message: string;
      readonly reason: string;
    }
  | {
      readonly action: "provider_escalate";
      readonly ticketId: string;
      readonly recordId: string;
      readonly role: ProviderRecoveryRecord["role"];
      readonly reason: string;
    }
  | {
      readonly action: "pending";
      readonly ticketId: string;
      readonly reason: string;
      readonly providerFailure?: boolean;
      /** Internal durable discovery receipt; callers omit it from status. */
      readonly record?: ProviderRecoveryRecord;
    };

export interface ClassifiedProviderFailure {
  readonly code: ProviderFailureClass;
  readonly recovery: ProviderRecoveryRecord["recovery"];
  readonly reason: string;
}

const PERMANENT_FAILURE = /auth(?:entication)?|unauthori[sz]ed|invalid[_ -]?(?:api[_ -]?key|request|conversation)|billing|payment required|insufficient[_ -]?(?:quota|credit)|quota (?:exceeded|exhausted)|model(?:[_ -]not[_ -]found| is (?:not found|unavailable))|unknown model|context[_ -]?(?:overflow|length)|too many tokens|request[_ -]?(?:too large|size)|conversation state|approval (?:denied|rejected)|auth-revoked|superseded|cancelled|canceled|aborted by (?:user|operator)/iu;
const OVERLOAD = /\boverloaded?\b|resource exhausted|temporarily busy/iu;
const SERVER_ERROR = /\bserver[_ -]?error\b|service unavailable|bad gateway|gateway timeout|internal server error|\b50[0-4]\b/iu;
const RATE_LIMIT = /\brate[_ -]?limit(?:ed)?\b|\b429\b|too many requests/iu;
const RATE_RETRYABLE = /retry|temporar|try again|reset|after|backoff/iu;
const RESPONSE_FAILURE = /output[-_ ]?rejected|response[-_ ]?(?:schema|format|validation)|malformed (?:provider )?response|invalid (?:provider )?(?:response|json|schema)|tool[-_ ]?call (?:arguments?|schema)|your request couldn't be completed/iu;
const TRANSPORT = /transport|network|socket|connection (?:reset|refused|closed|dropped)|econn(?:reset|refused)|enet(?:unreach|down)|eai_again|fetch failed|tls|stream (?:closed|interrupted)/iu;
const TIMEOUT = /timeout|timed? out/iu;

function errorText(outcome: LinkedRunOutcome): string {
  return typeof outcome.error === "string" ? outcome.error : "";
}

/**
 * Confirm retryability from terminal runtime metadata. Human-readable failure
 * text is only a secondary discriminator for provider outcomes that OpenClaw
 * already marked terminal; it is never an inactivity signal.
 */
export function classifyProviderFailure(outcome: LinkedRunOutcome | undefined): ClassifiedProviderFailure | undefined {
  if (!outcome || (outcome.status !== "error" && outcome.status !== "timeout")) return undefined;
  if (outcome.stopReason && /^(?:stop|rpc|user|restart|aborted|superseded|auth-revoked)$/u.test(outcome.stopReason)) return undefined;
  if (outcome.livenessState === "blocked") return undefined;
  const raw = errorText(outcome);
  if (PERMANENT_FAILURE.test(raw)) return undefined;
  let code: ProviderFailureClass | undefined;
  if (RESPONSE_FAILURE.test(raw)) code = "provider_response_failure";
  else if (OVERLOAD.test(raw)) code = "provider_overload";
  else if (SERVER_ERROR.test(raw)) code = "transient_server_error";
  else if (RATE_LIMIT.test(raw) && RATE_RETRYABLE.test(raw)) code = "retryable_rate_limit";
  else if (TRANSPORT.test(raw)) code = "transport_failure";
  else if (outcome.status === "timeout" && (outcome.timeoutPhase !== undefined || TIMEOUT.test(raw))) code = "transient_timeout";
  if (!code) return undefined;
  // Only an explicit `providerStarted: false` proves the attempt completed no
  // model work. Missing state and any post-start failure must reconcile first.
  const recovery = code === "provider_response_failure" || outcome.providerStarted !== false
    ? "reconcile"
    : "replay";
  return {
    code,
    recovery,
    reason: recovery === "replay"
      ? `${code} before provider progress`
      : `${code} after provider progress or with uncertain effects`,
  };
}

export function providerRecoveryRecordId(input: {
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly sessionKey: string;
  readonly runId: string;
}): string {
  return [input.workspaceId, input.ticketId, input.sessionKey, input.runId].join("#");
}

function finiteTime(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function hash32(value: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16_777_619);
  }
  return hash >>> 0;
}

export function providerRetryDelayMs(attempt: number, episode: string): number {
  const index = Math.max(0, Math.floor(attempt));
  const base = PROVIDER_RECOVERY_RETRY_DELAYS_MS[
    Math.min(index, PROVIDER_RECOVERY_RETRY_DELAYS_MS.length - 1)
  ];
  const jitterWindow = base * PROVIDER_RECOVERY_JITTER_RATIO;
  const fraction = hash32(`${episode}:${index}`) / 0xffff_ffff;
  return Math.max(1, Math.floor(base - jitterWindow + fraction * jitterWindow * 2));
}

function sessionAgentId(session: LinkedSession): string | undefined {
  return session.key.match(/^agent:([^:]+):/u)?.[1];
}

function promptFor(input: {
  readonly card: PassCard;
  readonly session: LinkedSession;
  readonly failure: ClassifiedProviderFailure;
  readonly attempt: number;
}): string {
  const reconcile = input.failure.recovery === "reconcile";
  const role = input.session.link.role ?? "primary";
  const agentId = sessionAgentId(input.session) ?? "unknown";
  const actor = deliveryActor(role, agentId, input.session.key);
  const execution = classifyTicketExecution({
    repository: input.card.repository,
    worktree: input.card.worktree,
    worktreeBranch: input.card.worktreeBranch,
    worktreeMode: input.card.worktreeMode,
    integrationOverride: input.card.integrationOverride,
    integrationChoiceError: input.card.integrationChoiceError,
    requirementError: input.card.requirementError,
    hasCodeEvidence: hasTicketCodeEvidence(input.card.delivery),
    workdir: input.card.workdir,
  }, { worktreePolicy: "off" });
  const noCheckout = execution.ok && execution.mode === "no-checkout";
  const prompt = buildMarkdownPrompt({
    title: `Provider failure recovery for ticket ${input.card.id}: ${input.card.title}`,
    sections: [
      {
        heading: "Context",
        lines: [
          `The retained ${input.session.link.role ?? "primary"} session terminated with a retryable runtime failure (${input.failure.code}).`,
          `Recovery mode: \`${input.failure.recovery}\` (attempt ${input.attempt}/${PROVIDER_RECOVERY_MAX_ATTEMPTS}).`,
        ],
      },
      {
        heading: "Objective",
        lines: [reconcile
          ? "Reconcile the interrupted turn and any possible completed tool effects before continuing."
          : "Continue the original Factory assignment from the retained session; runtime metadata confirms the provider had not started."],
      },
      {
        heading: "Steps",
        lines: [
          `1. Re-read ticket \`${input.card.id}\`, its live revision, the session link and current run state.`,
          "2. Stop if the ticket is closed, reassigned, superseded, or this run is active/has been replaced.",
          ...(reconcile
            ? [
                noCheckout
                  ? "3. Inspect the transcript and tracker state for every possible side effect; never repeat an unverified write or inspect or edit a repository."
                  : "3. Inspect the transcript and repository/tracker state for every possible side effect; never repeat an unverified write.",
                "4. Continue only work still proven outstanding.",
              ]
            : ["3. Re-enter the pending Factory work in this same session without creating a replacement session.", "4. Preserve guarded ticket ownership and all delivery-policy requirements."]),
        ],
      },
      {
        heading: "Constraints",
        lines: [
          "- Never replay after uncertain tool activity or duplicate commits, comments, publications, reviews, or other effects.",
          "- Never create a replacement ticket session while this retained link remains authoritative.",
          "- Do not expose provider payloads or credentials in comments or diagnostics.",
          ...(noCheckout
            ? [
                "- This retained session is no-checkout non-code work: do not edit a repository or create commits, branches, pull requests, or worktrees.",
                "- If code changes become necessary, post `PROGRESS: BLOCKED:` plus `QUESTION:` and ask to close this non-code ticket and file a code ticket.",
              ]
            : []),
        ],
      },
    ],
  });
  return composeFactoryPrompt(prompt, [
    { id: "blocked-ticket-procedure", text: blockedTicketGuidance(input.card.id, actor) },
  ], {
    actor,
    assignee: input.card.agentId ?? "",
    role,
    agentId,
  });
}

/** Plan provider recovery independently of ordinary nudge timing and budgets. */
export function planProviderRecovery(input: {
  readonly workspaceId: string;
  readonly cards: readonly PassCard[];
  readonly links: SessionLinkIndex;
  readonly records: ReadonlyMap<string, ProviderRecoveryRecord>;
  readonly authority: boolean;
  readonly now: number;
}): ProviderRecoveryPlan[] {
  const plans: ProviderRecoveryPlan[] = [];
  for (const card of input.cards) {
    if (!["open", "in_progress", "in_review", "ready_to_integrate", "blocked"].includes(card.status)) {
      continue;
    }
    const sessions = [...input.links.values()].filter((session) =>
      session.link.workspaceId === input.workspaceId && session.link.ticketId === card.id &&
      session.archived !== true && session.lastRun?.runId,
    );
    for (const session of sessions) {
      const outcome = session.lastRun!;
      const failure = classifyProviderFailure(outcome);
      if (!failure) continue;
      if (!card.agentId || !card.revision) {
        plans.push({
          action: "pending",
          ticketId: card.id,
          providerFailure: true,
          reason: "provider recovery requires a current assignee and ticket revision",
        });
        continue;
      }
      const role = session.link.role ?? "primary";
      const agentId = sessionAgentId(session) ?? (role === "primary" ? card.agentId : undefined);
      if (!agentId) {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, reason: "retained session agent could not be resolved" });
        continue;
      }
      if (agentId !== card.agentId && role === "primary") {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, reason: "retained primary session belongs to another agent" });
        continue;
      }
      if (session.hasActiveRun === true || session.status === "queued" || session.status === "running") {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, reason: "session run state is active; the terminal failure was superseded" });
        continue;
      }
      const id = providerRecoveryRecordId({
        workspaceId: input.workspaceId,
        ticketId: card.id,
        sessionKey: session.key,
        runId: outcome.runId,
      });
      const previous = input.records.get(id);
      const observedAt = previous?.observedAt ?? new Date(finiteTime(outcome.endedAt) ?? input.now).toISOString();
      const nextRetryAt = previous?.nextRetryAt ?? new Date(
        (finiteTime(observedAt) ?? input.now) + providerRetryDelayMs(0, id),
      ).toISOString();
      const base: ProviderRecoveryRecord = previous ?? {
        id,
        workspaceId: input.workspaceId,
        ticketId: card.id,
        ticketRevision: card.revision,
        sessionKey: session.key,
        role,
        runId: outcome.runId,
        failureClass: failure.code,
        recovery: failure.recovery,
        observedAt,
        nextRetryAt,
        accepted: [],
        conflicts: 0,
      };
      if (base.ticketRevision !== card.revision) {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, record: base, reason: "ticket revision changed; the provider failure episode is stale" });
        continue;
      }
      if (base.escalatedAt) {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, record: base, reason: "provider recovery episode exhausted; operator action is required" });
        continue;
      }
      const nextAt = finiteTime(base.nextRetryAt) ?? input.now;
      const attempts = base.accepted.length + base.conflicts;
      if (attempts >= PROVIDER_RECOVERY_MAX_ATTEMPTS) {
        if (input.now < nextAt) {
          plans.push({ action: "pending", ticketId: card.id, providerFailure: true, record: base, reason: "waiting after the final provider retry before escalation" });
          continue;
        }
        plans.push({
          action: "provider_escalate",
          ticketId: card.id,
          recordId: id,
          role,
          reason: `provider recovery exhausted ${attempts} bounded attempts for ${failure.code}`,
        });
        continue;
      }
      if (input.now < nextAt) {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, record: base, reason: "waiting for the next provider-recovery backoff" });
        continue;
      }
      if (!input.authority) {
        plans.push({ action: "pending", ticketId: card.id, providerFailure: true, record: base, reason: "supported host send/write capability is unavailable" });
        continue;
      }
      plans.push({
        action: "provider_retry",
        ticketId: card.id,
        sessionKey: session.key,
        agentId,
        role,
        recordId: id,
        runId: outcome.runId,
        episode: id,
        recovery: failure.recovery,
        attempt: attempts + 1,
        ticketRevision: card.revision,
        message: promptFor({ card, session, failure, attempt: attempts + 1 }),
        reason: failure.reason,
      });
    }
  }
  return plans;
}

export function newProviderRecoveryRecord(
  plan: Extract<ProviderRecoveryPlan, { action: "provider_retry" }>,
  failureClass: ProviderFailureClass,
  now: number,
): ProviderRecoveryRecord {
  return {
    id: plan.recordId,
    workspaceId: plan.recordId.split("#")[0] ?? "",
    ticketId: plan.ticketId,
    ticketRevision: plan.ticketRevision,
    sessionKey: plan.sessionKey,
    role: plan.role,
    runId: plan.runId,
    failureClass,
    recovery: plan.recovery,
    observedAt: new Date(now).toISOString(),
    nextRetryAt: new Date(now + providerRetryDelayMs(plan.attempt - 1, plan.recordId)).toISOString(),
    accepted: [],
    conflicts: 0,
  };
}

export function recordAcceptedProviderRetry(
  record: ProviderRecoveryRecord,
  receipt: { readonly id: string; readonly sentAt: string },
  now: number,
): ProviderRecoveryRecord {
  if (record.accepted.some((entry) => entry.id === receipt.id)) return record;
  const accepted = [...record.accepted, receipt].slice(-PROVIDER_RECOVERY_MAX_ATTEMPTS);
  return {
    ...record,
    accepted,
    nextRetryAt: new Date(now + providerRetryDelayMs(accepted.length + record.conflicts, record.id)).toISOString(),
  };
}
