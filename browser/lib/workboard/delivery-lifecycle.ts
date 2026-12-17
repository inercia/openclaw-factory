import type { ViewerDeliveryPolicyState } from "../factory/types.ts";
import type { FactoryCard, FactoryStatus } from "./types.ts";

export type DeliveryCapabilities = {
  readonly requestReview: boolean;
  readonly reviewDecision: boolean;
  readonly reviewAgent: boolean;
  readonly integration: boolean;
  readonly evidence: boolean;
};

/** One recovery action advertised by the delivery readiness projection. */
export type DeliveryRecoveryActionView = {
  readonly id: string;
  readonly effect: "prompt" | "read" | "navigate" | "operator";
  readonly label: string;
  readonly description: string;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly target?: "session" | "source" | "settings" | "dependency" | "ticket";
};

/** One readiness blocker with the actions that can resolve it. */
export type DeliveryBlockerView = {
  readonly code: string;
  readonly severity: "action_required" | "operator_required" | "informational";
  readonly message: string;
  readonly actions: readonly DeliveryRecoveryActionView[];
};

/** The lifecycle phase a readiness read belongs to. */
export type DeliveryReadinessRead =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly detail: string }
  | { readonly status: "ready"; readonly read?: DeliveryReadStatus };

export type DeliveryReadStatus = {
  readonly requirements?: {
    readonly integration: boolean;
    readonly verification: boolean;
    readonly review: boolean;
    readonly diagnostic?: string;
  };
  readonly headSha?: string;
  readonly targetSha?: string;
  /** Recorded integration for the current evidence, when the read carries it. */
  readonly integration?: {
    readonly mode: "direct_merge" | "pull_request" | "agent_assisted";
    readonly state: "pending" | "integrated" | "failed";
    readonly sourceSha: string;
    readonly resultingSha?: string;
    readonly targetBranch: string;
  };
  readonly check?: { readonly sha: string; readonly result: "OK" | "FAILED" };
  readonly review?: { readonly sha: string; readonly result: "OK" | "FAILED" };
  /** Newest record for a different commit, when the current commit has none. */
  readonly staleCheck?: { readonly sha: string; readonly result: "OK" | "FAILED" };
  readonly staleReview?: { readonly sha: string; readonly result: "OK" | "FAILED" };
  readonly blockers: readonly string[];
  /** Structured counterparts of `blockers`, including their safe actions. */
  readonly blockerDetails?: readonly DeliveryBlockerView[];
};

/**
 * Human reasons for a blocked delivery read. Structured blocker copy names the
 * exact blocker; the raw codes are only a fallback for an older projection.
 */
export function deliveryBlockMessages(readStatus?: DeliveryReadStatus): string[] {
  const messages = (readStatus?.blockerDetails ?? [])
    .map((detail) => detail.message.trim())
    .filter(Boolean);
  if (messages.length) return messages;
  return (readStatus?.blockers ?? [])
    .map((code) => code.replaceAll("_", " "))
    .filter(Boolean);
}

/** Whether delivery information belongs in a ticket's detail lifecycle. */
export function shouldShowDeliveryEvidence(card: FactoryCard): boolean {
  const evidence = card.metadata?.delivery;
  return (card.status !== "open" && card.status !== "deferred") ||
    (evidence !== undefined && evidence.status !== "absent");
}

function validEvidence(card: FactoryCard) {
  const delivery = card.metadata?.delivery;
  return delivery?.status === "valid" ? delivery : undefined;
}

function effectiveIntegrationMode(card: FactoryCard, policy: ViewerDeliveryPolicyState | undefined) {
  const choice = card.metadata?.tickets?.integrationChoice;
  if (choice === "merge") return "direct_merge";
  if (choice === "pull_request") return "pull_request";
  if (choice === "none") return "none";
  return policy?.policy?.integrationMode;
}

/** Why a manual move cannot cross a delivery lifecycle boundary. */
export function deliveryTransitionBlockReason(
  card: FactoryCard,
  target: FactoryStatus,
  policy: ViewerDeliveryPolicyState | undefined,
  capabilities?: DeliveryCapabilities,
  readStatus?: DeliveryReadStatus,
): string | null {
  if (target !== "in_review" && target !== "ready_to_integrate") {
    return null;
  }
  if (policy?.status !== "initialized" || !policy.policy) {
    return `Delivery policy is ${policy?.status ?? "unavailable"}`;
  }
  if (card.metadata?.tickets?.integrationChoiceError) {
    return card.metadata.tickets.integrationChoiceError;
  }
  if (readStatus?.requirements?.diagnostic) return readStatus.requirements.diagnostic;
  if (readStatus?.requirements?.integration === false ||
      (effectiveIntegrationMode(card, policy) === "none" && target === "ready_to_integrate")) {
    return "No integration phase is configured for this ticket";
  }
  if (target === "ready_to_integrate" && policy.policy.integration.handoff === "inline") {
    return "Inline handoff dispatches a dedicated integrator without a ready-to-integrate wait";
  }
  if (readStatus) {
    // Blockers are the precise reason the backend will refuse; a missing SHA is
    // only the fallback when the read reports none at all (for example the
    // `source_unverified` projection, which has no source commit to name yet).
    const blockers = readStatus.blockers ?? [];
    if (blockers.length) {
      const messages = deliveryBlockMessages(readStatus);
      return messages.join(" · ");
    }
    if (!readStatus.headSha) return "Current implementation SHA is unavailable";
    if (target === "in_review" && !policy.policy.review.required) return "Review is disabled by the store policy";
    if (target === "ready_to_integrate" && policy.policy.review.required && readStatus.review?.result !== "OK") {
      return "An OK review for the current implementation is required";
    }
    return null;
  }
  if (target === "in_review") {
    if (!policy.policy.review.required) return "Review is disabled by the store policy";
    if (!card.agentId) return "An assignee is required for review";
    return null;
  }
  if (target === "ready_to_integrate" && policy.policy.review.required) {
    if (card.status !== "in_review") return "Review handoff must start from in review";
  }
  return null;
}

export function canRecordHumanReview(
  card: FactoryCard,
  policy: ViewerDeliveryPolicyState | undefined,
  capabilities?: DeliveryCapabilities,
): string | null {
  if (card.status !== "in_review") return "The ticket is not in review";
  if (!capabilities?.reviewDecision) return "Review decisions are unavailable on this host";
  if (policy?.status !== "initialized" || !policy.policy?.review.required) {
    return "Review is not initialized or required";
  }
  return null;
}

export function canIntegrateDelivery(
  card: FactoryCard,
  policy: ViewerDeliveryPolicyState | undefined,
  capabilities?: DeliveryCapabilities,
  readStatus?: DeliveryReadStatus,
): string | null {
  if (effectiveIntegrationMode(card, policy) === "none") return "No integration is configured for this ticket";
  if (card.status !== "ready_to_integrate") return "The ticket is not ready to integrate";
  if (!capabilities?.integration) return "Verified integration is unavailable on this host";
  if (!readStatus && !evidenceHasVerifiedChecks(card)) return "An OK CHECK record is required";
  return deliveryTransitionBlockReason(card, "ready_to_integrate", policy, capabilities, readStatus);
}

/**
 * The operator-facing explanation of a blocked integration. Copy is referenced
 * by catalog key so the viewer localizes it; policy/host text stays as the
 * fallback because it is already produced by the store contract.
 */
export type DeliveryIntegrationExplanation = {
  readonly blocked: boolean;
  readonly nothingToIntegrate: boolean;
  /**
   * Stable classification of the block. `source_provenance` means the only
   * missing fact is which checkout holds the work, so an operator may prove a
   * source explicitly; every other block is a hard policy, status or evidence
   * refusal and must stay disabled.
   */
  readonly kind: DeliveryIntegrationBlockKind;
  readonly reason?: {
    readonly key: string;
    readonly params?: Readonly<Record<string, string>>;
  };
  readonly fallback?: string;
};

export type DeliveryIntegrationBlockKind = "none" | "source_provenance" | "hard";

/**
 * The backend refuses to read delivery state when the ticket's primary session
 * has no verified worktree. The refusal names the missing provenance, not a
 * policy or evidence problem, and the operator may still select a verified
 * source explicitly.
 */
export const NO_VERIFIED_WORKTREE_REASON =
  "The primary implementation session has no verified worktree";

export function isSourceProvenanceBlock(reason: string | null | undefined): boolean {
  return Boolean(reason && reason.includes(NO_VERIFIED_WORKTREE_REASON));
}

function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/**
 * The source is already contained in the target. Readiness reports that as the
 * informational nothing_to_integrate blocker for equal tips and for a source
 * with no commits ahead (a strict ancestor after the target advanced); the tip
 * comparison stays as a fallback for older reads that carry no blocker codes.
 */
export function isNothingToIntegrate(readStatus?: DeliveryReadStatus): boolean {
  if (!readStatus) return false;
  if ((readStatus.blockers ?? []).includes("nothing_to_integrate")) return true;
  if (!readStatus.headSha || !readStatus.targetSha) return false;
  return readStatus.headSha.toLowerCase() === readStatus.targetSha.toLowerCase();
}

/** Why the source is already in the target, when that is demonstrable. */
export type DeliveryLanding = {
  readonly landed: boolean;
  readonly sourceSha?: string;
  readonly targetBranch?: string;
  readonly basis?: "recorded" | "same_tip" | "readiness";
};

function sameSha(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && left.toLowerCase() === right.toLowerCase());
}

/**
 * Whether the current source is demonstrably already contained in the plan's
 * target. Only fresh readiness (ancestry/equal tips) or recorded integration
 * evidence proves it; a loading, failed or absent read never does.
 */
export function deliveryLanding(
  card: FactoryCard,
  policy: ViewerDeliveryPolicyState | undefined,
  readStatus?: DeliveryReadStatus,
): DeliveryLanding {
  const evidence = validEvidence(card);
  const targetBranch = policy?.policy?.targetBranch ?? evidence?.targetBranch;
  const sourceSha = readStatus?.headSha ?? evidence?.implementationSha;
  if (!sourceSha || !targetBranch) return { landed: false };
  const recorded = readStatus?.integration ?? evidence?.integration;
  if (
    recorded &&
    recorded.state === "integrated" &&
    sameSha(recorded.sourceSha, sourceSha) &&
    recorded.targetBranch === targetBranch
  ) {
    return { landed: true, sourceSha, targetBranch, basis: "recorded" };
  }
  if (!readStatus) return { landed: false };
  if (sameSha(readStatus.headSha, readStatus.targetSha)) {
    return { landed: true, sourceSha, targetBranch, basis: "same_tip" };
  }
  if ((readStatus.blockers ?? []).includes("nothing_to_integrate")) {
    return { landed: true, sourceSha, targetBranch, basis: "readiness" };
  }
  return { landed: false };
}

/** One localized explanation of an unavailable close, with a raw fallback. */
export type DeliveryCloseBlock = {
  readonly key?: string;
  readonly params?: Readonly<Record<string, string>>;
  readonly fallback?: string;
};

/**
 * Why an already-landed ticket cannot close yet: the remaining readiness
 * blockers (the no-op itself excluded) and the integration evidence the close
 * guard needs. null means the existing guarded close may run.
 */
export function landedCloseBlock(input: {
  readonly card: FactoryCard;
  readonly policy?: ViewerDeliveryPolicyState;
  readonly readStatus?: DeliveryReadStatus;
}): DeliveryCloseBlock | null {
  const read = input.readStatus;
  if (!read) return null;
  const blockers = (read.blockers ?? []).filter((code) => code !== "nothing_to_integrate");
  if (blockers.length) {
    const details = (read.blockerDetails ?? []).filter((detail) => blockers.includes(detail.code));
    const messages = details.map((detail) => detail.message.trim()).filter(Boolean);
    return {
      fallback: (messages.length ? messages : blockers.map((code) => code.replaceAll("_", " "))).join(" · "),
    };
  }
  const source = shortSha(read.headSha ?? "");
  const target = input.policy?.policy?.targetBranch ?? validEvidence(input.card)?.targetBranch ?? "";
  if (read.requirements?.verification !== false) {
    if (read.staleCheck) {
      return {
        key: "factory.deliveryStaleCheck",
        params: { record: shortSha(read.staleCheck.sha), source },
      };
    }
    if (!read.check) {
      return { key: "factory.deliveryMissingCheck", params: { source } };
    }
    if (read.check.result !== "OK") {
      return { key: "factory.deliveryFailedCheck", params: { source } };
    }
  }
  if (read.requirements?.review ?? input.policy?.policy?.review.required === true) {
    if (read.staleReview) {
      return {
        key: "factory.deliveryStaleReview",
        params: { record: shortSha(read.staleReview.sha), source },
      };
    }
    if (!read.review) return { key: "factory.deliveryMissingReview", params: { source } };
    if (read.review.result !== "OK") return { key: "factory.deliveryFailedReview", params: { source } };
  }
  const recorded = read.integration ?? validEvidence(input.card)?.integration;
  if (
    !recorded ||
    recorded.state !== "integrated" ||
    !sameSha(recorded.sourceSha, read.headSha) ||
    (target && recorded.targetBranch !== target)
  ) {
    return { key: "factory.deliveryLandedUnrecorded", params: { source, target } };
  }
  return null;
}

export function explainIntegrationBlock(input: {
  readonly card: FactoryCard;
  readonly policy?: ViewerDeliveryPolicyState;
  readonly capabilities?: DeliveryCapabilities;
  readonly readStatus?: DeliveryReadStatus;
  /** Fresh block text (for example from the integration preview) when the
   *  delivery read itself refused, so classification never re-derives it. */
  readonly blockReason?: string | null;
}): DeliveryIntegrationExplanation {
  const { card, policy, capabilities, readStatus } = input;
  const blockedReason = input.blockReason?.trim()
    ? input.blockReason
    : canIntegrateDelivery(card, policy, capabilities, readStatus);
  const nothingToIntegrate = isNothingToIntegrate(readStatus);
  const kind: DeliveryIntegrationBlockKind = !blockedReason
    ? "none"
    : isSourceProvenanceBlock(blockedReason) ? "source_provenance" : "hard";
  const source = readStatus?.headSha ? shortSha(readStatus.headSha) : undefined;
  if (kind === "source_provenance") {
    return {
      blocked: true,
      nothingToIntegrate,
      kind,
      reason: { key: "factory.deliverySourceProvenanceBlocked" },
      fallback: blockedReason!,
    };
  }
  if (blockedReason && readStatus) {
    const requireReview = policy?.policy?.review.required === true;
    const requireVerification = readStatus.requirements?.verification !== false;
    const staleCheck = readStatus.staleCheck;
    if (requireVerification && staleCheck) {
      return {
        blocked: true,
        nothingToIntegrate,
        kind,
        reason: {
          key: "factory.deliveryStaleCheck",
          params: { record: shortSha(staleCheck.sha), source: source ?? "" },
        },
        fallback: blockedReason,
      };
    }
    if (requireVerification && !readStatus.check) {
      return {
        blocked: true,
        nothingToIntegrate,
        kind,
        reason: { key: "factory.deliveryMissingCheck", params: { source: source ?? "" } },
        fallback: blockedReason,
      };
    }
    if (requireVerification && readStatus.check?.result !== "OK") {
      return {
        blocked: true,
        nothingToIntegrate,
        kind,
        reason: { key: "factory.deliveryFailedCheck", params: { source: source ?? "" } },
        fallback: blockedReason,
      };
    }
    if (requireReview) {
      const staleReview = readStatus.staleReview;
      if (staleReview) {
        return {
          blocked: true,
          nothingToIntegrate,
          kind,
          reason: {
            key: "factory.deliveryStaleReview",
            params: { record: shortSha(staleReview.sha), source: source ?? "" },
          },
          fallback: blockedReason,
        };
      }
      if (!readStatus.review) {
        return {
          blocked: true,
          nothingToIntegrate,
          kind,
          reason: { key: "factory.deliveryMissingReview", params: { source: source ?? "" } },
          fallback: blockedReason,
        };
      }
      if (readStatus.review.result !== "OK") {
        return {
          blocked: true,
          nothingToIntegrate,
          kind,
          reason: { key: "factory.deliveryFailedReview", params: { source: source ?? "" } },
          fallback: blockedReason,
        };
      }
    }
  }
  return {
    blocked: Boolean(blockedReason),
    nothingToIntegrate,
    kind,
    ...(blockedReason ? { fallback: blockedReason } : {}),
  };
}

function evidenceHasVerifiedChecks(card: FactoryCard): boolean {
  const delivery = validEvidence(card);
  return Boolean(
    delivery?.checks?.length &&
    delivery.checks.every((check) => check.status === "passed" || check.status === "skipped"),
  );
}

/** Read-only status/evidence disagreements caused by native `bd` moves. */
export function deliveryStatusDriftReason(
  card: FactoryCard,
  policy: ViewerDeliveryPolicyState | undefined,
): string | null {
  const delivery = card.metadata?.delivery;
  if ((card.status === "in_review" || card.status === "ready_to_integrate") &&
      delivery?.status !== undefined &&
      delivery.status !== "absent" &&
      delivery.status !== "valid") {
    return `Ticket is ${card.status.replaceAll("_", " ")} but delivery evidence is ${delivery?.status ?? "unavailable"}; rebuild it explicitly`;
  }
  if (card.status === "closed" && card.metadata?.tickets?.repository && delivery) {
    if (delivery.status !== "valid") return "Closed code work has invalid delivery evidence";
    if (delivery.implementationSha &&
        (!delivery.integration ||
         delivery.integration.state !== "integrated" ||
         delivery.integration.sourceSha !== delivery.implementationSha)) {
      return "Closed code work has no verified integration for its current SHA";
    }
  }
  return null;
}

/** Present failure details and the state of the active integration attempt. */
export function integrationFailure(status: import("../factory/types.ts").ViewerDeliveryStatus | undefined) {
  const integration = status?.integration;
  if (integration?.state !== "failed") return undefined;
  return {
    code: integration.failureCode,
    message: integration.failure,
    paths: integration.conflictPaths ?? [],
    recovery: integration.recovery,
  };
}
