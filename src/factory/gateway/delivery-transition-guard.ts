import { readDeliveryEvidenceMetadata } from "../delivery/delivery-evidence.ts";
import { isBusyPolicyRead, readDeliveryIntegrationChoice, readDeliveryPolicy } from "../delivery/delivery-policy.ts";
import { decideDeliveryTransition, deliveryEvidenceRevision } from "../delivery/delivery-transitions.ts";
import { parseFinalDeliveryRecords } from "../../shared/delivery-records.ts";
import type { FactoryViewerGatewayOptions } from "./contracts.ts";
import type { DeliveryState } from "./delivery-state.ts";
import { ViewerFailure, isRecord } from "./rpc.ts";

export type DeliveryTransitionGuard =
  (workspaceId: string, issueId: string, params: Record<string, unknown>) => Promise<void>;

export function createDeliveryTransitionGuard(
  options: FactoryViewerGatewayOptions,
  delivery: DeliveryState,
): DeliveryTransitionGuard {
  const { repository } = options;
  const { requirementsFor, readTaskVerification, readDeliveryReadiness, requirementSourceOfRow } = delivery;

  /**
   * Shared delivery policy for plugin status writes. Premature closure and
   * ungrounded handoffs are refused before any write; a stale evidence or
   * policy revision is a conflict the caller must re-read, not retry.
   * Native `bd close` is not covered (docs/reference/delivery-sessions.md section 9).
   */
  return async (
    workspaceId: string,
    issueId: string,
    params: Record<string, unknown>,
  ): Promise<void> => {
    const show = await repository.readFresh(workspaceId, { command: "show", id: issueId });
    const row = show.ok && Array.isArray(show.value) ? show.value[0] : undefined;
    if (!isRecord(row)) throw new ViewerFailure("NOT_FOUND", "Issue not found");
    const metadata = isRecord(row.metadata) ? row.metadata : {};
    const repositoryRoot = metadata["factory.repo"];
    const integration = readDeliveryIntegrationChoice(metadata).value;
    if (params.status === "closed" && typeof params.expectedStatus === "string" &&
        row.status !== params.expectedStatus) {
      throw new ViewerFailure(
        "CONFLICT",
        `Ticket ${issueId} changed while it was open: its status is now ${String(row.status)}. Refresh it before closing.`,
      );
    }
    if (params.status === "closed" &&
        (integration !== "none" || typeof repositoryRoot === "string" && repositoryRoot.trim() !== "")) {
      return;
    }
    const policy = await readDeliveryPolicy({ read: repository.readFresh }, workspaceId);
    if (!policy.ok) {
      throw isBusyPolicyRead(policy)
        ? new ViewerFailure("BUSY", "The board is busy; retrying")
        : new ViewerFailure("UNAVAILABLE", "The delivery policy could not be read");
    }
    const children = await repository.children(workspaceId, issueId);
    if (!children.ok || !Array.isArray(children.value)) {
      throw new ViewerFailure("UNAVAILABLE", "The issue children could not be read");
    }
    const open = children.value.filter(
      (child) => isRecord(child) && child.status !== "closed",
    ).length;
    const evidenceState = readDeliveryEvidenceMetadata(row.metadata);
    if (typeof params.expectedEvidenceRevision === "string" &&
        params.expectedEvidenceRevision !== deliveryEvidenceRevision(evidenceState)) {
      throw new ViewerFailure(
        "CONFLICT",
        "The delivery evidence changed after you read it. Re-read the ticket and evidence, then decide again; do not resend the same request.",
      );
    }
    const isContainer = row.issue_type === "epic" || children.value.length > 0;
    const requirements = !isContainer && policy.state.status === "initialized"
      ? await requirementsFor(workspaceId, requirementSourceOfRow(row), policy.state)
      : undefined;
    const needsReadiness = requirements?.integration && !requirements.diagnostic &&
      (params.status === "in_review" || params.status === "ready_to_integrate" || params.status === "closed");
    const readiness = needsReadiness
      ? await readDeliveryReadiness(workspaceId, issueId, row, policy.state, undefined, requirements)
      : undefined;
    let noneLostItems: readonly string[] | undefined;
    if (params.status === "closed" && requirements && !requirements.integration &&
        !metadata["factory.repo"] &&
        (metadata.worktree || metadata.worktreeMode === "managed" ||
          (evidenceState.status === "valid" &&
            (evidenceState.evidence.implementation || evidenceState.evidence.worktree ||
              evidenceState.evidence.publication || evidenceState.evidence.integration)))) {
      throw new ViewerFailure("DELIVERY_BLOCKED", "Cannot prove completion without integration is lossless without the code repository");
    }
    if (params.status === "closed" && requirements && !requirements.integration &&
        row.issue_type !== "epic" && children.value.length === 0 &&
        isRecord(row.metadata) && row.metadata["factory.repo"]) {
      if (!options.resolvePrimarySession) {
        throw new ViewerFailure(
          "DELIVERY_BLOCKED",
          "Cannot prove factory.integration=none is lossless because host verification is unavailable",
        );
      }
      const ticketRepository = isRecord(row.metadata) && typeof row.metadata["factory.repo"] === "string"
        ? row.metadata["factory.repo"]
        : undefined;
      const primary = await options.resolvePrimarySession({
        workspaceId,
        issueId,
        ...(ticketRepository ? { repositoryRoot: ticketRepository } : {}),
      });
      const worktree = primary?.verifiedWorktree ??
        (evidenceState.status === "valid" ? evidenceState.evidence.worktree?.path : undefined);
      if (worktree && policy.state.status === "initialized") {
        try {
          const inspection = await (options.deliveryEvidenceHost
            ? options.deliveryEvidenceHost.inspect({
                repositoryRoot: String(row.metadata["factory.repo"]),
                worktreePath: worktree,
                targetBranch: policy.state.policy.targetBranch,
              })
            : repository.inspectDelivery({
                repositoryRoot: String(row.metadata["factory.repo"]),
                worktreePath: worktree,
                targetBranch: policy.state.policy.targetBranch,
              }));
          noneLostItems = inspection.lostItems;
        } catch (error) {
          throw new ViewerFailure(
            "DELIVERY_BLOCKED",
            `Cannot prove factory.integration=none is lossless: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      } else {
        throw new ViewerFailure(
          "DELIVERY_BLOCKED",
          "Cannot prove factory.integration=none is lossless because no verified worktree is available",
        );
      }
    }
    const taskVerification = params.status === "closed" && requirements?.verification &&
      !requirements.integration && !requirements.diagnostic
      ? await readTaskVerification(workspaceId, issueId)
      : false;
    let completionRationale = typeof params.reason === "string" ? params.reason.trim() : "";
    if (params.status === "closed" && requirements && !requirements.integration) {
      const comments = await repository.readFresh(workspaceId, { command: "comments", id: issueId });
      if (!comments.ok || !Array.isArray(comments.value)) {
        throw new ViewerFailure("UNAVAILABLE", "The ticket comments could not be read");
      }
      const commentInputs = comments.value.filter(isRecord).filter(
        (comment) => typeof comment.id === "string" && typeof comment.text === "string",
      ).map((comment) => ({
        id: String(comment.id),
        text: String(comment.text),
        created_at: typeof comment.created_at === "string" ? comment.created_at : "",
        ...(typeof comment.author === "string" ? { author: comment.author } : {}),
      }));
      const finalDelivery = parseFinalDeliveryRecords(commentInputs);
      const verified = finalDelivery.records.findLast((record) => record.outcome === "VERIFIED");
      if (finalDelivery.diagnostics.length > 0 || !verified) {
        throw new ViewerFailure(
          "DELIVERY_BLOCKED",
          finalDelivery.diagnostics.length > 0
            ? "The final delivery record is malformed; post a valid PROGRESS: DELIVERY: VERIFIED comment before closing"
            : "Closure requires one valid PROGRESS: DELIVERY: VERIFIED comment",
        );
      }
      completionRationale = verified.result;
    }
    const decision = decideDeliveryTransition({
      policyState: policy.state,
      evidenceState,
      from: typeof row.status === "string" ? row.status : "",
      to: params.status as string,
      isContainer,
      openChildren: open,
      ...(readiness ? { readiness } : {}),
      ...(requirements ? { requirements } : {}),
      ...(completionRationale ? { completionRationale } : {}),
      taskVerification,
      ...(noneLostItems ? { noneLostItems } : {}),
      ...(typeof params.expectedEvidenceRevision === "string"
        ? { expectedEvidenceRevision: params.expectedEvidenceRevision }
        : {}),
      ...(typeof params.expectedPolicyRevision === "string"
        ? { expectedPolicyRevision: params.expectedPolicyRevision }
        : {}),
    });
    if (!decision.allowed) {
      const stale = decision.code === "evidence_stale" || decision.code === "policy_stale";
      throw new ViewerFailure(stale ? "CONFLICT" : "DELIVERY_BLOCKED", decision.message);
    }
  };
}
