/**
 * Central delivery lifecycle transition decisions.
 *
 * Pure: nothing here reads or writes a store. Plugin write paths (the gateway
 * status write) and agent guidance share these rules so closure, review and
 * integration handoff are decided in one place against the store policy and the
 * per-ticket evidence (docs/reference/delivery-sessions.md).
 *
 * Boundary: native `bd close` and `bd update --status` remain externally
 * callable. These decisions bind plugin paths and agents that follow the
 * guidance; they are not a server-side hook and do not stop arbitrary CLI use.
 */

import { createHash } from "node:crypto";

import type { DeliveryReadiness } from "./delivery-record-state.ts";
import {
  evaluateDeliveryCompletion,
  type DeliveryCompletionKind,
  type DeliveryEvidence,
  type DeliveryEvidenceState,
} from "./delivery-evidence.ts";
import {
  resolveDeliveryRequirements,
  type DeliveryRequirements,
  type DeliveryIntegrationChoice,
  type DeliveryPolicyState,
} from "./delivery-policy.ts";

/** Statuses whose entry is governed by the delivery policy. */
export const DELIVERY_GOVERNED_STATUSES = [
  "in_review",
  "ready_to_integrate",
  "closed",
] as const;

export type DeliveryGovernedStatus = (typeof DELIVERY_GOVERNED_STATUSES)[number];

export function isDeliveryGovernedStatus(value: string): value is DeliveryGovernedStatus {
  return (DELIVERY_GOVERNED_STATUSES as readonly string[]).includes(value);
}

export type DeliveryTransitionCode =
  | "allowed"
  | "policy_unavailable"
  | "evidence_unavailable"
  | "evidence_stale"
  | "policy_stale"
  | "not_ready"
  | "review_not_required"
  | "no_automatic_reopen";

export type DeliveryTransitionDecision =
  | { readonly allowed: true; readonly to: string; readonly blockers: readonly [] }
  | {
      readonly allowed: false;
      readonly code: Exclude<DeliveryTransitionCode, "allowed">;
      readonly blockers: readonly string[];
      /** Human-readable explanation; says what to do, never "retry". */
      readonly message: string;
    };

export interface DeliveryTransitionInput {
  readonly policyState: DeliveryPolicyState;
  readonly evidenceState: DeliveryEvidenceState;
  /** Fresh comment/Git readiness for this ticket when host verification is available. */
  readonly readiness?: DeliveryReadiness;
  /** Observed current status. */
  readonly from: string;
  /** Requested status. */
  readonly to: string;
  /** Epics and containers close on their children alone. */
  readonly isContainer: boolean;
  readonly openChildren: number;
  /** Evidence revision the caller rendered from; stale values are refused. */
  readonly expectedEvidenceRevision?: string;
  /** Policy revision the caller rendered from; stale values are refused. */
  readonly expectedPolicyRevision?: string;
  /** Leaf-ticket metadata intent; containers ignore it. */
  readonly integrationChoice?: DeliveryIntegrationChoice;
  readonly integrationChoiceDiagnostic?: string;
  /** Work a `none` closure would lose; host callers list commits and files. */
  readonly noneLostItems?: readonly string[];
  readonly requirements?: DeliveryRequirements;
  readonly completionRationale?: string;
  readonly taskVerification?: boolean;
}

/**
 * Stable revision of one ticket's delivery evidence. `absent` stands for no
 * evidence yet, so a first handoff can still be guarded.
 */
export function deliveryEvidenceRevision(state: DeliveryEvidenceState): string {
  if (state.status === "absent") return "absent";
  const raw = state.raw ?? {};
  return createHash("sha256").update(stableStringify(raw)).digest("hex").slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Work kind. A ticket with a recorded implementation SHA is code even when it
 * also carries non-code evidence, so a rationale can never replace a merge.
 */
export function deliveryWorkKind(
  isContainer: boolean,
  evidence: DeliveryEvidence | undefined,
  integrationMode?: string,
): DeliveryCompletionKind {
  if (isContainer) return "container";
  if (integrationMode === "none") return "non_code";
  if (evidence?.nonCode && !evidence.implementation) return "non_code";
  return "code";
}

const INTEGRATION_BLOCKER = /^(integration_|pull_request_)/;

function blocked(
  code: Exclude<DeliveryTransitionCode, "allowed">,
  blockers: readonly string[],
  message: string,
): DeliveryTransitionDecision {
  return { allowed: false, code, blockers, message };
}

/** Handoff blockers: everything except what only integration can supply. */
function handoffBlockers(
  input: DeliveryTransitionInput,
  evidence: DeliveryEvidence | undefined,
  kind: DeliveryCompletionKind,
): readonly string[] {
  const decision = evaluateDeliveryCompletion({
    policyState: input.policyState,
    kind,
    openChildren: input.openChildren,
    ...(evidence ? { evidence } : {}),
    ...(input.readiness ? { readiness: input.readiness } : {}),
    ...(input.requirements ? { requirements: input.requirements } : {}),
  });
  return decision.blockers.filter((blocker) => !INTEGRATION_BLOCKER.test(blocker));
}

export function decideDeliveryTransition(input: DeliveryTransitionInput): DeliveryTransitionDecision {
  const { policyState, evidenceState } = input;

  if (input.from === "closed" && input.to !== "closed") {
    return blocked(
      "no_automatic_reopen",
      [],
      "A closed ticket is never reopened by a delivery transition; reopen it explicitly.",
    );
  }

  // Moving back to implementation is always safe: requested changes and failed
  // integration both return here, and neither closes anything.
  if (input.to === "in_progress" || input.to === "open") {
    return { allowed: true, to: input.to, blockers: [] };
  }
  if (!isDeliveryGovernedStatus(input.to)) {
    return { allowed: true, to: input.to, blockers: [] };
  }

  if (policyState.status !== "initialized") {
    return blocked(
      "policy_unavailable",
      [`delivery_policy_${policyState.status}`],
      `The store delivery policy is ${policyState.status}; set it up or repair it explicitly before ${input.to}.`,
    );
  }
  if (
    input.expectedPolicyRevision !== undefined &&
    input.expectedPolicyRevision !== policyState.revision
  ) {
    return blocked(
      "policy_stale",
      ["policy_revision_changed"],
      "The delivery policy changed after you read it. Re-read the policy and the ticket, then decide again; do not resend the same request.",
    );
  }

  if (!input.readiness && (evidenceState.status === "invalid" || evidenceState.status === "unsupported_version")) {
    return blocked(
      "evidence_unavailable",
      [`delivery_evidence_${evidenceState.status}`],
      `The ticket delivery evidence is ${evidenceState.status}; repair it before ${input.to}.`,
    );
  }
  const evidenceRevision = deliveryEvidenceRevision(evidenceState);
  if (
    input.expectedEvidenceRevision !== undefined &&
    input.expectedEvidenceRevision !== evidenceRevision
  ) {
    return blocked(
      "evidence_stale",
      ["evidence_revision_changed"],
      "The delivery evidence changed after you read it. Re-read the ticket and evidence, then decide again; do not resend the same request.",
    );
  }

  const evidence = evidenceState.status === "valid" ? evidenceState.evidence : undefined;
  const policy = policyState.policy;
  const requirements = input.requirements ?? resolveDeliveryRequirements(policy, {
    ...(input.integrationChoice ? { choice: input.integrationChoice } : {}),
    ...(input.integrationChoiceDiagnostic ? { diagnostic: input.integrationChoiceDiagnostic } : {}),
  });
  if (!input.isContainer && requirements.diagnostic) {
    return blocked("not_ready", ["invalid_delivery_requirements"], requirements.diagnostic);
  }
  const effectiveMode = requirements.mode;
  const kind = deliveryWorkKind(input.isContainer, evidence, effectiveMode);

  if (input.to === "closed") {
    if (kind === "non_code" && effectiveMode === "none" && input.noneLostItems?.length) {
      return blocked(
        "not_ready",
        ["none_would_lose_work"],
        `factory.integration=none would lose work: ${input.noneLostItems.join(", ")}`,
      );
    }
    if (kind === "non_code" && !requirements.integration && input.requirements) {
      const completionRationale = input.completionRationale?.trim() || evidence?.nonCode?.rationale;
      const taskVerification = input.taskVerification || evidence?.nonCode?.verification;
      if (!completionRationale && !taskVerification) {
        return blocked(
          "not_ready",
          [requirements.verification ? "task_verification_missing" : "completion_rationale_missing"],
          requirements.verification
            ? "Record successful task-result verification or a completion rationale."
            : "Provide a completion rationale or successful task-result verification.",
        );
      }
      return { allowed: true, to: "closed", blockers: [] };
    }
    const decision = evaluateDeliveryCompletion({
      policyState,
      kind,
      openChildren: input.openChildren,
      ...(evidence ? { evidence } : {}),
      ...(input.readiness ? { readiness: input.readiness } : {}),
    ...(input.requirements ? { requirements: input.requirements } : {}),
    });
    if (!decision.ready) {
      return blocked(
        "not_ready",
        decision.blockers,
        `Closure requires verified delivery: ${decision.blockers.join(", ")}. A commit, review, push, PR or ended session is not completion.`,
      );
    }
    if (kind === "code" && policy.integration.handoff === "inline") {
      const allowedFrom = policy.review.required ? "in_review" : "in_progress";
      // A ticket that was already staged before the policy change remains valid.
      if (input.from !== allowedFrom && input.from !== "ready_to_integrate") {
        return blocked(
          "not_ready",
          ["inline_integration_wrong_phase"],
          policy.review.required
            ? "Inline integration with required review closes from approved in_review (or a pre-existing ready_to_integrate ticket)."
            : "Inline integration without review closes from in_progress (or a pre-existing ready_to_integrate ticket).",
        );
      }
    }
    return { allowed: true, to: "closed", blockers: [] };
  }

  if (input.isContainer) {
    return blocked(
      "not_ready",
      ["container_has_no_handoff"],
      "A container closes when its children are closed; it has no review or integration handoff.",
    );
  }

  if (kind === "non_code" && input.to === "ready_to_integrate") {
    return blocked(
      "not_ready",
      ["integration_not_required"],
      "factory.integration=none has no integration phase; close it as non-code work.",
    );
  }
  if (input.to === "ready_to_integrate" && policy.integration.handoff === "inline") {
    return blocked(
      "not_ready",
      ["inline_handoff_has_no_wait"],
      "Inline handoff has no ready_to_integrate wait; a dedicated integrator session performs integration from the current phase.",
    );
  }

  if (input.to === "in_review") {
    if (!requirements.integration || (kind === "non_code" && effectiveMode === "none" && !evidence?.implementation)) {
      return blocked(
        "review_not_required",
        ["review_not_required"],
        "A no-integration ticket without changes does not require a review handoff.",
      );
    }
    if (!policy.review.required) {
      return blocked(
        "review_not_required",
        ["review_not_required"],
        "Review is disabled in the store policy; hand off to ready_to_integrate instead.",
      );
    }
    const blockers = handoffBlockers(input, evidence, kind).filter(
      (blocker) => !blocker.startsWith("review_") && !blocker.startsWith("reviewer_"),
    );
    if (requirements.verification && !input.readiness && kind === "code" && evidence?.implementation) {
      if (evidence.implementation.checks.length === 0) blockers.push("implementation_checks_missing");
    }
    if (blockers.length > 0) {
      return blocked("not_ready", blockers, `Handoff to review needs recorded evidence: ${blockers.join(", ")}.`);
    }
    return { allowed: true, to: "in_review", blockers: [] };
  }

  // ready_to_integrate: review (when required) must approve the current SHA.
  const blockers = [...handoffBlockers(input, evidence, kind)];
  if (requirements.verification && !input.readiness && kind === "code" && evidence?.implementation && evidence.implementation.checks.length === 0) {
    blockers.push("implementation_checks_missing");
  }
  if (blockers.length > 0) {
    return blocked("not_ready", blockers, `Not ready to integrate: ${blockers.join(", ")}.`);
  }
  return { allowed: true, to: "ready_to_integrate", blockers: [] };
}

/** Effects of a policy change on pending work, for docs and the UI to share. */
export const POLICY_CHANGE_EFFECTS = [
  "Pending tickets are not reclassified; the next transition reads the current policy.",
  "Tickets already in ready_to_integrate remain valid and integrable after switching handoff modes; the waiting column is only presentation.",
  "A ticket already in in_review stays there; if review is now disabled it may move to ready_to_integrate.",
  "Approval recorded for another SHA, mode or target no longer authorizes ready_to_integrate or closure.",
  "Changing target_branch or integration_mode invalidates earlier integration evidence until re-verified.",
  "Closed tickets are never reopened automatically.",
] as const;
