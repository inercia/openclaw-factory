/**
 * ticket: the cleanup menu deletes completed factory (ob-3i5.25).
 *
 * The scope is deliberately not "what you can see". A destructive action must
 * not shrink because someone typed in the search box or filtered by assignee:
 * the scope is the selected board, or every board when All boards is selected,
 * and the only other rule is what "completed" means.
 *
 * Completed is the canonical closed status, never a column position or a label.
 * Closed epics are targets like any other closed ticket, but a closed child of
 * an epic that is still open is not: deleting it leaves the epic's record
 * incomplete and its dependency edges dangling.
 */

/** The smallest card shape this decision needs. */
export interface CleanupCandidate {
  readonly id: string;
  readonly status: string;
  readonly updatedAt: number;
  readonly type?: string;
  readonly boardId?: string;
  readonly archived?: boolean;
  /** Parent ticket, when the snapshot carries the hierarchy. */
  readonly parentId?: string;
}

export const ALL_BOARDS = "__all__";

const CLOSED = "closed";
/** A hierarchy deeper than this is reported as unproven, never guessed. */
const MAX_ANCESTOR_DEPTH = 32;

export interface CleanupOptions {
  /**
   * Include closed children of an epic that is still open. Off by default: an
   * open epic still owns them, so deleting one leaves an incomplete record.
   */
  readonly includeOpenEpicChildren?: boolean;
}

/**
 * Cards the cleanup would delete: closed, not archived, and inside
 * the selected board (or any board when the filter means all of them).
 */
export function cleanupCandidates<T extends CleanupCandidate>(
  cards: readonly T[],
  boardFilter: string,
): T[] {
  const allBoards = !boardFilter || boardFilter === ALL_BOARDS;
  return cards.filter((card) => {
    if (card.status !== CLOSED) return false;
    if (card.archived) return false;
    if (!allBoards && card.boardId !== boardFilter) return false;
    return true;
  });
}

/** What the confirmation tells the reader before anything is deleted. */
export function cleanupScopeLabel(
  boardFilter: string,
  boardName: (id: string) => string,
): string {
  return !boardFilter || boardFilter === ALL_BOARDS
    ? "every board"
    : `the board "${boardName(boardFilter)}"`;
}

/** One deletion, with the state it was rendered from as the guard. */
export interface CleanupTarget {
  readonly id: string;
  readonly expectedUpdatedAt: number;
}

/** A closed ticket the cleanup keeps because an ancestor is not closed. */
export interface CleanupSkip {
  readonly id: string;
  readonly ancestorId: string;
  /** Status seen for the blocking ancestor; null when it is not loaded. */
  readonly ancestorStatus: string | null;
}

export interface CleanupPlan {
  readonly targets: readonly CleanupTarget[];
  readonly skippedOpenAncestor: readonly CleanupSkip[];
}

/**
 * The first ancestor that is not closed, walking the parent chain.
 *
 * An ancestor the snapshot does not carry is blocking, not absent: eligibility
 * must be proven, and a chain longer than the cap is reported as unproven.
 */
function openAncestorOf(
  candidate: CleanupCandidate,
  byId: ReadonlyMap<string, CleanupCandidate>,
): CleanupSkip | null {
  const seen = new Set<string>([candidate.id]);
  let parentId = candidate.parentId;
  let depth = 0;
  while (parentId && depth < MAX_ANCESTOR_DEPTH) {
    if (seen.has(parentId)) {
      return { id: candidate.id, ancestorId: parentId, ancestorStatus: null };
    }
    seen.add(parentId);
    const parent = byId.get(parentId);
    if (!parent) {
      return { id: candidate.id, ancestorId: parentId, ancestorStatus: null };
    }
    if (parent.status !== CLOSED) {
      return { id: candidate.id, ancestorId: parent.id, ancestorStatus: parent.status };
    }
    parentId = parent.parentId;
    depth += 1;
  }
  if (parentId) {
    return { id: candidate.id, ancestorId: parentId, ancestorStatus: null };
  }
  return null;
}

/**
 * What the cleanup would do now: delete the eligible closed tickets and keep
 * the ones an open epic still owns, naming the blocking ancestor.
 */
export function planCleanup(
  cards: readonly CleanupCandidate[],
  boardFilter: string,
  options: CleanupOptions = {},
): CleanupPlan {
  const byId = new Map(cards.map((card) => [card.id, card]));
  const targets: CleanupTarget[] = [];
  const skippedOpenAncestor: CleanupSkip[] = [];
  for (const card of cleanupCandidates(cards, boardFilter)) {
    if (!options.includeOpenEpicChildren) {
      const skip = openAncestorOf(card, byId);
      if (skip) {
        skippedOpenAncestor.push(skip);
        continue;
      }
    }
    targets.push({ id: card.id, expectedUpdatedAt: card.updatedAt });
  }
  return { targets, skippedOpenAncestor };
}

export function cleanupTargets(cards: readonly CleanupCandidate[], boardFilter: string): CleanupTarget[] {
  return [...planCleanup(cards, boardFilter).targets];
}

export interface CleanupOutcome {
  readonly deleted: number;
  readonly failed: { readonly id: string; readonly reason: string }[];
  /** Set when the run stopped before every target was attempted. */
  readonly halted?: CleanupHalt;
}

/** Why a run stopped early, and the targets it never attempted. */
export interface CleanupHalt {
  readonly reason: string;
  readonly remaining: readonly string[];
}

export interface CleanupRunOptions {
  /**
   * Asked before each deletion. A reason stops the run there: the remaining
   * targets are reported instead of being deleted against a different store.
   */
  readonly halt?: () => string | null;
}

/** Deletes sequentially and reports what happened; never hides a failure. */
export async function runCleanup(
  targets: readonly CleanupTarget[],
  remove: (target: CleanupTarget) => Promise<unknown>,
  options: CleanupRunOptions = {},
): Promise<CleanupOutcome> {
  const failed: { id: string; reason: string }[] = [];
  let deleted = 0;
  for (const [index, target] of targets.entries()) {
    const reason = options.halt?.();
    if (reason) {
      return {
        deleted,
        failed,
        halted: { reason, remaining: targets.slice(index).map((entry) => entry.id) },
      };
    }
    try {
      await remove(target);
      deleted += 1;
    } catch (error) {
      failed.push({
        id: target.id,
        reason: error instanceof Error && error.message ? error.message : "delete failed",
      });
    }
  }
  return { deleted, failed };
}

/** One dependency edge as the snapshot reports it. */
export interface CleanupDependencyEdge {
  readonly issueId: string;
  readonly dependsOnId: string;
  readonly type?: string;
}

/** The smallest card shape the edge check needs. */
export interface CleanupEdgeCard {
  readonly id: string;
  readonly dependencies?: readonly CleanupDependencyEdge[];
}

/**
 * Dependency edges that still point at a deleted ticket.
 *
 * Deleting a ticket purges its own edges; an edge owned by a surviving ticket
 * that names the deleted id is dangling and would widen the ready set.
 */
export function danglingDependencyEdges(
  cards: readonly CleanupEdgeCard[],
  deletedIds: Iterable<string>,
): CleanupDependencyEdge[] {
  const deleted = new Set(deletedIds);
  const dangling: CleanupDependencyEdge[] = [];
  for (const card of cards) {
    for (const edge of card.dependencies ?? []) {
      if (deleted.has(edge.dependsOnId) && !deleted.has(edge.issueId)) {
        dangling.push(edge);
      }
    }
  }
  return dangling;
}
