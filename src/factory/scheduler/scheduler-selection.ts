import { NO_CHECKOUT_CAPACITY_REASON, NO_ISOLATED_CHECKOUT_REASON, rankCandidates, type ParkedWorktreeReservation } from "../../shared/scheduler-ranking.ts";
import {
  linkedSessionFor,
  otherSchedulerLinks,
  schedulerOwnedLinks,
  schedulerSessionDestination,
  type SessionLinkIndex,
} from "../../shared/scheduler-discovery.ts";
import { isInterruptedSession, linkKey } from "../../shared/session-link.ts";
import { freeSlots, LAUNCH_CONSISTENCY_WINDOW_MS, liveReservations, reconcileTracking, trackedInProgressCount, type LaunchReservation, type SelectionScope, type TrackedTicket } from "../../shared/scheduler-lifecycle.ts";
import type { PassCard, SchedulerAdmissionStatus } from "../../shared/scheduler-pass.ts";
import type { SessionWorkspacePolicy } from "../../shared/session-workspace.ts";

export interface SchedulerSelectionResult {
  readonly pending: string[];
  readonly trackedCount: number;
  readonly otherCount: number;
  readonly slots: number;
  readonly skipped: { readonly id: string; readonly reason: string }[];
  readonly admissions: readonly SchedulerAdmissionStatus[];
  readonly reason?: string;
}

export function planSchedulerSelection(input: {
  readonly workspaceId: string;
  readonly token: string;
  readonly scope: SelectionScope;
  readonly cards: readonly PassCard[];
  readonly links: SessionLinkIndex;
  readonly readiness: { readonly readyIds?: readonly string[]; readonly readyError?: string };
  readonly tracked: Map<string, TrackedTicket>;
  readonly reservations: Map<string, LaunchReservation>;
  readonly parked: ReadonlyMap<string, ParkedWorktreeReservation>;
  readonly capacity: number;
  readonly noCheckoutMaxConcurrent?: number;
  readonly knownAgentIds: readonly string[] | null;
  readonly worktreeMode: SessionWorkspacePolicy["mode"];
  readonly now: number;
}): SchedulerSelectionResult {
  const { workspaceId, token, scope, cards, links, readiness, tracked, reservations, parked } = input;

    for (const owned of schedulerOwnedLinks(links, token, workspaceId)) {
      if (tracked.has(owned.ticketId)) continue;
      tracked.set(owned.ticketId, {
        id: owned.ticketId,
        token,
        status: "in_progress",
        sessionKey: owned.session.key,
        ...(Date.parse(owned.session.link.startedAt) > 0
          ? { launchedAt: Date.parse(owned.session.link.startedAt) }
          : {}),
        ...(owned.session.link.schedulerMode === "no-checkout" ? { noCheckout: true } : {}),
      });
    }
    for (const card of cards) {
      if (!card.schedulerToken || tracked.has(card.id)) continue;
      tracked.set(card.id, {
        id: card.id,
        token: card.schedulerToken,
        status: card.status,
        ...(card.sessionKey ? { sessionKey: card.sessionKey } : {}),
      });
    }

    const reconciled = reconcileTracking(
      [...tracked.values()].map((ticket) => {
        const session = links.get(linkKey(workspaceId, ticket.id));
        return session && isInterruptedSession(session) ? { ...ticket, interrupted: true } : ticket;
      }),
      cards.map((card) => ({ id: card.id, status: card.status })),
      { now: input.now },
    );
    tracked.clear();
    for (const ticket of reconciled.keep) tracked.set(ticket.id, ticket);

    const statusById = new Map(cards.map((card) => [card.id, card.status]));
    const destinationById = new Map(cards.flatMap((card) => {
      const destination = schedulerSessionDestination(
        linkedSessionFor(links, workspaceId, card.id, "primary"),
      );
      return destination ? [[card.id, destination] as const] : [];
    }));
    const occupiedLinkedIds = new Set<string>();
    const recoveryLinkedIds = new Map<string, string>();
    for (const [ticketId, destination] of destinationById) {
      if (destination.action === "occupied") occupiedLinkedIds.add(ticketId);
      else if (destination.action === "recovery") recoveryLinkedIds.set(ticketId, destination.reason);
    }
    const otherLinks = otherSchedulerLinks(links, workspaceId, token).filter((entry) => {
      if (tracked.has(entry.ticketId)) return false;
      const row = statusById.get(entry.ticketId);
      if (row === "in_progress") return true;
      const startedAt = Date.parse(entry.session.link.startedAt);
      return row === "open" && Number.isFinite(startedAt) && input.now - startedAt < LAUNCH_CONSISTENCY_WINDOW_MS;
    });
    const heldSessionKeys = new Set(otherLinks.map((entry) => entry.session.key));
    const trackedSessionKeys = new Set([...tracked.values()]
      .filter((entry) => entry.status === "in_progress" && entry.sessionKey)
      .map((entry) => entry.sessionKey!));
    for (const ticketId of occupiedLinkedIds) {
      const destination = destinationById.get(ticketId)!;
      if (!trackedSessionKeys.has(destination.session.key)) heldSessionKeys.add(destination.session.key);
    }
    const otherCount = heldSessionKeys.size;
    const activeNoCheckoutIds = new Set([
      ...[...tracked.values()].filter((entry) => entry.status === "in_progress" && entry.noCheckout).map((entry) => entry.id),
      ...otherLinks
        .filter((entry) => entry.session.link.schedulerMode === "no-checkout")
        .map((entry) => entry.ticketId),
      ...[...liveReservations([...reservations.values()], input.now)]
        .filter((entry) => entry.noCheckout)
        .map((entry) => entry.id),
      ...[...occupiedLinkedIds].flatMap((ticketId) =>
        destinationById.get(ticketId)?.session.link.schedulerMode === "no-checkout" ? [ticketId] : []),
    ]);

    const live = liveReservations([...reservations.values()], input.now);
    reservations.clear();
    for (const reservation of live) reservations.set(reservation.id, reservation);
    const slots = freeSlots({
      capacity: input.capacity,
      tracking: { keep: [...tracked.values()] },
      reservations: [...reservations.values()],
      now: input.now,
      heldByOtherInstances: otherCount,
    });

    const ranking = rankCandidates({
      rows: cards.map((card) => ({
        id: card.id,
        status: card.status,
        priority: card.priorityValue ?? 2,
        createdAt: card.createdAt,
        ...(card.closedAt !== undefined ? { closedAt: card.closedAt } : {}),
        ...(card.dependencies ? { dependencies: card.dependencies } : {}),
        ...(card.type ? { type: card.type } : {}),
        ...(card.parentId ? { parentId: card.parentId } : {}),
        ...(card.agentId ? { assignee: card.agentId } : {}),
        ...(card.boardId ? { boardId: card.boardId } : {}),
        ...(card.manualOnly === true ? { manualOnly: true } : {}),
        ...(card.repository ? { repository: card.repository } : {}),
        ...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
        ...(card.worktree !== undefined ? { worktree: card.worktree } : {}),
        ...(card.worktreeBranch !== undefined ? { worktreeBranch: card.worktreeBranch } : {}),
        ...(card.integrationOverride !== undefined ? { integrationOverride: card.integrationOverride } : {}),
        ...(card.integrationChoiceError !== undefined ? { integrationChoiceError: card.integrationChoiceError } : {}),
        ...(card.requirementError !== undefined ? { requirementError: card.requirementError } : {}),
        hasCodeEvidence: card.hasCodeEvidence ?? Boolean(
          card.delivery?.repositoryId || card.delivery?.repositoryRoot || card.delivery?.worktreePath ||
          card.delivery?.implementationSha || card.delivery?.headSha || card.delivery?.publication ||
          card.delivery?.integration
        ),
      })),
      scope,
      excluded: [
        ...tracked.keys(),
        ...reservations.keys(),
        ...occupiedLinkedIds,
        ...recoveryLinkedIds.keys(),
      ],
      knownAgentIds: input.knownAgentIds,
      worktreePolicy: input.worktreeMode,
      concurrency: input.capacity,
      selectionMode: "isolated",
      activeNoCheckout: activeNoCheckoutIds.size,
      noCheckoutMaxConcurrent: input.noCheckoutMaxConcurrent,
      parked: parked,
      now: input.now,
      readiness: readiness.readyIds === undefined
        ? { kind: "unavailable", reason: readiness.readyError }
        : { kind: "available", ids: new Set(readiness.readyIds) },
    });
    const pending = ranking.choices.slice(0, slots).map((choice) => choice.id);
    const skipped = ranking.rejections
      .filter((entry) =>
        entry.reason === NO_ISOLATED_CHECKOUT_REASON ||
        entry.reason === NO_CHECKOUT_CAPACITY_REASON ||
        entry.reason === "repository missing" ||
        entry.reason === "managed worktree requires repository" ||
        entry.reason === "legacy checkout metadata" ||
        entry.reason === "delivery requirement conflict" ||
        entry.reason === "code evidence present"
      )
      .map((entry) => ({ id: entry.id, reason: entry.reason }));
    skipped.push(...[...recoveryLinkedIds].map(([id, reason]) => ({ id, reason })));
    const admissions: SchedulerAdmissionStatus[] = [
      ...[...recoveryLinkedIds].map(([id, reason]) => ({
        id,
        state: "recovery_blocked" as const,
        reason,
      })),
      ...[...occupiedLinkedIds].map((id) => ({
        id,
        state: "active" as const,
        reason: "retained primary session has an active run",
        sessionKey: destinationById.get(id)!.session.key,
      })),
      ...ranking.choices.map((choice, index) => ({
        id: choice.id,
        state: index < slots ? "candidate" as const : "waiting_for_capacity" as const,
        reason: choice.reason,
      })),
    ];
    const skipReason = skipped.map((entry) => `${entry.id}: ${entry.reason}`).join("; ");
    return { pending, trackedCount: trackedInProgressCount([...tracked.values()]), otherCount, slots, skipped, admissions,
      ...(ranking.readiness === "unavailable"
        ? { reason: `readiness unavailable: ${ranking.readinessReason ?? "the ready set could not be read"}` }
        : skipReason ? { reason: skipReason } : {}),
    };
  }
