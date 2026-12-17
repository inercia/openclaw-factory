/**
 * Check-ins for quiet scheduler sessions.
 *
 * This module only decides; nothing here messages, polls, closes or launches.
 * That separation is the point: the
 * rules can be reviewed and tested before any effect exists.
 *
 * The safety rule that shapes everything: **unknown activity is not idleness.**
 * With no permitted activity signal, nothing qualifies.
 */

export interface CheckInConfig {
  readonly enabled: boolean;
  /** Inactivity threshold in milliseconds. */
  readonly afterMs: number;
  /** Minimum gap between two check-ins for the same ticket. */
  readonly cooldownMs: number;
  /** How many times a ticket may ever be asked. */
  readonly maxPerTicket: number;
}

export const DEFAULT_CHECK_IN_CONFIG: CheckInConfig = {
  enabled: false,
  afterMs: 90 * 60_000,
  cooldownMs: 60 * 60_000,
  maxPerTicket: 2,
};

/** One ticket this scheduler owns, with what the viewer knows about it. */
export interface CheckInCandidate {
  readonly ticketId: string;
  readonly status: string;
  /** Session key linked through the ticket metadata, never guessed. */
  readonly sessionKey?: string;
  /** Ownership token written by this scheduler. */
  readonly schedulerToken?: string;
  /**
   * Last activity the host reports for that session, in epoch ms. Absent means
   * unknown, and unknown is not idle.
   */
  readonly lastActivityAt?: number;
}

/** What happened for one ticket so far. Keyed by ticket, scoped to its session. */
export interface CheckInRecord {
  readonly ticketId: string;
  readonly sessionKey: string;
  readonly sentAt: number;
  readonly count: number;
}

export interface CheckInDecision {
  readonly candidates: readonly string[];
  readonly skipped: readonly { readonly ticketId: string; readonly reason: string }[];
}

/**
 * Which owned, linked, still-in_progress factory have been quiet long enough to
 * deserve one bounded question.
 */
export function planCheckIns(input: {
  readonly config: CheckInConfig;
  readonly candidates: readonly CheckInCandidate[];
  readonly history: readonly CheckInRecord[];
  readonly now: number;
  /** Check-ins follow the scheduler: paused means paused. */
  readonly paused?: boolean;
}): CheckInDecision {
  if (!input.config.enabled) {
    return {
      candidates: [],
      skipped: input.candidates.map((candidate) => ({
        ticketId: candidate.ticketId,
        reason: "check-ins disabled",
      })),
    };
  }
  if (input.paused) {
    return {
      candidates: [],
      skipped: input.candidates.map((candidate) => ({
        ticketId: candidate.ticketId,
        reason: "scheduler paused",
      })),
    };
  }

  const history = new Map(input.history.map((record) => [record.ticketId, record]));
  const candidates: string[] = [];
  const skipped: { ticketId: string; reason: string }[] = [];

  for (const candidate of [...input.candidates].sort((left, right) =>
    left.ticketId.localeCompare(right.ticketId),
  )) {
    const skip = (reason: string) => skipped.push({ ticketId: candidate.ticketId, reason });

    if (!candidate.schedulerToken) {
      skip("not owned by this scheduler");
      continue;
    }
    if (candidate.status !== "in_progress") {
      skip("ticket left in_progress");
      continue;
    }
    if (!candidate.sessionKey) {
      skip("no linked session");
      continue;
    }
    if (candidate.lastActivityAt === undefined) {
      // The rule that makes this feature safe to ship unwired.
      skip("activity unknown");
      continue;
    }
    if (input.now - candidate.lastActivityAt < input.config.afterMs) {
      skip("still active");
      continue;
    }
    const previous = history.get(candidate.ticketId);
    if (previous && previous.sessionKey !== candidate.sessionKey) {
      // A different session is a different conversation: start clean.
      candidates.push(candidate.ticketId);
      continue;
    }
    if (previous && previous.count >= input.config.maxPerTicket) {
      skip("check-in limit reached");
      continue;
    }
    if (previous && input.now - previous.sentAt < input.config.cooldownMs) {
      skip("cooling down");
      continue;
    }
    candidates.push(candidate.ticketId);
  }

  return { candidates, skipped };
}

/**
 * Records a sent check-in. The cooldown is per ticket, the maximum is per ticket,
 * and the count survives a restart because the caller persists these records.
 */
export function recordCheckIn(
  history: readonly CheckInRecord[],
  sent: { readonly ticketId: string; readonly sessionKey: string; readonly at: number },
): CheckInRecord[] {
  const next = history.filter((record) => record.ticketId !== sent.ticketId);
  const previous = history.find((record) => record.ticketId === sent.ticketId);
  const count =
    previous && previous.sessionKey === sent.sessionKey ? previous.count + 1 : 1;
  next.push({ ticketId: sent.ticketId, sessionKey: sent.sessionKey, sentAt: sent.at, count });
  return next.sort((left, right) => left.ticketId.localeCompare(right.ticketId));
}

/** Forgets factory that are no longer in_progress or no longer ours. */
export function pruneCheckIns(
  history: readonly CheckInRecord[],
  candidates: readonly CheckInCandidate[],
): CheckInRecord[] {
  const live = new Set(
    candidates
      .filter(
        (candidate) =>
          candidate.status === "in_progress" &&
          Boolean(candidate.schedulerToken) &&
          Boolean(candidate.sessionKey),
      )
      .map((candidate) => candidate.ticketId),
  );
  return history.filter((record) => live.has(record.ticketId));
}
