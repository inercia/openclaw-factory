import { operatorActor } from "../../shared/delivery-actors.ts";
import { deliveryReadinessRevision } from "../../shared/delivery-blockers.ts";
import {
  humanReviewAttemptId,
  humanReviewDecisionId,
  type HumanReviewNotificationState,
  type HumanReviewRegistration,
} from "../delivery/human-review-registry.ts";
import type { DeliveryState } from "./delivery-state.ts";
import type { WriteContext } from "./context.ts";
import {
  assertAllowed,
  assertKeys,
  isRecord,
  mapWriteFailure,
  readIssueId,
  ViewerFailure,
} from "./rpc.ts";

const FULL_SHA = /^[0-9a-f]{40}$/i;
const MAX_REVIEW_TEXT = 8_000;

function reviewRationale(params: Record<string, unknown>, result: "OK" | "FAILED", override: boolean): string {
  if (params.text !== undefined && typeof params.text !== "string") {
    throw new ViewerFailure("INVALID_REQUEST", "text must be a string");
  }
  const supplied = typeof params.text === "string" ? params.text.trim() : "";
  if (supplied.length > MAX_REVIEW_TEXT) {
    throw new ViewerFailure("INVALID_REQUEST", `text must contain at most ${MAX_REVIEW_TEXT} characters`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(supplied)) {
    throw new ViewerFailure("INVALID_REQUEST", "text contains control characters");
  }
  if (result === "FAILED" && !supplied) {
    throw new ViewerFailure("INVALID_REQUEST", "A rejected review requires a reason");
  }
  if (result === "OK" && override && !supplied) {
    throw new ViewerFailure("INVALID_REQUEST", "An operator override requires a rationale");
  }
  return supplied || "Approved by operator";
}

function readinessRevisionOf(
  readiness: import("../delivery/delivery-record-state.ts").DeliveryReadiness,
): string {
  return deliveryReadinessRevision({
    headSha: readiness.headSha,
    targetSha: readiness.targetSha,
    worktreeClean: readiness.worktreeClean,
    ...(readiness.check ? { check: readiness.check } : {}),
    ...(readiness.staleCheck ? { staleCheck: readiness.staleCheck } : {}),
    ...(readiness.review ? { review: readiness.review } : {}),
    ...(readiness.agentReview ? { agentReview: readiness.agentReview } : {}),
    ...(readiness.humanReview ? { humanReview: readiness.humanReview } : {}),
    ...(readiness.effectiveReview ? { effectiveReview: readiness.effectiveReview } : {}),
    reviewRound: readiness.reviewRound,
    ...(readiness.reviewMaxRounds !== undefined ? { reviewMaxRounds: readiness.reviewMaxRounds } : {}),
    ...(readiness.staleReview ? { staleReview: readiness.staleReview } : {}),
    rejectedReviews: readiness.rejectedReviews,
    blockers: readiness.blockers,
    ...(readiness.requirements ? { requirements: readiness.requirements } : {}),
  });
}

function matchingRegistration(
  registration: HumanReviewRegistration | undefined,
  input: {
    readonly workspaceId: string;
    readonly issueId: string;
    readonly profileId: string;
    readonly actor: string;
    readonly sha: string;
    readonly result: "OK" | "FAILED";
    readonly text: string;
    readonly readinessRevision: string;
  },
): HumanReviewRegistration | undefined {
  return registration &&
    registration.workspaceId === input.workspaceId &&
    registration.issueId === input.issueId &&
    registration.profileId === input.profileId &&
    registration.operatorActor === input.actor &&
    registration.sha === input.sha.toLowerCase() &&
    registration.result === input.result &&
    registration.text === input.text &&
    registration.readinessRevision === input.readinessRevision
    ? registration
    : undefined;
}

function notificationFailure(code: string, message: string) {
  return {
    state: "failed" as const,
    error: `${code}: ${message}`,
  };
}

export function createDeliveryReviewWrite(context: WriteContext, delivery: DeliveryState) {
  const { options, schemaVersion, requireWritableWorkspace, writer, authorizer } = context;
  const { repository } = options;

  const deliverNotification = async (
    workspaceId: string,
    issueId: string,
    registration: HumanReviewRegistration,
    assertCurrent: () => void,
  ): Promise<HumanReviewRegistration> => {
    if (registration.notification.state === "sent") return registration;
    let notification: HumanReviewRegistration["notification"];
    try {
      const primary = await options.resolvePrimarySession?.({
        workspaceId,
        issueId,
      });
      if (!primary) {
        notification = {
          ...registration.notification,
          state: "failed",
          error: "retained_primary_missing: The ticket has no resolved retained primary session",
        };
      } else if (primary.ambiguous) {
        notification = {
          ...registration.notification,
          state: "failed",
          sessionKey: primary.session.sessionKey,
          error: "retained_primary_ambiguous: More than one live primary session claims the ticket",
        };
      } else if (primary.runStateError || primary.hasActiveRun !== false ||
          primary.status === "running" || primary.status === "queued") {
        notification = {
          ...registration.notification,
          state: "failed",
          sessionKey: primary.session.sessionKey,
          error: primary.runStateError
            ? `retained_primary_active: ${primary.runStateError}`
            : "retained_primary_active: The retained primary session is active or its run state is unknown",
        };
      } else if (!options.notifyHumanReview) {
        notification = {
          ...registration.notification,
          state: "failed",
          sessionKey: primary.session.sessionKey,
          error: "notification_unavailable: Session notification is unavailable on this host",
        };
      } else {
        try {
          assertCurrent();
          const sent = await options.notifyHumanReview({
            sessionKey: primary.session.sessionKey,
            message: registration.notification.message,
            idempotencyKey: registration.notification.idempotencyKey,
          });
          notification = {
            ...registration.notification,
            state: "sent",
            sessionKey: primary.session.sessionKey,
            ...(sent.runId ? { runId: sent.runId } : {}),
          };
        } catch (error) {
          notification = {
            ...registration.notification,
            state: "failed",
            sessionKey: primary.session.sessionKey,
            error: `notification_failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 1_000)}`,
          };
        }
      }
    } catch (error) {
      notification = {
        ...registration.notification,
        ...notificationFailure(
          "retained_primary_unverifiable",
          error instanceof Error ? error.message : String(error),
        ),
      };
    }
    const updated: HumanReviewRegistration = { ...registration, notification };
    try {
      await options.humanReviewRegistry!.save(updated);
    } catch {
      // The authenticated comment and its original registration stay durable.
      // The caller sees the delivery outcome; retry uses the same notification
      // idempotency key so a send accepted before this update cannot duplicate.
    }
    return updated;
  };

  const responseFor = (workspaceId: string, issueId: string, registration: HumanReviewRegistration) => ({
    schemaVersion,
    workspaceId,
    issueId,
    decisionId: registration.decisionId,
    commentId: registration.commentId,
    sha: registration.sha,
    result: registration.result,
    override: registration.override === true,
    notification: {
      idempotencyKey: registration.notification.idempotencyKey,
      state: registration.notification.state,
      ...(registration.notification.sessionKey
        ? { sessionKey: registration.notification.sessionKey }
        : {}),
      ...(registration.notification.runId ? { runId: registration.notification.runId } : {}),
      ...(registration.notification.error ? { error: registration.notification.error } : {}),
    },
  });

  return async (
    params: Record<string, unknown>,
    caller: import("./contracts.ts").FactoryViewerCaller,
  ): Promise<unknown> => {
    assertKeys(params, [
      "workspaceId", "issueId", "expectedSha", "expectedStatus",
      "expectedReadinessRevision", "result", "text",
    ]);
    const workspaceId = await requireWritableWorkspace(params, caller);
    const issueId = readIssueId(params, "issueId");
    const authority = caller.authority;
    const profileId = authority?.personProfileId;
    if (!authority || !profileId || /[^A-Za-z0-9._-]/.test(profileId)) {
      throw new ViewerFailure("FORBIDDEN", "An attributable operator identity is required");
    }
    authority.assertCurrent(authority.requiredGrantPluginId);
    if (!options.humanReviewRegistry) {
      throw new ViewerFailure("UNAVAILABLE", "The authenticated human review registry is unavailable");
    }
    if (params.expectedStatus !== "in_review") {
      throw new ViewerFailure("DELIVERY_BLOCKED", "Human review requires in_review status");
    }
    if (typeof params.expectedSha !== "string" || !FULL_SHA.test(params.expectedSha)) {
      throw new ViewerFailure("INVALID_REQUEST", "expectedSha must be an exact 40-character commit id");
    }
    if (params.result !== "OK" && params.result !== "FAILED") {
      throw new ViewerFailure("INVALID_REQUEST", "result must be OK or FAILED");
    }
    if (typeof params.expectedReadinessRevision !== "string" || !params.expectedReadinessRevision) {
      throw new ViewerFailure("INVALID_REQUEST", "expectedReadinessRevision is required");
    }
    const expectedSha = params.expectedSha.toLowerCase();
    const decisionResult = params.result;
    const expectedReadinessRevision = params.expectedReadinessRevision;

    // This preliminary load determines override semantics. It is repeated just
    // before the append below; the second load is the effect-time guard.
    const observe = async () => {
      const policy = await delivery.readPolicy(workspaceId, { refresh: true });
      if (!policy.ok) throw new ViewerFailure("UNAVAILABLE", policy.message);
      if (policy.state.status !== "initialized") {
        throw new ViewerFailure("DELIVERY_BLOCKED", "A valid delivery policy is required");
      }
      const fresh = await repository.readFresh(workspaceId, { command: "show", id: issueId });
      if (!fresh.ok) throw new ViewerFailure("UNAVAILABLE", "The issue could not be read");
      const row = Array.isArray(fresh.value) ? fresh.value[0] : undefined;
      if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
      const requirements = await delivery.requirementsFor(
        workspaceId,
        delivery.requirementSourceOfRow(row),
        policy.state,
      );
      const readiness = await delivery.readDeliveryReadiness(
        workspaceId, issueId, row, policy.state, undefined, requirements,
      );
      return {
        row,
        policy: policy.state,
        readiness,
        revision: readinessRevisionOf(readiness),
      };
    };

    const preliminary = await observe();
    const override = decisionResult === "OK" && preliminary.readiness.agentReview?.result !== "OK";
    const text = reviewRationale(params, decisionResult, override);
    const actor = operatorActor(profileId);
    const attemptId = humanReviewAttemptId({
      workspaceId,
      issueId,
      readinessRevision: expectedReadinessRevision,
      sha: expectedSha,
      profileId,
      result: decisionResult,
      text,
    });
    const decisionId = humanReviewDecisionId(attemptId);
    const existing = matchingRegistration(await options.humanReviewRegistry.lookup(decisionId), {
      workspaceId,
      issueId,
      profileId,
      actor,
      sha: expectedSha,
      result: decisionResult,
      text,
      readinessRevision: expectedReadinessRevision,
    });
    authority.assertCurrent(authority.requiredGrantPluginId);
    if (existing) {
      authority.assertCurrent(authority.requiredGrantPluginId);
      const notified = await deliverNotification(
        workspaceId,
        issueId,
        existing,
        () => authority.assertCurrent(authority.requiredGrantPluginId),
      );
      await assertAllowed(authorizer, caller, workspaceId);
      return responseFor(workspaceId, issueId, notified);
    }

    const commentText = `PROGRESS: REVIEW: ${expectedSha}: ${decisionResult}: ${text}`;
    const registrationFor = (comment: Record<string, unknown>): HumanReviewRegistration => ({
      schemaVersion: 1,
      workspaceId,
      issueId,
      decisionId,
      attemptId,
      commentId: String(comment.id),
      operatorActor: actor,
      sha: expectedSha,
      result: decisionResult,
      profileId,
      source: "operator",
      text,
      createdAt: String(comment.created_at),
      readinessRevision: expectedReadinessRevision,
      ...(override ? { override: true as const } : {}),
      notification: {
        idempotencyKey: `factory-human-review:${decisionId}:primary-notification`,
        message: decisionResult === "OK"
          ? `Factory operator approved ${expectedSha} for ${workspaceId}/${issueId}. Continue the guarded delivery workflow only from fresh readiness; do not bypass CHECK, source, policy, or integration guards.`
          : `Factory operator rejected ${expectedSha} for ${workspaceId}/${issueId}. Reason: ${text}\nFix the reported problem and continue only from fresh guarded readiness, or explicitly desist; do not record or infer approval.`,
        state: "pending" as HumanReviewNotificationState,
      },
    });
    const saveAndDeliver = async (comment: Record<string, unknown>) => {
      const registration = registrationFor(comment);
      try {
        authority.assertCurrent(authority.requiredGrantPluginId);
        await options.humanReviewRegistry!.save(registration);
      } catch (error) {
        throw new ViewerFailure(
          "UNAVAILABLE",
          `The review comment was durable but its authentication registry write failed: ${error instanceof Error ? error.message : String(error)}. Retry the same decision.`,
        );
      }
      const notified = await deliverNotification(
        workspaceId,
        issueId,
        registration,
        () => authority.assertCurrent(authority.requiredGrantPluginId),
      );
      await assertAllowed(authorizer, caller, workspaceId);
      return responseFor(workspaceId, issueId, notified);
    };

    const assertCurrent = async () => {
      authority.assertCurrent(authority.requiredGrantPluginId);
      const current = await observe();
      if (current.row.status !== preliminary.row.status ||
          current.row.revision !== preliminary.row.revision ||
          current.readiness.headSha !== preliminary.readiness.headSha ||
          current.revision !== preliminary.revision) {
        throw new ViewerFailure("CONFLICT", "The ticket or delivery readiness changed; re-read before deciding");
      }
      authority.assertCurrent(authority.requiredGrantPluginId);
    };

    const findExactComment = async () => {
      const comments = await repository.comments(workspaceId, issueId);
      if (!comments.ok || !Array.isArray(comments.value)) return undefined;
      return comments.value.filter(isRecord)
        .filter((comment) => comment.text === commentText && comment.author === actor &&
          typeof comment.id === "string" && comment.id && typeof comment.created_at === "string")
        .toSorted((left, right) => String(left.created_at).localeCompare(String(right.created_at)) ||
          String(left.id).localeCompare(String(right.id)))[0];
    };

    // A registry failure may occur after the comment became durable. Recover by
    // authenticating that exact attempt's existing comment, before rejecting the
    // changed readiness revision produced by the append itself.
    const previouslyWritten = await findExactComment();
    if (previouslyWritten) return saveAndDeliver(previouslyWritten);

    if (preliminary.row.status !== "in_review" || preliminary.readiness.headSha !== expectedSha ||
        preliminary.revision !== expectedReadinessRevision) {
      throw new ViewerFailure("CONFLICT", "The ticket status, SHA, or readiness revision changed; re-read before deciding");
    }

    await assertCurrent();
    let writeFailure: import("../store/runner.ts").FactoryWriteResult | undefined;
    try {
      const written = await writer.write(workspaceId, {
        kind: "comment",
        id: issueId,
        text: commentText,
        actor,
      });
      if (!written.ok) writeFailure = written;
    } catch (error) {
      const recovered = await findExactComment();
      if (!recovered) throw error;
    }
    const comment = await findExactComment();
    if (!comment) {
      if (writeFailure && !writeFailure.ok) mapWriteFailure(writeFailure.error);
      throw new ViewerFailure(
        "CONFLICT",
        "The review comment write outcome is ambiguous and could not be verified; retry the same decision",
      );
    }

    return saveAndDeliver(comment);
  };
}
