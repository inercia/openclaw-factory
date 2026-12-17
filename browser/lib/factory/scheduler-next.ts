/**
 * One-shot Next.
 *
 * "Next" is a single dispatch attempt, not a scheduler: it runs one pass with
 * `maxLaunches: 1` through the same function the automatic loop uses, and it
 * never starts a timer or refills after the launch. That is the whole point —
 * eligibility, board/workspace scope, ordering, assignment and duplicate
 * prevention must not grow a second opinion here.
 *
 * Two guards make it safe next to the automatic loop:
 * - The shared launch gate (scheduler-gate.ts) lets exactly one of them be
 *   inside a pass, so a click that races Play cannot launch the same slot twice.
 * - A launch whose outcome is unknown is remembered and excluded until the
 *   operator clears it or the page reloads: a lost response is not a licence to
 *   create the session again.
 */

import type { ExecutorClient, LaunchRecord, WorkspacePlanSource } from "./scheduler-executor.ts";
import type { LaunchGate } from "./scheduler-gate.ts";
import { runTicketDrivenPass, type PassCard } from "./scheduler-pass.ts";
import type { LaunchReservation, TrackedTicket } from "./scheduler-lifecycle.ts";
import type { SessionLinkIndex } from "./scheduler-discovery.ts";
import type { ParkedWorktreeReservation } from "../../../src/shared/scheduler-ranking.ts";

export type NextStatus = "launched" | "none" | "busy" | "failed";

export interface NextResult {
  readonly status: NextStatus;
  /** Operator-facing explanation; never empty. */
  readonly reason: string;
  readonly launch?: LaunchRecord;
  /** The ticket whose launch may have created a session; do not retry blindly. */
  readonly uncertainTicket?: string;
  readonly skipped?: readonly { readonly id: string; readonly reason: string }[];
}

export interface NextParams {
  readonly client: ExecutorClient;
  readonly workspaceId: string | undefined;
  readonly capacity: number;
  readonly noCheckoutMaxConcurrent?: number;
  readonly boardFilter: string;
  readonly cards: readonly PassCard[];
  readonly tracked: Map<string, TrackedTicket>;
  readonly reservations: Map<string, LaunchReservation>;
  /** The scheduler token, so an automatic pass can adopt this launch. */
  readonly token: string;
  readonly group?: string;
  /** Workspace policy and verifier; absent keeps the agent default. */
  readonly workspace?: WorkspacePlanSource;
  readonly now: number;
  readonly readyIds?: readonly string[];
  readonly readyError?: string;
  readonly knownAgentIds?: readonly string[] | null;
  readonly links?: SessionLinkIndex;
  readonly parked?: readonly ParkedWorktreeReservation[];
  readonly reservationMs?: number;
  /** Factory with an unresolved launch; they are not selected again. */
  readonly uncertain?: readonly string[];
  /** True while the automatic loop is playing: Next refuses instead of racing it. */
  readonly automaticRunning?: boolean;
  /** Shared with the automatic pass; absent only in tests that do not race. */
  readonly gate?: LaunchGate;
}

const busy = (reason: string): NextResult => ({ status: "busy", reason });

/**
 * One dispatch attempt. At most one session is created; zero eligible factory
 * create none and say why. It never schedules another attempt.
 */
export async function runNextOnce(params: NextParams): Promise<NextResult> {
  if (params.automaticRunning) return busy("automatic scheduling is running");
  const gate = params.gate;
  if (gate && !gate.tryAcquire("next")) return busy("a launch is already in progress");
  try {
    const result = await runTicketDrivenPass({
      client: params.client,
      workspaceId: params.workspaceId,
      capacity: params.capacity,
      ...(params.noCheckoutMaxConcurrent !== undefined
        ? { noCheckoutMaxConcurrent: params.noCheckoutMaxConcurrent }
        : {}),
      boardFilter: params.boardFilter,
      cards: params.cards,
      tracked: params.tracked,
      reservations: params.reservations,
      token: params.token,
      ...(params.group ? { group: params.group } : {}),
      ...(params.workspace ? { workspace: params.workspace } : {}),
      now: params.now,
      readyIds: params.readyIds,
      readyError: params.readyError,
      maxLaunches: 1,
      ...(params.knownAgentIds !== undefined ? { knownAgentIds: params.knownAgentIds } : {}),
      ...(params.links ? { links: params.links } : {}),
      ...(params.parked?.length ? {
        parked: new Map(params.parked.map((entry) => [entry.ticketId, entry])),
      } : {}),
      ...(params.reservationMs !== undefined ? { reservationMs: params.reservationMs } : {}),
      ...(params.uncertain?.length ? { excluded: params.uncertain } : {}),
    });
    const skipped = result.skipped ?? [];
    const launch = result.launched[0];
    if (launch) {
      return { status: "launched", reason: `launched ${launch.id}`, launch, skipped };
    }
    const failure = result.failed[0];
    if (failure) {
      return {
        status: "failed",
        reason: failure.reason,
        ...(failure.uncertain ? { uncertainTicket: failure.id } : {}),
        skipped,
      };
    }
    return { status: "none", reason: result.reason ?? "no eligible ticket", skipped };
  } finally {
    gate?.release("next");
  }
}

export interface NextActionDeps {
  readonly client: ExecutorClient;
  readonly workspaceId: () => string | undefined;
  readonly capacity: () => number;
  readonly noCheckoutMaxConcurrent?: () => number | undefined;
  readonly boardFilter: () => string;
  readonly cards: () => readonly PassCard[];
  readonly tracked: Map<string, TrackedTicket>;
  readonly reservations: Map<string, LaunchReservation>;
  readonly token: string;
  readonly group?: () => string | undefined;
  /** Rebuilt per attempt from the live capability, like the group. */
  readonly workspace?: () => WorkspacePlanSource | undefined;
  readonly knownAgentIds?: () => readonly string[] | null;
  /** Rebuilt per attempt, exactly as the automatic pass does. */
  readonly links?: () => Promise<SessionLinkIndex | undefined>;
  readonly parked?: () => readonly ParkedWorktreeReservation[] | undefined;
  readonly automaticRunning: () => boolean;
  readonly gate: LaunchGate;
  readonly reservationMs?: number;
  readonly now?: () => number;
  readonly readyIds?: () => readonly string[] | undefined;
  readonly readyError?: () => string | undefined;
}

export interface NextAction {
  /** One attempt. Concurrent calls share the in-flight attempt instead of adding one. */
  run(): Promise<NextResult>;
  running(): boolean;
  /** Factory an uncertain attempt left out of selection. */
  uncertain(): readonly string[];
  /** Operator decision: allow this ticket to be selected again. */
  clearUncertain(ticketId: string): void;
}

export function createNextAction(deps: NextActionDeps): NextAction {
  const uncertain = new Set<string>();
  let pending: Promise<NextResult> | undefined;

  const execute = async (): Promise<NextResult> => {
    let links: SessionLinkIndex | undefined;
    if (deps.links) {
      try {
        links = await deps.links();
      } catch {
        // An unreadable listing leaves the link state unknown; the pass keeps
        // its ticket-metadata fallback and never assumes a ticket is free.
        links = undefined;
      }
    }
    const parked = deps.parked?.();
    try {
      const result = await runNextOnce({
        client: deps.client,
        workspaceId: deps.workspaceId(),
        capacity: deps.capacity(),
        ...(deps.noCheckoutMaxConcurrent?.() !== undefined
          ? { noCheckoutMaxConcurrent: deps.noCheckoutMaxConcurrent!() }
          : {}),
        boardFilter: deps.boardFilter(),
        cards: deps.cards(),
        readyIds: deps.readyIds?.(),
        readyError: deps.readyError?.(),
        tracked: deps.tracked,
        reservations: deps.reservations,
        token: deps.token,
        ...(deps.group?.() ? { group: deps.group() } : {}),
        ...(deps.workspace?.() ? { workspace: deps.workspace() } : {}),
        now: deps.now ? deps.now() : Date.now(),
        automaticRunning: deps.automaticRunning(),
        gate: deps.gate,
        ...(deps.knownAgentIds ? { knownAgentIds: deps.knownAgentIds() } : {}),
        ...(links ? { links } : {}),
        ...(parked?.length ? { parked } : {}),
        ...(deps.reservationMs !== undefined ? { reservationMs: deps.reservationMs } : {}),
        ...(uncertain.size ? { uncertain: [...uncertain] } : {}),
      });
      if (result.uncertainTicket) uncertain.add(result.uncertainTicket);
      return result;
    } catch (error) {
      return {
        status: "failed",
        reason: error instanceof Error && error.message ? error.message : "next failed",
      };
    }
  };

  return {
    run() {
      if (pending) return pending;
      pending = execute().finally(() => {
        pending = undefined;
      });
      return pending;
    },
    running: () => pending !== undefined,
    uncertain: () => [...uncertain],
    clearUncertain: (ticketId) => {
      uncertain.delete(ticketId);
    },
  };
}
