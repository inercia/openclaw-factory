import { deliveryActor } from "../../shared/delivery-actors.ts";
import {
  formatIntegratedDeliveryRecord,
  parseFinalDeliveryRecords,
  type DeliveryCommentInput,
} from "../../shared/delivery-records.ts";
import type { DeliveryRoleSession } from "./delivery-evidence-model.ts";

export type FinalDeliveryCommentPlan = {
  readonly text: string;
  readonly duplicate: boolean;
  readonly actor?: string;
};

/** Plan the one final integrated-delivery comment immediately before closure. */
export function planFinalDeliveryComment(input: {
  readonly sourceSha: string;
  readonly targetBranch: string;
  readonly resultingSha: string;
  readonly checks: string;
  readonly limitations: string;
  readonly roleSessions: readonly DeliveryRoleSession[];
  readonly comments: readonly DeliveryCommentInput[];
}): FinalDeliveryCommentPlan {
  const parsed = parseFinalDeliveryRecords(input.comments);
  if (parsed.diagnostics.length > 0) {
    throw new TypeError("A malformed final delivery comment must be repaired before closure");
  }
  const duplicate = parsed.records.some((record) =>
    record.outcome === "INTEGRATED" &&
    record.source === input.sourceSha.toLowerCase() &&
    record.targetBranch === input.targetBranch &&
    record.resultingSha === input.resultingSha.toLowerCase(),
  );
  const integrator = [...input.roleSessions].reverse().find(
    (role) => role.role === "integrator" && role.session.agentId,
  );
  return {
    text: formatIntegratedDeliveryRecord({
      source: input.sourceSha,
      targetBranch: input.targetBranch,
      resultingSha: input.resultingSha,
      checks: input.checks,
      limitations: input.limitations,
    }),
    duplicate,
    ...(integrator?.session.agentId
      ? { actor: deliveryActor("integrator", integrator.session.agentId, integrator.session.sessionKey) }
      : {}),
  };
}
