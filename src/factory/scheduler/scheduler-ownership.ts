/**
 * Scheduler ownership, rebuilt from the store (ob-3i5.26.2).
 *
 * The coordinator may be restarted by a plugin reload at any time, and a second
 * window may think it is in charge. Neither may launch the same ticket twice, so
 * ownership is not kept in memory: it is written on the ticket before the launch
 * and read back when the coordinator starts.
 *
 * Two facts decide this module:
 * - The store is the only durable thing both sides can see.
 * - `bd` metadata is a flat key/value map, so ownership is one key
 *   (`factory.scheduler`) holding a token this scheduler generated.
 *
 * Everything here is pure: parse, decide, and describe the write. The caller
 * performs it.
 */

/** Metadata key that marks a ticket as belonging to a scheduler launch. */
export const SCHEDULER_METADATA_KEY = "factory.scheduler";

export interface ManagedTicket {
  readonly id: string;
  readonly token: string;
  readonly sessionKey?: string;
}

export interface OwnershipRow {
  readonly id: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

const TOKEN_PATTERN = /^[A-Za-z0-9:._-]{3,200}$/;

/** A token that names one launch attempt, not one ticket. */
export function schedulerToken(seed: string): string {
  const trimmed = seed.trim();
  if (!TOKEN_PATTERN.test(trimmed)) {
    throw new Error("A scheduler token must be 3-200 characters of [A-Za-z0-9:._-]");
  }
  return trimmed;
}

/** What the store says about ownership, including a stale or foreign token. */
export function managedFactory(rows: readonly OwnershipRow[]): ManagedTicket[] {
  const managed: ManagedTicket[] = [];
  for (const row of rows) {
    const raw = row.metadata?.[SCHEDULER_METADATA_KEY];
    if (typeof raw !== "string" || !TOKEN_PATTERN.test(raw)) continue;
    managed.push({
      id: row.id,
      token: raw,
    });
  }
  return managed.sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * Whether this coordinator may take the ticket now. A ticket owned by another token
 * is skipped, not retried: the owner is either running it or will release it.
 */
export function claimDecision(
  row: OwnershipRow,
  token: string,
): { readonly take: boolean; readonly reason?: string } {
  const raw = row.metadata?.[SCHEDULER_METADATA_KEY];
  if (raw === token) return { take: false, reason: "already ours" };
  if (typeof raw === "string" && TOKEN_PATTERN.test(raw)) {
    return { take: false, reason: "owned by another launch" };
  }
  return { take: true };
}

/**
 * The order that keeps a restart safe: write the ownership first, then claim,
 * then launch. A crash between any two steps leaves a ticket that says "owned but
 * not running", which the next start sees and reclaims through the lease, never
 * a second launch.
 */
export function launchSteps(input: {
  readonly id: string;
  readonly token: string;
}): readonly {
  readonly kind: "scheduler" | "start" | "session";
  readonly id: string;
}[] {
  schedulerToken(input.token);
  return [
    { kind: "scheduler", id: input.id },
    { kind: "start", id: input.id },
    { kind: "session", id: input.id },
  ];
}

/** Releasing the slot: clear the ownership after the session is archived. */
export function releaseStep(input: { readonly id: string }) {
  return { kind: "scheduler" as const, id: input.id, token: "" };
}
