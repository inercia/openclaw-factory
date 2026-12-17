import type { CardSessionState } from "./session-state.ts";
import type { ViewerDeliveryPolicyState } from "../factory/types.ts";
import {
  unselectableReason,
  type RankingWorktreePolicy,
} from "../../../src/shared/scheduler-ranking.ts";
import { deliveryStatusDriftReason } from "./delivery-lifecycle.ts";
import type { FactoryCard, FactoryDependencyState, FactoryLifecycle } from "./types.ts";
import type { SchedulerParkedReservation } from "../factory/scheduler-service-client.ts";
import type { ViewerReadinessExplanation } from "../../../src/shared/viewer-types.ts";
import { hasTicketCodeEvidence } from "../../../src/shared/ticket-execution-mode.ts";

export type CardAlert = {
  kind: "diagnostic" | "blocked" | "dependency" | "stale" | "session" | "delivery" | "scheduling";
  severity: "critical" | "error" | "warning" | "info";
  title: string;
  detail?: string;
  timestamp: number;
  ageMs?: number;
  count?: number;
  repeatsSessionState?: CardSessionState;
};

export type CardSchedulingBlock = {
  readonly code: string;
  readonly severity: "warning" | "info";
  readonly title: string;
  readonly detail: string;
  readonly count?: number;
};

type CardSchedulingContext = {
  readonly knownAgentIds?: readonly string[] | null;
  readonly worktreePolicy?: RankingWorktreePolicy;
  readonly parked?: readonly SchedulerParkedReservation[];
  readonly readyIds?: readonly string[];
  readonly readyExplanations?: readonly ViewerReadinessExplanation[];
};

/** Shared scheduler classification for the compact card diagnostic. */
export function getCardSchedulingBlock(
  card: FactoryCard,
  scheduling?: CardSchedulingContext,
): CardSchedulingBlock | undefined {
  // Native non-open states (including blocked) have a lifecycle explanation;
  // this indicator is specifically about an open ticket the scheduler skips.
  if (card.status !== "open") return undefined;
  const ticket = card.metadata?.tickets;
  const classifiedTicket = ticket as (typeof ticket & { readonly requirementError?: string });
  const explanation = scheduling?.readyExplanations?.find((entry) => entry.issueId === card.id);
  const ready = scheduling?.readyIds
    ? scheduling.readyIds.includes(card.id)
    : undefined;
  const reason = unselectableReason(
    {
      id: card.id,
      status: card.status,
      priority: card.priorityValue ?? 2,
      createdAt: card.createdAt,
      ...(ticket?.type ? { type: ticket.type } : {}),
      ...(card.agentId ? { assignee: card.agentId } : {}),
      ...(ticket?.manualOnly === true ? { manualOnly: true } : {}),
      ...(ticket?.repository ? { repository: ticket.repository } : {}),
      ...(ticket?.worktreeMode ? { worktreeMode: ticket.worktreeMode } : {}),
      ...(ticket?.worktree !== undefined ? { worktree: ticket.worktree } : {}),
      ...(ticket?.worktreeBranch !== undefined ? { worktreeBranch: ticket.worktreeBranch } : {}),
      ...(ticket?.integrationChoice !== undefined
        ? { integrationOverride: ticket.integrationChoice }
        : {}),
      ...(ticket?.integrationChoiceError !== undefined
        ? { integrationChoiceError: ticket.integrationChoiceError }
        : {}),
      ...(classifiedTicket?.requirementError !== undefined
        ? { requirementError: classifiedTicket.requirementError }
        : {}),
      hasCodeEvidence: hasTicketCodeEvidence(card.metadata),
    },
    {
      scope: { boardFilter: "__all__", allBoards: true },
      knownAgentIds: scheduling?.knownAgentIds ?? null,
      ...(ready !== undefined ? { ready } : {}),
      ...(scheduling?.worktreePolicy ? { worktreePolicy: scheduling.worktreePolicy } : {}),
      ...(ticket && !ticket.repository?.trim() ? { selectionMode: "isolated" as const } : {}),
      ...(scheduling?.parked?.length ? {
        parked: new Map(scheduling.parked.map((entry) => [entry.ticketId, { ...entry }])),
      } : {}),
    },
  );
  if (!reason) return undefined;
  if (reason === "not ready" && explanation) {
    const blockers = explanation.blockers ?? [];
    const blockerDetail = blockers.map((blocker) => `${blocker.id} — ${blocker.title}`).join("; ");
    return {
      code: explanation.code,
      severity: "warning",
      title: explanation.code === "deferred"
        ? "deferred"
        : explanation.code === "waits_for"
          ? "waiting for a gate"
          : explanation.code === "blocked"
            ? "blocked by active dependencies"
            : explanation.detail,
      detail: blockerDetail || explanation.detail,
      ...(blockers.length ? { count: blockers.length } : {}),
    };
  }
  if (reason === "not ready") {
    return {
      code: "not_ready",
      severity: "warning",
      title: "not ready for scheduler selection",
      detail: "The current readiness set excludes this ticket.",
    };
  }
  const parked = reason === "managed worktree reservation is parked"
    ? scheduling?.parked?.find((entry) => entry.ticketId === card.id)
    : undefined;
  const repair = parked?.repair;
  return {
    code: parked ? "parked" : "policy",
    severity: reason === "marked manual-only" ? "info" : "warning",
    title: reason,
    detail: parked
      ? [
          `Worktree “${parked.worktreeName}” is reserved by missing ${parked.ownerKind} session ${parked.ownerId}.`,
          "Inspect it with `openclaw worktrees list --json` and verify no unsaved work is retained.",
          repair?.redundant && repair.command
            ? `The removed snapshot is redundant. The operator may run: ${repair.command}`
            : repair
              ? `Retirement is not yet proven safe: ${repair.reason}.`
              : "Run an empty-snapshot and target-branch ancestry check before retirement.",
        ].join(" ")
      : reason,
  };
}

export function visibleCardAlerts(
  alerts: readonly CardAlert[],
  sessionStatus: CardSessionState | undefined,
): CardAlert[] {
  return alerts.filter(
    (alert) => sessionStatus === undefined || alert.repeatsSessionState !== sessionStatus,
  );
}

export function getCardStaleAgeMs(
  card: FactoryCard,
  lifecycle: FactoryLifecycle,
  now: number,
): number | undefined {
  const lastActivity =
    lifecycle.state === "stale"
      ? (lifecycle.session?.updatedAt ?? card.metadata?.stale?.lastSessionUpdatedAt)
      : card.metadata?.stale?.lastSessionUpdatedAt;
  return typeof lastActivity === "number" ? Math.max(0, now - lastActivity) : undefined;
}

const severityRank = { critical: 3, error: 2, warning: 1, info: 0 } as const;

function compareAlerts(left: CardAlert, right: CardAlert): number {
  return (
    severityRank[right.severity] - severityRank[left.severity] ||
    right.timestamp - left.timestamp ||
    left.kind.localeCompare(right.kind) ||
    left.title.localeCompare(right.title) ||
    (left.detail ?? "").localeCompare(right.detail ?? "")
  );
}

export function selectCardAlert(alerts: readonly CardAlert[]): CardAlert | undefined {
  return alerts.reduce<CardAlert | undefined>(
    (selected, alert) => (!selected || compareAlerts(alert, selected) < 0 ? alert : selected),
    undefined,
  );
}

export function getCardAlerts(
  card: FactoryCard,
  lifecycle: FactoryLifecycle,
  dependencies: FactoryDependencyState,
  now: number,
  policy?: ViewerDeliveryPolicyState,
): CardAlert[] {
  const metadata = card.metadata;
  const alerts: CardAlert[] = (metadata?.diagnostics ?? []).map((diagnostic) => ({
    kind: "diagnostic",
    severity: diagnostic.severity,
    title: diagnostic.title,
    detail: diagnostic.detail,
    timestamp: diagnostic.lastSeenAt,
    count: diagnostic.count,
  }));
  const integrationError = card.metadata?.tickets?.integrationChoiceError;
  if (integrationError) {
    alerts.push({
      kind: "delivery",
      severity: "warning",
      title: "Invalid ticket integration override",
      detail: integrationError,
      timestamp: card.updatedAt,
    });
  }
  const drift = deliveryStatusDriftReason(card, policy);
  if (drift) {
    alerts.push({
      kind: "delivery",
      severity: "warning",
      title: drift,
      timestamp: card.updatedAt,
    });
  }
  const runId = card.runId ?? card.execution?.runId;
  // Only the current run can explain its blocker. Match the store's notification ordering.
  const notification = runId
    ? metadata?.notifications
        ?.filter((entry) => entry.runId === runId)
        .toSorted((left, right) => {
          if (left.createdAt !== right.createdAt) {
            return right.createdAt - left.createdAt;
          }
          if (left.sequence !== undefined && right.sequence !== undefined) {
            return right.sequence - left.sequence || right.id.localeCompare(left.id);
          }
          if (left.sequence !== undefined) {
            return 1;
          }
          if (right.sequence !== undefined) {
            return -1;
          }
          return right.id.localeCompare(left.id);
        })[0]
    : undefined;
  const protocol = metadata?.workerProtocol;
  if (card.status === "blocked") {
    if (protocol?.detail && (protocol.state === "blocked" || protocol.state === "violated")) {
      alerts.push({
        kind: "blocked",
        severity: protocol.state === "violated" ? "error" : "warning",
        title: protocol.detail,
        timestamp: protocol.updatedAt,
      });
    } else if (notification?.kind === "failed") {
      alerts.push({
        kind: "blocked",
        severity: "warning",
        title: notification.message,
        timestamp: notification.createdAt,
      });
    }
  }
  if (dependencies.blockedParents.length) {
    alerts.push({
      kind: "dependency",
      severity: "warning",
      title: dependencies.blockedParents.map((parent) => parent.title).join(", "),
      timestamp: card.updatedAt,
      count: dependencies.blockedParents.length,
    });
  }
  const stale = metadata?.stale;
  if (stale || lifecycle.state === "stale") {
    const lastActivity =
      lifecycle.state === "stale"
        ? (lifecycle.session?.updatedAt ?? stale?.lastSessionUpdatedAt)
        : stale?.lastSessionUpdatedAt;
    alerts.push({
      kind: "stale",
      repeatsSessionState: "stale",
      severity: "warning",
      title: stale?.reason ?? "Linked session has not reported recent activity.",
      timestamp: stale?.detectedAt ?? lastActivity ?? card.updatedAt,
      ageMs: getCardStaleAgeMs(card, lifecycle, now),
    });
  }
  const seen = new Set<string>();
  return alerts.toSorted(compareAlerts).filter((alert) => {
    const text = (alert.detail || alert.title).trim();
    const key = JSON.stringify([alert.repeatsSessionState ?? null, text]);
    if (!text || seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}
