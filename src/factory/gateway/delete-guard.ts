/**
 * Ancestry guard for ticket deletion.
 *
 * A closed ticket is only eligible to leave the store when every ancestor is
 * closed too. Deleting a child of an open epic truncates the epic's record and
 * leaves dependency edges pointing at an id that no longer exists; the cleanup
 * may only do that behind an explicit opt-in.
 *
 * The walk reads one ticket at a time through the repository seam, so it stays
 * independent of the CLI and testable with a fake reader. An unreadable or
 * cyclic chain is blocking, never silently treated as closed.
 */

/** The fields the ancestry walk needs from one ticket. */
export interface DeleteAncestryRow {
  readonly id: string;
  readonly status: string;
  /** Parent ticket, when the store reports one. */
  readonly parentId?: string;
}

/** Reads one ticket, or null when the store does not have it. */
export type DeleteAncestryRead = (id: string) => Promise<DeleteAncestryRow | null>;

export interface BlockingAncestor {
  readonly id: string;
  /** Observed status; null when the ancestor is absent, unreadable or cyclic. */
  readonly status: string | null;
}

/** A hierarchy deeper than this is unproven, so it blocks the delete. */
const MAX_ANCESTOR_DEPTH = 32;

const CLOSED = "closed";

/**
 * The first ancestor that is not closed, starting at `parentId`.
 *
 * Returns null when the whole chain is closed or when there is no parent.
 */
export async function findOpenAncestor(
  parentId: string | undefined,
  read: DeleteAncestryRead,
): Promise<BlockingAncestor | null> {
  const seen = new Set<string>();
  let current = parentId;
  let depth = 0;
  while (current && depth < MAX_ANCESTOR_DEPTH) {
    if (seen.has(current)) return { id: current, status: null };
    seen.add(current);
    const row = await read(current);
    if (!row) return { id: current, status: null };
    if (row.status !== CLOSED) return { id: row.id, status: row.status };
    current = row.parentId;
    depth += 1;
  }
  return current ? { id: current, status: null } : null;
}

/** The message a refused delete shows, naming the blocking ancestor. */
export function openAncestorMessage(issueId: string, ancestor: BlockingAncestor): string {
  const state = ancestor.status ?? "unknown";
  return `Skipped ${issueId}: parent ${ancestor.id} is still ${state}`;
}
