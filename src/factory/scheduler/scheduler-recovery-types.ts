import type { DeliveryPhase } from "../../shared/nudge-policy.ts";
import type { DeliveryPhaseRole } from "./scheduler-delivery.ts";

export interface DeliveryNudgeReceipt {
  readonly id: string;
  readonly sentAt: string;
}

/** One blocker the scheduler may safely retry through a session prompt. */
export interface RecoveryEpisodeRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly ticketId: string;
  readonly phase: DeliveryPhase;
  readonly episode: string;
  readonly role: DeliveryPhaseRole;
  readonly sessionKey: string;
  readonly policyRevision?: string;
  readonly sourceSha?: string;
  readonly actionableAt: string;
  readonly accepted: readonly DeliveryNudgeReceipt[];
  readonly lastAcceptedAt?: string;
  readonly retryAt?: string;
  readonly escalatedAt?: string;
  readonly escalationReason?: string;
  readonly escalatedStatus?: "blocked";
  readonly uncertainAt?: string;
  readonly conflicts: number;
}

/** Bounded recovery facts safe to expose beside a board card. */
export interface RecoveryTicketSummary {
  readonly ticketId: string;
  readonly phase: DeliveryPhase;
  readonly state: "waiting" | "exhausted";
  readonly attempts: number;
  readonly limit: number;
  readonly reason: string;
  readonly episode: string;
}

export type RecoveryPlan =
  | {
      readonly action: "nudge";
      readonly ticketId: string;
      readonly phase: DeliveryPhase;
      readonly episode: string;
      readonly recordId: string;
      readonly role: DeliveryPhaseRole;
      readonly sessionKey: string;
      readonly agentId: string;
      readonly actionableAt: string;
      readonly message: string;
      readonly reason: string;
      /** Exact delivery freshness guard. It is not part of episode identity. */
      readonly readinessRevision?: string;
      readonly recoveryAction?: string;
      readonly blockerCode?: string;
      readonly reconcileOnly?: boolean;
    }
  | {
      readonly action: "escalate";
      readonly ticketId: string;
      readonly phase: DeliveryPhase;
      readonly episode: string;
      readonly recordId: string;
      readonly role: DeliveryPhaseRole;
      readonly reason: string;
      readonly status: "blocked" | "deferred" | "preserve";
      readonly expectedStatus: "open" | "in_progress" | "in_review" | "ready_to_integrate" | "blocked";
      readonly recovery?: RecoveryTicketSummary;
    }
  | {
      /**
       * Create the missing primary session. Only a proven-absent link (no live
       * or archived link, no active run, no reservation) reaches this plan; the
       * executor reuses the shared launch path, so there is one creator.
       */
      readonly action: "create";
      readonly ticketId: string;
      readonly phase: DeliveryPhase;
      readonly episode: string;
      readonly recordId: string;
      readonly role: DeliveryPhaseRole;
      readonly agentId: string;
      readonly reason: string;
      readonly message: (sessionKey: string) => string;
      /** Exact delivery freshness guard. It is not part of episode identity. */
      readonly readinessRevision?: string;
      readonly recoveryAction?: string;
      readonly blockerCode?: string;
      /** First attempt is due now; a failure moves it to the cooldown. */
      readonly actionableAt: string;
    }
  | {
      readonly action: "pending";
      readonly ticketId: string;
      readonly phase?: DeliveryPhase;
      readonly reason: string;
      readonly recovery?: RecoveryTicketSummary;
    };
