/**
 * Translation layer between the native Factory read surface and the Workboard
 * presentation that this plugin reuses.
 *
 * This is the only module allowed to know both vocabularies. Everything else in
 * `browser/` speaks either the `factory.viewer.*` payloads or the Workboard card
 * contract, never both.
 *
 * Two vocabularies must not leak into components: bd statuses are seven
 * (`open`, `in_progress`, `blocked`, `deferred`, `closed`, `pinned`, `hooked`),
 * while the reused presentation expects its nine-column workflow. The mapping
 * below is the single place where that difference is resolved. Lossy pairs keep
 * the original value in `card.factory.status` so nothing is lost for the detail
 * panel or a later write.
 */

import { FACTORY_STATUSES } from "../workboard/types.ts";
import type {
  FactoryBoardSummary,
  FactoryCard,
  FactoryListResult,
  FactoryPriority,
  FactoryStatus,
} from "../workboard/types.ts";
import type { TicketChild } from "./body.ts";
import type { ViewerBoard, ViewerRow, ViewerSnapshot } from "./types.ts";

/**
 * ticket: the store status is the column status. There is no translation left, so
 * an unknown status is a contract violation and fails loudly instead of landing
 * in a guessed column.
 */
export function columnForStatus(status: string): FactoryStatus {
  const normalized = status.trim();
  if (!normalized) throw new UnmappedTicketError(status, "status");
  return normalized as FactoryStatus;
}

/** Priority number (bd is 0..4, 0 highest) to the presentation scale. */
const PRIORITY_TO_LABEL: Readonly<Record<number, FactoryPriority>> = {
  0: "urgent",
  1: "high",
  2: "normal",
  3: "low",
  4: "low",
};

/** Board order: the same list the contract declares, kept for callers that need it. */
export const FACTORY_STATUS_ORDER: readonly string[] = FACTORY_STATUSES;

export class UnmappedTicketError extends Error {
  constructor(readonly value: string, field: "status" | "priority") {
    super(`Unmapped ticket ${field}: ${value}`);
    this.name = "UnmappedTicketError";
  }
}

export function priorityLabel(priority: number): FactoryPriority {
  const label = PRIORITY_TO_LABEL[priority];
  if (!label) throw new UnmappedTicketError(String(priority), "priority");
  return label;
}

function epoch(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * One viewer row as a presentation card. `position` is the row index inside the
 * workspace snapshot, which is the only ordering the read surface guarantees.
 */
export function toCard(row: ViewerRow, position: number, boardId?: string): FactoryCard {
  // Delivery evidence identifies retained lineage; it is not proof that the
  // session still has a live, openable row. Only an explicit legacy row key
  // may reach the card, and the session resolver still has to validate it.
  const sessionKey = row.sessionKey;
  return {
    id: row.id,
    title: row.title,
    status: columnForStatus(row.status),
    priority: priorityLabel(row.priority),
    priorityValue: row.priority,
    labels: [...row.labels],
    ...(row.assignee ? { agentId: row.assignee } : {}),
    ...(sessionKey ? { sessionKey } : {}),
    position,
    createdAt: epoch(row.createdAt),
    updatedAt: epoch(row.updatedAt),
    ...(row.closedAt ? { completedAt: epoch(row.closedAt) } : {}),
    metadata: {
      ...(row.delivery ? { delivery: row.delivery } : {}),
      tickets: {
        status: row.status,
        type: row.issueType,
        ...(row.parentId ? { parentId: row.parentId } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        ...(row.workdir ? { workdir: row.workdir } : {}),
        ...(row.repository ? { repository: row.repository } : {}),
        ...(row.worktree ? { worktree: row.worktree } : {}),
        ...(row.worktreeBranch ? { worktreeBranch: row.worktreeBranch } : {}),
        ...(row.worktreeMode ? { worktreeMode: row.worktreeMode } : {}),
        ...(row.integrationChoice ? { integrationChoice: row.integrationChoice } : {}),
        ...(row.integrationChoiceError ? { integrationChoiceError: row.integrationChoiceError } : {}),
        ...(row.requireVerification !== undefined
          ? { requireVerification: row.requireVerification }
          : {}),
        ...(row.requireIntegration !== undefined
          ? { requireIntegration: row.requireIntegration }
          : {}),
        ...(row.requirementError ? { requirementError: row.requirementError } : {}),
        ...(row.worktreeBaseRef ? { worktreeBaseRef: row.worktreeBaseRef } : {}),
        ...(row.worktreeName ? { worktreeName: row.worktreeName } : {}),
        ...(row.manualOnly === true ? { manualOnly: true } : {}),
        ...(row.integrationOverride ? { integrationOverride: row.integrationOverride } : {}),
        ...(row.schedulerToken ? { schedulerToken: row.schedulerToken } : {}),
        ...(row.closedAt ? { closedAt: epoch(row.closedAt) } : {}),
        ...(row.dependencies?.length ? { dependencies: [...row.dependencies] } : {}),
        ...(boardId ? { boardId } : {}),
        dependencyCount: row.dependencyCount,
        dependentCount: row.dependentCount,
        commentCount: row.commentCount,
      },
    },
  };
}

/**
 * A ticket resolved by id rather than by the board order (ob-3i5.40).
 *
 * The detail drawer opens factory the snapshot does not carry, so there is no
 * position to inherit: the card stands alone and the board keeps its own
 * ordering.
 */
export function detachedCard(row: ViewerRow): FactoryCard {
  return toCard(row, 0);
}

/** A child of an epic, once the presentation vocabulary can name its state. */
export interface TicketChildView {
  readonly id: string;
  readonly title: string;
  readonly status: FactoryStatus;
  readonly issueType: string;
  readonly priority: number;
}

/**
 * A child row as the drawer can render it, or null when the store reports a
 * status or priority this build cannot place. The viewer shows the children it
 * can name and never invents a column for the rest.
 */
export function toChildView(child: TicketChild): TicketChildView | null {
  if (!child.status.trim()) return null;
  if (!PRIORITY_TO_LABEL[child.priority]) return null;
  return {
    id: child.id,
    title: child.title,
    status: child.status as FactoryStatus,
    issueType: child.issueType,
    priority: child.priority,
  };
}

/** Every card of a snapshot, with stable positions and their board attribution. */
export function toCards(snapshot: ViewerSnapshot): FactoryCard[] {
  const cards: FactoryCard[] = [];
  for (const board of snapshot.boards) {
    for (const column of board.columns) {
      for (const row of column.issues) {
        cards.push(toCard(row, cards.length, board.key));
      }
    }
  }
  for (const row of snapshot.unfiled) {
    cards.push(toCard(row, cards.length));
  }
  return cards;
}

export function toBoardSummary(board: ViewerBoard): FactoryBoardSummary {
  const byStatus: Partial<Record<FactoryStatus, number>> = {};
  let total = 0;
  for (const column of board.columns) {
    // Count each ticket by its own status: the column is a rendering grouping and
    // must not be able to hide a ticket whose status differs from its column.
    for (const issue of column.issues) {
      const mapped = columnForStatus(issue.status);
      byStatus[mapped] = (byStatus[mapped] ?? 0) + 1;
      total += 1;
    }
  }
  const done = byStatus.closed ?? 0;
  return {
    id: board.key,
    kind: "cards",
    name: board.name,
    ...(board.icon ? { icon: board.icon } : {}),
    ...(board.color ? { color: board.color } : {}),
    total,
    active: total - done,
    archived: 0,
    byStatus,
    ...(board.updatedAt ? { updatedAt: epoch(board.updatedAt) } : {}),
  };
}

export function toBoards(snapshot: ViewerSnapshot): FactoryBoardSummary[] {
  const boards = snapshot.boards.map(toBoardSummary);
  if (snapshot.unfiled.length > 0) {
    boards.push({
      id: "unfiled",
      kind: "cards",
      name: "Unfiled",
      total: snapshot.unfiled.length,
      active: snapshot.unfiled.length,
      archived: 0,
      byStatus: {},
    });
  }
  return boards;
}

/** The list payload the ported loader expects, served from one snapshot. */
export function toListResult(snapshot: ViewerSnapshot): FactoryListResult & {
  boards: FactoryBoardSummary[];
  generation: number;
  projectId?: string;
  storeSchemaVersion?: number;
  doltMode?: string;
  counts?: ViewerSnapshot["counts"];
  capturedAt: string;
  refreshedAt: string;
  health: ViewerSnapshot["health"];
  source?: ViewerSnapshot["source"];
  ageMs?: number;
  readyIds?: readonly string[];
  readyExplanations?: ViewerSnapshot["readyExplanations"];
  readyError?: { readonly code: string; readonly message: string };
  delivery?: ViewerSnapshot["delivery"];
  deliveryError?: ViewerSnapshot["deliveryError"];
  partialError?: string;
} {
  // A stale board cannot prove readiness, and an absent set is the same fact:
  // the scheduler must be told, not handed an empty eligible set.
  const readyIds = snapshot.health === "ok" ? snapshot.readyIds : undefined;
  const readyError = readyIds
    ? undefined
    : snapshot.health !== "ok"
      ? { code: "stale_snapshot", message: "The board snapshot is not fresh" }
      : (snapshot.readyError ?? {
          code: "ready_unavailable",
          message: "The blocker-aware ready set could not be read",
        });
  const cards = toCards(snapshot);
  const observed = [...new Set(cards.map((card) => card.status))];
  const known = new Set<string>(FACTORY_STATUSES);
  const custom = observed.filter((status) => !known.has(status)).sort();
  const reviewEnabled =
    snapshot.delivery?.status === "initialized" &&
    snapshot.delivery.policy?.review.required === true;
  const statuses = FACTORY_STATUSES.flatMap((status) => {
    if (status === "in_review" && !reviewEnabled && !observed.includes(status)) return [];
    if (status === "closed") return [...custom, status];
    return [status];
  });
  return {
    cards,
    // The workspace the read came from: callers scope their own state by it.
    ...(snapshot.workspaceId ? { workspaceId: snapshot.workspaceId } : {}),
    statuses,
    nextCursor: undefined,
    boards: toBoards(snapshot),
    generation: snapshot.generation,
    ...(snapshot.projectId ? { projectId: snapshot.projectId } : {}),
    ...(snapshot.storeSchemaVersion !== undefined ? { storeSchemaVersion: snapshot.storeSchemaVersion } : {}),
    ...(snapshot.doltMode ? { doltMode: snapshot.doltMode } : {}),
    ...(snapshot.counts ? { counts: snapshot.counts } : {}),
    capturedAt: snapshot.capturedAt,
    refreshedAt: snapshot.refreshedAt,
    health: snapshot.health,
    ...(snapshot.source ? { source: snapshot.source } : {}),
    ...(snapshot.ageMs !== undefined ? { ageMs: snapshot.ageMs } : {}),
    ...(snapshot.delivery ? { delivery: snapshot.delivery } : {}),
    ...(snapshot.deliveryError ? { deliveryError: snapshot.deliveryError } : {}),
    ...(snapshot.partialError
      ? { partialError: snapshot.partialError }
      : snapshot.lastError
        ? { partialError: snapshot.lastError.message }
        : {}),
    ...(readyIds ? { readyIds: [...readyIds] } : {}),
    ...(readyIds && snapshot.readyExplanations
      ? { readyExplanations: snapshot.readyExplanations.map((entry) => ({ ...entry })) }
      : {}),
    ...(readyError ? { readyError } : {}),
  };
}

export class WritesNotEnabledError extends Error {
  readonly code = "WRITES_DISABLED";

  constructor(readonly method: string) {
    super(`Writes are not enabled: ${method}`);
    this.name = "WritesNotEnabledError";
  }
}
