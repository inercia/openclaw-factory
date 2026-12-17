/**
 * ticket: when may a linked session be archived? (ob-3i5.34.4 / ob-3i5.34.7)
 *
 * The ticket decides whether the work still matters; the session's activity only
 * decides whether the conversation is safe to put away. Archival is reversible,
 * so unfinished work retains its primary session until verified closure or an
 * explicit operator cleanup, regardless of idle time.
 *
 * Everything here is pure: the sweeper reads the facts, this decides, and the
 * caller applies. Nothing infers ticket state from session state.
 */

export type TicketState =
  | "closed"
  | "gone"
  | "deferred"
  | "blocked"
  | "open"
  | "in_progress"
  | "pinned"
  | "hooked"
  | "unknown";

export interface ArchivableSessionFacts {
  /** Ticket state as the store reports it; `gone` means the id no longer exists. */
  readonly ticketState: TicketState;
  /** Whether the session currently runs a turn. */
  readonly hasActiveRun: boolean;
  /** Milliseconds since the last activity, when the row reported it. */
  readonly idleMs: number | undefined;
  /** Milliseconds since the session was created, when the row reported it. */
  readonly ageMs: number | undefined;
  /** The row already says archived. */
  readonly archived: boolean;
}

export interface ArchivePolicyConfig {
  /** Base idle window for a ticket that left active work. */
  readonly idleMinutes: number;
  /** Longer window for `blocked`, where a person may still be answering. */
  readonly blockedMinutes: number;
  /** An `open` ticket only archives once its session is older than this. */
  readonly openGraceMinutes: number;
}

export const DEFAULT_ARCHIVE_POLICY: ArchivePolicyConfig = {
  idleMinutes: 60,
  blockedMinutes: 240,
  openGraceMinutes: 10,
};

export type ArchiveDecision =
  | { readonly action: "archive"; readonly reason: string }
  | { readonly action: "skip"; readonly reason: string };

const MINUTE = 60_000;

/** States whose work is verifiably complete or no longer exists. */
const ARCHIVABLE: ReadonlySet<TicketState> = new Set<TicketState>([
  "closed",
  "gone",
]);

/**
 * One decision per linked session. Unknown facts never become an archive: a
 * missing idle measurement, an unreadable ticket state or an absent row leaves
 * the session alone and says why.
 */
export function decideArchive(
  facts: ArchivableSessionFacts,
  config: ArchivePolicyConfig = DEFAULT_ARCHIVE_POLICY,
): ArchiveDecision {
  if (facts.archived) return { action: "skip", reason: "already archived" };
  if (facts.hasActiveRun) return { action: "skip", reason: "active run" };
  if (!ARCHIVABLE.has(facts.ticketState)) {
    return { action: "skip", reason: `ticket ${facts.ticketState}` };
  }
  if (facts.idleMs === undefined) {
    return { action: "skip", reason: "idle time unknown" };
  }
  const windowMinutes =
    facts.ticketState === "blocked" ? config.blockedMinutes : config.idleMinutes;
  if (facts.idleMs < windowMinutes * MINUTE) {
    return {
      action: "skip",
      reason: `idle ${Math.round(facts.idleMs / MINUTE)}m < ${windowMinutes}m`,
    };
  }
  if (facts.ticketState === "open") {
    if (facts.ageMs === undefined) return { action: "skip", reason: "age unknown" };
    if (facts.ageMs < config.openGraceMinutes * MINUTE) {
      return { action: "skip", reason: "inside the open grace period" };
    }
  }
  return {
    action: "archive",
    reason:
      facts.ticketState === "gone"
        ? "ticket no longer exists"
        : `ticket ${facts.ticketState}, idle ${Math.round(facts.idleMs / MINUTE)}m`,
  };
}

/** Maps a native store status string to the policy's vocabulary. */
export function ticketStateOf(status: string | undefined): TicketState {
  switch (status) {
    case "closed":
    case "done":
      return "closed";
    case "deferred":
    case "blocked":
    case "open":
    case "in_progress":
    case "pinned":
    case "hooked":
      return status;
    default:
      return "unknown";
  }
}
