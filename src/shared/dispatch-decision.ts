/** Pure prompt-dispatch decision shared by manual and automatic launch paths. */

import { DEFAULT_NUDGE_PROMPT, decideNudge, nudgeMessage } from "./nudge-policy.ts";
import type { LinkedRunState } from "./session-link.ts";
import type { OrderKind, OrderRecord } from "./order-record.ts";

export type DispatchLinkState = "absent" | "live";

export type DispatchBudget =
  | { readonly state: "available"; readonly attempts: number; readonly limit: number }
  | { readonly state: "exhausted"; readonly attempts: number; readonly limit: number };

export interface DispatchDecisionFacts {
  readonly status: string;
  readonly kind: OrderKind;
  readonly episode: string;
  readonly linkState: DispatchLinkState;
  readonly sessionKey?: string;
  readonly runState?: LinkedRunState;
  readonly orders: readonly OrderRecord[];
  readonly budget: DispatchBudget;
  readonly now: number;
  readonly ticketId: string;
  readonly title?: string;
  /** A phase/action-specific recovery prompt; the shared default is fallback. */
  readonly nudgePrompt?: string;
}

export type DispatchDecision =
  | { readonly action: "first"; readonly messageKind: "first"; readonly reason: string }
  | { readonly action: "nudge"; readonly messageKind: "nudge"; readonly reason: string; readonly message: string }
  | { readonly action: "refuse"; readonly reason: string; readonly code: "SESSION_ACTIVE" | "SESSION_STATE_UNKNOWN" }
  | { readonly action: "reconcile"; readonly reason: string; readonly pendingOrderId?: string }
  | { readonly action: "escalate"; readonly reason: string };

function exactOrder(
  facts: DispatchDecisionFacts,
  record: OrderRecord,
): boolean {
  return (
    record.trusted &&
    record.kind === facts.kind &&
    record.episode === facts.episode &&
    record.sessionKey === facts.sessionKey
  );
}

/**
 * Receipts are exact episode/action/session facts. A deleted or replaced link
 * cannot inherit a receipt, while an unresolved trusted order always fences a
 * retry until it is reconciled.
 */
export function decideOrder(facts: DispatchDecisionFacts): DispatchDecision {
  const live = facts.linkState === "live" && Boolean(facts.sessionKey);
  const relevant = live ? facts.orders.filter((record) => exactOrder(facts, record)) : facts.orders.filter(
    (record) => record.trusted && record.kind === facts.kind && record.episode === facts.episode,
  );
  const unresolved = facts.orders.find((record) =>
    record.trusted &&
    record.kind === facts.kind &&
    record.episode === facts.episode &&
    (record.state === "pending" || record.state === "unknown"));
  if (unresolved) {
    return {
      action: "reconcile",
      reason: unresolved.state === "unknown"
        ? "The dispatch record is contradictory; reconcile it before retrying"
        : "A dispatch outcome is still pending; reconcile it before retrying",
      pendingOrderId: unresolved.id,
    };
  }

  if (live && facts.runState === "active") {
    return { action: "refuse", reason: "The linked session is still responding", code: "SESSION_ACTIVE" };
  }
  if (live && facts.runState === "unknown") {
    return {
      action: "refuse",
      reason: "The linked session state is unavailable; refresh before retrying",
      code: "SESSION_STATE_UNKNOWN",
    };
  }

  if (facts.budget.state === "exhausted") {
    return {
      action: "escalate",
      reason: `Dispatch budget exhausted (${facts.budget.attempts}/${facts.budget.limit})`,
    };
  }

  const sent = live && relevant.find((record) => record.state === "sent");
  if (sent) {
    // Manual dispatch is not a periodic nudge: the generous, disabled-timing
    // facts preserve the shared policy's active/unknown/budget intent while
    // allowing an explicit operator nudge after a confirmed first delivery.
    const allowed = decideNudge(
      {
        ticketState: facts.status,
        actionableStates: [facts.status],
        hasActiveRun: false,
        idleMs: Number.MAX_SAFE_INTEGER,
        inProgressMs: Number.MAX_SAFE_INTEGER,
        archived: false,
        attempts: facts.budget.attempts,
        sinceLastNudgeMs: undefined,
      },
      {
        enabled: true,
        idleMinutes: 0,
        inProgressMinutes: 0,
        maxPerTicket: Math.max(1, facts.budget.limit),
        cooldownMinutes: 0,
      },
    );
    if (allowed.action !== "nudge") return { action: "reconcile", reason: allowed.reason };
    return {
      action: "nudge",
      messageKind: "nudge",
      reason: "A confirmed order exists for this episode and session",
      message: nudgeMessage(facts.nudgePrompt ?? DEFAULT_NUDGE_PROMPT, {
        ticketId: facts.ticketId,
        ...(facts.title ? { title: facts.title } : {}),
      }),
    };
  }

  return {
    action: "first",
    messageKind: "first",
    reason: live
      ? "No confirmed order exists for this episode and session"
      : "The link is absent, so this is a recovery first dispatch",
  };
}
