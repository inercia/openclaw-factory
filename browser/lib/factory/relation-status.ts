/**
 * Status of a ticket the drawer links to (ob-3i5.42).
 *
 * `bd show` reports a relation as id and title only, so the row cannot show the
 * state the way a child does. The status comes from two places, in this order:
 * the board snapshot, when the ticket is on it, and one read of the ticket itself
 * otherwise. Nothing is inferred: a relation whose read fails stays without a
 * status instead of borrowing a plausible one.
 */

import { fetchTicketRow, type TicketBodyClient } from "./body.ts";

export interface RelationStatusOptions {
  /** Reads allowed at once; the drawer shows a handful of relations at most. */
  readonly concurrency?: number;
  /** Stops the batch when the drawer moved on; late answers are dropped. */
  readonly isCancelled?: () => boolean;
}

/**
 * Resolves the native status of every id, reporting each answer as it arrives.
 *
 * `onResolved` receives `null` when the ticket could not be read: the row keeps its
 * title and stays navigable, and the reader never sees a guessed state.
 */
export async function resolveRelationStatuses(
  client: TicketBodyClient | null,
  ids: readonly string[],
  known: ReadonlyMap<string, string>,
  onResolved: (id: string, status: string | null) => void,
  options: RelationStatusOptions = {},
): Promise<void> {
  const cancelled = () => options.isCancelled?.() === true;
  const pending: string[] = [];
  for (const id of ids) {
    const status = known.get(id);
    if (status !== undefined) onResolved(id, status);
    else pending.push(id);
  }
  if (!pending.length) return;
  if (!client) {
    for (const id of pending) onResolved(id, null);
    return;
  }
  const concurrency = Math.min(Math.max(options.concurrency ?? 3, 1), pending.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < pending.length) {
      const id = pending[cursor++];
      if (id === undefined || cancelled()) return;
      try {
        const row = await fetchTicketRow(client, id);
        if (!cancelled()) onResolved(id, row.status);
      } catch {
        if (!cancelled()) onResolved(id, null);
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, worker));
}
