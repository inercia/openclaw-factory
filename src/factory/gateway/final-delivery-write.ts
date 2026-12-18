import type { DeliveryEvidence } from "../delivery/delivery-evidence.ts";
import type { DeliveryReadiness } from "../delivery/delivery-record-state.ts";
import { planFinalDeliveryComment } from "../delivery/final-delivery-record.ts";
import type { FactoryViewerGatewayOptions } from "./contracts.ts";
import { ViewerFailure, isRecord, mapWriteFailure } from "./rpc.ts";

/** Write the final append-only delivery event before the guarded evidence close. */
export async function recordFinalDeliveryComment(input: {
  readonly repository: FactoryViewerGatewayOptions["repository"];
  readonly writer: NonNullable<FactoryViewerGatewayOptions["writer"]>;
  readonly workspaceId: string;
  readonly issueId: string;
  readonly evidence: DeliveryEvidence;
  readonly readiness?: DeliveryReadiness;
}): Promise<void> {
  const integration = input.evidence.integration;
  if (integration?.state !== "integrated" || !integration.sourceSha || !integration.resultingSha) {
    throw new ViewerFailure("DELIVERY_BLOCKED", "Integrated delivery lacks source or resulting SHA");
  }
  const comments = await input.repository.readFresh(input.workspaceId, {
    command: "comments",
    id: input.issueId,
  });
  if (!comments.ok || !Array.isArray(comments.value)) {
    throw new ViewerFailure("UNAVAILABLE", "The ticket comments could not be read before closure");
  }
  const commentInputs = comments.value.filter(isRecord).filter(
    (comment) => typeof comment.id === "string" && typeof comment.text === "string",
  ).map((comment) => ({
    id: String(comment.id),
    text: String(comment.text),
    created_at: typeof comment.created_at === "string" ? comment.created_at : "",
    ...(typeof comment.author === "string" ? { author: comment.author } : {}),
  }));
  let plan;
  try {
    plan = planFinalDeliveryComment({
      sourceSha: integration.sourceSha,
      targetBranch: integration.targetBranch,
      resultingSha: integration.resultingSha,
      checks: input.readiness?.check?.text || "verified integration checks",
      limitations: input.evidence.implementation?.limitations.join("; ") || "none",
      roleSessions: input.evidence.roleSessions,
      comments: commentInputs,
    });
  } catch (error) {
    throw new ViewerFailure(
      "DELIVERY_BLOCKED",
      error instanceof Error ? error.message : "Final delivery evidence is invalid",
    );
  }
  if (plan.duplicate) return;
  const written = await input.writer.write(input.workspaceId, {
    kind: "comment",
    id: input.issueId,
    text: plan.text,
    ...(plan.actor ? { actor: plan.actor } : {}),
  });
  if (!written.ok) mapWriteFailure(written.error);
}
