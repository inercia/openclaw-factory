/** Durable recovery records and the public recovery planning facade. */

import type { DeliveryPhase } from "../../shared/nudge-policy.ts";
import type { DeliveryPhaseRole } from "./scheduler-delivery.ts";
import type {
  DeliveryNudgeReceipt,
  RecoveryEpisodeRecord,
  RecoveryPlan,
  RecoveryTicketSummary,
} from "./scheduler-recovery-types.ts";
export type {
  DeliveryNudgeReceipt,
  RecoveryEpisodeRecord,
  RecoveryPlan,
  RecoveryTicketSummary,
} from "./scheduler-recovery-types.ts";

/** Persist only accepted sends. Retries and prompt replies never consume budget. */
export function recordAcceptedRecoverySend(
  record: RecoveryEpisodeRecord,
  receipt: DeliveryNudgeReceipt,
): RecoveryEpisodeRecord {
  if (record.accepted.some((entry) => entry.id === receipt.id)) return record;
  // An accepted send resolves any prior uncertainty. Remove the key instead of
  // writing `uncertainAt: undefined`: the keyed store rejects a non-JSON value
  // and would discard the whole persisted scheduler document.
  const {
    uncertainAt: _resolvedUncertainty,
    retryAt: _resolvedRetry,
    ...settled
  } = record;
  return {
    ...settled,
    accepted: [...record.accepted, receipt].slice(-20),
    lastAcceptedAt: receipt.sentAt,
  };
}

export function newRecoveryRecord(
  workspaceId: string,
  plan: {
    readonly recordId: string;
    readonly ticketId: string;
    readonly phase: DeliveryPhase;
    readonly episode: string;
    readonly role: DeliveryPhaseRole;
    /** Absent for a missing-session creation plan: nothing is linked yet. */
    readonly sessionKey?: string;
    readonly actionableAt: string;
  },
  now: number,
): RecoveryEpisodeRecord {
  return {
    id: plan.recordId,
    workspaceId,
    ticketId: plan.ticketId,
    phase: plan.phase,
    episode: plan.episode,
    role: plan.role,
    sessionKey: plan.sessionKey ?? "",
    actionableAt: plan.actionableAt,
    accepted: [],
    conflicts: 0,
  };
}

export { planRecoveryNudges } from "./scheduler-recovery-planning.ts";
export type { RetryableDeliveryBlocker } from "./scheduler-recovery-planning.ts";
