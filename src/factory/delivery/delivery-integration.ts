/**
 * Guarded direct-merge and pull-request delivery adapters.
 *
 * This module owns effect ordering and evidence, not repository transport. A
 * host adapter exposes explicit preflight, reconciliation and effect methods;
 * tests replace it with disposable repositories or fakes. A process-local
 * lock serializes attempts by canonical repository identity and target branch.
 * It coordinates plugin callers in this process, but cannot fence unrelated git
 * or GitHub writers, so every revalidation and expected-ref guard remains
 * necessary.
 */

import {
  evaluateDeliveryCompletion,
  type DeliveryEvidence,
  type DeliveryIntegrationEvidence,
  type DeliveryMergeFailureCode,
  type DeliveryPullRequestEvidence,
} from "./delivery-evidence.ts";
import type { DeliveryPolicy, DeliveryPolicyState } from "./delivery-policy.ts";
import type { DeliveryReadiness } from "./delivery-record-state.ts";

export interface DeliveryIntegrationPreflight {
  readonly repositoryId: string;
  readonly sourceSha: string;
  readonly sourceBranch?: string;
  readonly targetBranch: string;
  readonly targetSha: string;
  readonly worktreePath: string;
  readonly worktreeClean: boolean;
  readonly implementationAlreadyPresent: boolean;
}

export interface DeliveryPullRequestView extends DeliveryPullRequestEvidence {
  readonly headSha?: string;
}

export interface DeliveryIntegrationHost {
  inspect(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
  }): Promise<DeliveryIntegrationPreflight>;
  /** Verifies local target ancestry or authoritative remote integration. */
  reconcile(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
  }): Promise<DeliveryIntegrationHostResult>;
  directMerge(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
  }): Promise<DeliveryIntegrationHostResult>;
  publishPullRequest(input: {
    readonly evidence: DeliveryEvidence;
    readonly policy: DeliveryPolicy;
    readonly preflight: DeliveryIntegrationPreflight;
    readonly title: string;
    readonly body: string;
  }): Promise<DeliveryIntegrationHostResult>;
}

export type DeliveryIntegrationHostResult =
  | {
      readonly state: "integrated";
      readonly resultingSha: string;
      readonly pullRequest?: DeliveryPullRequestView;
    }
  | {
      readonly state: "pending";
      readonly pullRequest: DeliveryPullRequestView;
    }
  | {
      readonly state: "failed";
      readonly failure: string;
      readonly failureCode?: DeliveryMergeFailureCode;
      readonly conflictPaths?: readonly string[];
      readonly pullRequest?: DeliveryPullRequestView;
    };

export interface DeliveryIntegrationObservation {
  readonly status: string;
  readonly assignee: string;
  readonly policyState: DeliveryPolicyState;
  readonly evidence: DeliveryEvidence;
  readonly readiness?: DeliveryReadiness;
}

export interface DeliveryIntegrationInput {
  readonly expectedPolicyRevision: string;
  readonly expectedEvidenceRevision: string;
  readonly title: string;
  readonly body: string;
  readonly authorized: boolean;
  /** Reconcile an already-landed result and never start a merge or publication. */
  readonly reconcileOnly?: boolean;
  /** Stable status and assignee are checked by the caller's guarded write too. */
  readonly observation: DeliveryIntegrationObservation;
  /** Called after the repository/target lock is acquired. It must verify revisions. */
  readonly refreshObservation?: () => Promise<DeliveryIntegrationObservation>;
}

export interface DeliveryIntegrationPreview {
  readonly implementationAlreadyPresent: boolean;
  readonly blockReason?: string;
  readonly preflight?: DeliveryIntegrationPreflight;
}

export type DeliveryIntegrationResult =
  | {
      readonly ok: true;
      readonly state: "pending" | "integrated";
      readonly evidence: DeliveryEvidence;
      readonly duplicate: boolean;
    }
  | {
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly evidence?: DeliveryEvidence;
    };

function failure(
  code: string,
  message: string,
  evidence?: DeliveryEvidence,
): DeliveryIntegrationResult {
  return { ok: false, code, message, ...(evidence ? { evidence } : {}) };
}

function sameSha(left: string | undefined, right: string | undefined): boolean {
  return Boolean(left && right && left.toLowerCase() === right.toLowerCase());
}

/** Compatibility for direct coordinator callers that predate comment records. */
function legacyReadiness(evidence: DeliveryEvidence): DeliveryReadiness | undefined {
  const implementation = evidence.implementation;
  if (!implementation) return undefined;
  const check = implementation.checks.length > 0 && implementation.checks.every(
    (entry) => entry.status === "passed",
  );
  return {
    headSha: implementation.headSha,
    worktreeClean: true,
    repositoryId: evidence.repository.id,
    repositoryRoot: evidence.repository.root ?? "",
    worktreePath: evidence.worktree?.path ?? "",
    sourceBranch: evidence.worktree?.branch ?? "",
    targetBranch: evidence.target.branch,
    targetSha: evidence.target.expectedBaseSha ?? "",
    check: {
      sha: implementation.headSha,
      result: check ? "OK" : "FAILED",
      text: "Legacy delivery evidence",
      commentId: "legacy:openclawDelivery",
      createdAt: "",
    },
    ...(evidence.review?.status === "approved" && evidence.review.reviewedSha
      ? {
          review: {
            sha: evidence.review.reviewedSha,
            result: "OK" as const,
            text: "Legacy delivery evidence",
            commentId: "legacy:openclawDelivery",
            createdAt: "",
          },
        }
      : {}),
    diagnostics: [],
    reviewRound: 1,
    rejectedReviews: [],
    blockers: check ? [] : ["check_failed"],
    legacy: true,
  };
}

function failedEvidence(
  evidence: DeliveryEvidence,
  policy: DeliveryPolicy,
  message: string,
  sourceShaInput?: string,
  pullRequest?: DeliveryPullRequestView,
  detail?: {
    readonly failureCode?: DeliveryMergeFailureCode;
    readonly conflictPaths?: readonly string[];
  },
): DeliveryEvidence {
  const sourceSha = sourceShaInput ?? evidence.publication?.sourceSha ?? evidence.implementation?.headSha ?? evidence.integration?.sourceSha;
  if (!sourceSha) return evidence;
  return {
    ...evidence,
    integration: {
      mode: policy.integrationMode,
      state: "failed",
      targetBranch: policy.targetBranch,
      sourceSha,
      ...(pullRequest ?? evidence.integration?.pullRequest
        ? { pullRequest: pullRequest ?? evidence.integration!.pullRequest }
        : {}),
      failure: message,
      ...(detail?.failureCode ? { failureCode: detail.failureCode } : {}),
      ...(detail?.conflictPaths && detail.conflictPaths.length > 0
        ? { conflictPaths: detail.conflictPaths }
        : {}),
    },
  };
}

function completedEvidence(
  evidence: DeliveryEvidence,
  policy: DeliveryPolicy,
  host: Exclude<DeliveryIntegrationHostResult, { state: "failed" }>,
  sourceSha: string,
): DeliveryEvidence {
  if (host.state === "pending") {
    return {
      ...evidence,
      integration: {
        mode: "pull_request",
        state: "pending",
        targetBranch: policy.targetBranch,
        sourceSha,
        pullRequest: host.pullRequest,
      },
    };
  }
  const integration: DeliveryIntegrationEvidence = {
    mode: policy.integrationMode,
    state: "integrated",
    targetBranch: policy.targetBranch,
    sourceSha,
    resultingSha: host.resultingSha,
    integratedAt: new Date().toISOString(),
    ...(host.pullRequest ? { pullRequest: host.pullRequest } : {}),
  };
  return { ...evidence, integration };
}

function evidencePolicy(policy: DeliveryPolicy, evidence: DeliveryEvidence): DeliveryPolicy {
  if (evidence.integrationMode && evidence.integrationMode !== "none") {
    return { ...policy, integrationMode: evidence.integrationMode };
  }
  return policy;
}

/** One queue per canonical repository and target, shared by all stores in this process. */
export class DeliveryIntegrationCoordinator {
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    private readonly host: DeliveryIntegrationHost,
    private readonly options: {
      readonly pullRequestPublication?: "broker" | "compatibility";
    } = {},
  ) {}

  private async serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => current);
    this.tails.set(key, tail);
    await previous.catch(() => undefined);
    try {
      return await operation();
    } finally {
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }

  /** Serialize recovery effects with ordinary integrations for the same target. */
  async serializeTarget<T>(repositoryId: string, targetBranch: string, operation: () => Promise<T>): Promise<T> {
    return this.serialized(`${repositoryId}\0${targetBranch}`, operation);
  }

  /** Read-only explanation for the card/action bar; no merge or publication. */
  async preview(input: DeliveryIntegrationObservation): Promise<DeliveryIntegrationPreview> {
    if (input.policyState.status !== "initialized") {
      return { implementationAlreadyPresent: false, blockReason: `Delivery policy is ${input.policyState.status}` };
    }
    if (input.status !== "ready_to_integrate") {
      return { implementationAlreadyPresent: false, blockReason: "The ticket is not ready to integrate" };
    }
    const evidence = input.evidence;
    if (evidence.integrationMode === "none") {
      return { implementationAlreadyPresent: false, blockReason: "No integration is configured for this ticket" };
    }
    const readiness = input.readiness ?? legacyReadiness(evidence);
    // The no-op code only says the source is already contained in the target:
    // that is the landed result the caller must represent, not a blocked merge.
    const blockers = readiness?.blockers ?? [];
    const blocking = blockers.filter((code) => code !== "nothing_to_integrate");
    if (blocking.length) {
      return { implementationAlreadyPresent: false, blockReason: `Integration readiness is blocked: ${blocking.join(", ")}` };
    }
    if (blockers.includes("nothing_to_integrate")) {
      return { implementationAlreadyPresent: true };
    }
    if (!evidence.implementation && !readiness) {
      return { implementationAlreadyPresent: false, blockReason: "Implementation evidence is missing" };
    }
    const policy = evidencePolicy(input.policyState.policy, evidence);
    let preflight: DeliveryIntegrationPreflight;
    try {
      preflight = await this.host.inspect({ evidence, policy });
    } catch (error) {
      return {
        implementationAlreadyPresent: false,
        blockReason: error instanceof Error ? error.message : "Integration preflight is unavailable",
      };
    }
    if (!preflight.worktreeClean) return { implementationAlreadyPresent: false, blockReason: "The verified source worktree is not clean", preflight };
    if (preflight.repositoryId !== evidence.repository.id) return { implementationAlreadyPresent: false, blockReason: "The checkout does not match the recorded repository identity", preflight };
    if (!sameSha(preflight.sourceSha, readiness?.headSha ?? evidence.implementation?.headSha)) return { implementationAlreadyPresent: false, blockReason: "The worktree HEAD changed; record and verify the new commit", preflight };
    if (evidence.target.expectedBaseSha &&
        !sameSha(preflight.targetSha, evidence.target.expectedBaseSha) &&
        !preflight.implementationAlreadyPresent) {
      return { implementationAlreadyPresent: false, blockReason: "The target changed after verification; re-run checks and record the new target tip", preflight };
    }
    return { implementationAlreadyPresent: preflight.implementationAlreadyPresent, preflight };
  }

  async integrate(input: DeliveryIntegrationInput): Promise<DeliveryIntegrationResult> {
    const policyState = input.observation.policyState;
    if (policyState.status !== "initialized") {
      return failure("policy_unavailable", `The delivery policy is ${policyState.status}`);
    }
    const { policy, revision } = policyState;
    if (input.expectedPolicyRevision !== revision) {
      return failure("policy_stale", "The delivery policy changed; re-read it before integrating");
    }
    if (!input.authorized) {
      return failure("authorization_required", "An operator-authorized integration action is required");
    }
    if (policy.integration.execution !== "manual") {
      return failure(
        "linked_session_capability_unavailable",
        "Linked-session integration needs a host-verified exact integrator-session dispatch; do not substitute this manual adapter",
      );
    }
    if (input.observation.status !== "ready_to_integrate") {
      return failure("not_ready", "Only ready_to_integrate work may invoke an integration adapter");
    }
    const evidence = input.observation.evidence;
    const readiness = input.observation.readiness ?? legacyReadiness(evidence);
    if (!readiness || (readiness.requirements?.verification !== false && readiness.check?.result !== "OK")) {
      return failure("checks_not_verified", readiness?.blockers.join(", ") || "CHECK is missing for the current HEAD");
    }
    if (policy.review.required && (!readiness.review || readiness.review.result !== "OK")) {
      return failure("not_ready", "REVIEW is missing or failed for the current HEAD");
    }
    if (evidence.target.branch !== policy.targetBranch) {
      return failure("target_stale", "Recorded target branch does not match the current policy");
    }
    if (!sameSha(evidence.integration?.sourceSha, readiness.headSha) && evidence.integration?.state === "integrated") {
      return failure("source_stale", "The recorded integration belongs to another source SHA");
    }
    if (readiness.blockers.length > 0) {
      return failure("not_ready", `Integration is blocked: ${readiness.blockers.join(", ")}`);
    }
    const effectivePolicy = evidencePolicy(policy, evidence);
    const completion = evaluateDeliveryCompletion({
      policyState: { ...policyState, policy: effectivePolicy },
      kind: "code",
      evidence,
      readiness,
    });
    const nonIntegrationBlockers = completion.blockers.filter(
      (blocker) => !blocker.startsWith("integration_") &&
        blocker !== "pull_request_not_merged" &&
        blocker !== "pull_request_merge_commit_missing",
    );
    if (nonIntegrationBlockers.length > 0) {
      return failure("not_ready", `Integration is blocked: ${nonIntegrationBlockers.join(", ")}`);
    }

    const key = `${evidence.repository.id}\u0000${policy.targetBranch}`;
    return this.serialized(key, async () => {
      const refreshed = input.refreshObservation
        ? await input.refreshObservation()
        : input.observation;
      if (refreshed.policyState.status !== "initialized") {
        return failure("policy_unavailable", `The delivery policy is ${refreshed.policyState.status}`);
      }
      if (refreshed.policyState.revision !== input.expectedPolicyRevision) {
        return failure("policy_stale", "The delivery policy changed; re-read it before integrating");
      }
      if (refreshed.status !== "ready_to_integrate") {
        return failure("status_stale", "The ticket left ready_to_integrate while integration was waiting");
      }
      const evidence = refreshed.evidence;
      const refreshedReadiness = refreshed.readiness ?? legacyReadiness(evidence);
      if (!refreshedReadiness || refreshedReadiness.blockers.length > 0 ||
          (refreshedReadiness.requirements?.verification !== false && refreshedReadiness.check?.result !== "OK")) {
        return failure("checks_not_verified", "Current CHECK/Git readiness is not verified; re-read and continue explicitly");
      }
      if (refreshed.policyState.policy.review.required && refreshedReadiness.review?.result !== "OK") {
        return failure("not_ready", "Current REVIEW is not approved for integration");
      }
      const policy = evidencePolicy(refreshed.policyState.policy, evidence);
      if (evidence.integrationMode === "none") {
        return failure("not_code", "This ticket is configured for no integration");
      }
      if (
        policy.integrationMode === "pull_request" &&
        this.options.pullRequestPublication === "broker" &&
        !evidence.publication &&
        !evidence.integration?.pullRequest
      ) {
        return failure(
          "publication_required",
          "Publish through the retained primary session and record the observed broker receipt before integration",
          evidence,
        );
      }
      let preflight: DeliveryIntegrationPreflight;
      try {
        preflight = await this.host.inspect({ evidence, policy });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failure("preflight_failed", message, failedEvidence(evidence, policy, message, refreshedReadiness.headSha));
      }
      if (!preflight.worktreeClean) {
        return failure("worktree_dirty", "The verified source worktree is not clean");
      }
      if (preflight.repositoryId !== evidence.repository.id) {
        return failure("repository_mismatch", "The checkout does not match the recorded repository identity");
      }
      const expectedSourceSha = evidence.publication?.sourceSha ?? refreshedReadiness.headSha;
      if (!sameSha(preflight.sourceSha, expectedSourceSha)) {
        return failure("source_stale", "The publication worktree HEAD changed; record and verify the new commit before integrating");
      }
      if (evidence.target.expectedBaseSha &&
          !sameSha(preflight.targetSha, evidence.target.expectedBaseSha) &&
          !preflight.implementationAlreadyPresent) {
        return failure("target_advanced", "The target changed after verification; re-run affected checks and record the new target tip");
      }
      if (!evidence.target.expectedBaseSha && !preflight.implementationAlreadyPresent) {
        return failure("target_unverified", "Record the verified target tip before attempting an integration effect");
      }

      let hostResult: DeliveryIntegrationHostResult;
      try {
        // Reconciliation always precedes an effect. This proves an uncertain
        // direct merge or PR publication landed before trying it again.
        hostResult = await this.host.reconcile({ evidence, policy, preflight });
        if (hostResult.state === "failed") {
          if (hostResult.failure.startsWith("not_integrated:")) {
            if (input.reconcileOnly) {
              return failure("not_already_integrated", "The source SHA is not yet verified as integrated");
            }
            if (policy.integrationMode === "direct_merge") {
              hostResult = await this.host.directMerge({ evidence, policy, preflight });
            } else if (this.options.pullRequestPublication === "broker") {
              hostResult = {
                state: "failed",
                failure: "pull_request_effect_unverified; observe the broker receipt before retrying",
              };
            } else {
              hostResult = await this.host.publishPullRequest({
                evidence,
                policy,
                preflight,
                title: input.title,
                body: input.body,
              });
            }
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failure("effect_uncertain", message, failedEvidence(evidence, policy, message, refreshedReadiness.headSha));
      }

      if (hostResult.state === "failed") {
        const next = failedEvidence(
          evidence,
          policy,
          hostResult.failure,
          refreshedReadiness.headSha,
          hostResult.pullRequest,
          hostResult,
        );
        return failure("integration_failed", hostResult.failure, next);
      }
      const next = completedEvidence(evidence, policy, hostResult, refreshedReadiness.headSha);
      return {
        ok: true,
        state: hostResult.state,
        evidence: next,
        duplicate: Boolean(preflight.implementationAlreadyPresent),
      };
    });
  }
}
