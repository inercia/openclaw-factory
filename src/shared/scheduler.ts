/**
 * Scheduler coordinator: who may be launched next, and in what state.
 *
 * Design: docs/reference/delivery-sessions.md. This module is deliberately pure. It owns the
 * decisions (scope, capacity, eligibility, ordering, state) and owns none of the
 * effects: no clock, no store, no session. The caller supplies the cards, the
 * configuration, the blocker-aware ready set and the current time, which is what
 * makes every rule here testable without a Gateway.
 *
 * Ranking lives in scheduler-ranking.ts because the browser pass that launches
 * sessions uses the same function. This file only maps cards to rows and applies
 * capacity; it never re-implements "next".
 */

import {
  effectiveSchedulerConcurrency,
  NO_ISOLATED_CHECKOUT_REASON,
  NO_CHECKOUT_CAPACITY_REASON,
  rankCandidates,
  type ClosableContainer,
  type RankingResult,
  type RankingRow,
  type RankingDependency,
} from "./scheduler-ranking.js";

export type SchedulerState = "idle" | "playing" | "paused" | "exhausted" | "error";

/** The scope is captured when Play is pressed and never follows the UI again. */
export interface SchedulerScope {
  readonly boardFilter: string;
  readonly allBoards: boolean;
}

export interface SchedulerCard {
  readonly id: string;
  readonly status: string;
  readonly priority: number;
  /** Creation time in epoch milliseconds; older work wins. */
  readonly createdAt: number;
  readonly closedAt?: number;
  readonly dependencies?: readonly RankingDependency[];
  /** Native issue type; an epic is a container, never work. */
  readonly type?: string;
  readonly boardId?: string;
  /** Native parent, when the row carries one. */
  readonly parentId?: string;
  readonly assignee?: string;
  readonly manualOnly?: boolean;
  readonly repository?: string;
  readonly worktreeMode?: "managed" | "none";
  readonly worktree?: string;
  readonly worktreeBranch?: string;
  readonly integrationOverride?: "merge" | "pull_request" | "none";
  readonly integrationChoiceError?: string;
  readonly requirementError?: string;
  readonly hasCodeEvidence?: boolean;
  /** Set when this ticket already belongs to a managed session. */
  readonly managedSessionKey?: string;
}

export interface SchedulerConfig {
  /** Maximum tickets this scheduler runs at once. */
  readonly capacity: number;
  readonly noCheckoutMaxConcurrent?: number;
}

export interface SchedulerInput {
  readonly state: SchedulerState;
  readonly scope: SchedulerScope | null;
  readonly config: SchedulerConfig;
  readonly cards: readonly SchedulerCard[];
  /** Factory already claimed by this scheduler, running or settling. */
  readonly running: readonly string[];
  readonly runningNoCheckout?: readonly string[];
  /** Factory whose last attempt failed past the budget, with the reason. */
  readonly failed?: Readonly<Record<string, string>>;
  /** null/absent means the roster could not be read. */
  readonly knownAgentIds?: readonly string[] | null;
  readonly worktreePolicy?: "off" | "auto" | "required";
  /** Upper bound supplied by one-shot callers such as Next. */
  readonly maxLaunches?: number;
  /**
   * Blocker-aware ids from `bd ready`. null/absent means the ready set could not
   * be read: selection stops instead of falling back to status or counts.
   */
  readonly readyIds?: readonly string[] | null;
  readonly readyError?: string;
  /** Current epoch milliseconds; omitted only for backwards-compatible callers. */
  readonly now?: number;
}

export interface SchedulerChoice {
  readonly id: string;
  readonly reason: string;
}

export interface SchedulerDecision {
  readonly state: SchedulerState;
  readonly launches: readonly string[];
  /** Why the decision looks like it does; shown to the operator. */
  readonly reason?: string;
  readonly paused?: boolean;
  readonly exhausted?: boolean;
  readonly error?: string;
  /** Launch order with the hierarchical reason for each pick. */
  readonly ranked?: readonly SchedulerChoice[];
  /** Open epics whose children are all closed; they need closing, not a launch. */
  readonly closable?: readonly ClosableContainer[];
}

const ALL_BOARDS = "__all__";

/** Immutable capture of the board scope at activation. */
export function captureScope(boardFilter: string): SchedulerScope {
  const normalized = boardFilter.trim();
  return normalized === "" || normalized === ALL_BOARDS
    ? { boardFilter: ALL_BOARDS, allBoards: true }
    : { boardFilter: normalized, allBoards: false };
}

export function inScope(card: SchedulerCard, scope: SchedulerScope): boolean {
  return scope.allBoards || card.boardId === scope.boardFilter;
}

function toRow(card: SchedulerCard): RankingRow {
  return {
    id: card.id,
    status: card.status,
    priority: card.priority,
    createdAt: card.createdAt,
    ...(card.closedAt !== undefined ? { closedAt: card.closedAt } : {}),
    ...(card.dependencies ? { dependencies: card.dependencies } : {}),
    ...(card.type ? { type: card.type } : {}),
    ...(card.boardId ? { boardId: card.boardId } : {}),
    ...(card.parentId ? { parentId: card.parentId } : {}),
    ...(card.assignee ? { assignee: card.assignee } : {}),
    ...(card.manualOnly === true ? { manualOnly: true } : {}),
    ...(card.repository ? { repository: card.repository } : {}),
    ...(card.worktreeMode ? { worktreeMode: card.worktreeMode } : {}),
    ...(card.worktree !== undefined ? { worktree: card.worktree } : {}),
    ...(card.worktreeBranch !== undefined ? { worktreeBranch: card.worktreeBranch } : {}),
    ...(card.integrationOverride !== undefined ? { integrationOverride: card.integrationOverride } : {}),
    ...(card.integrationChoiceError !== undefined ? { integrationChoiceError: card.integrationChoiceError } : {}),
    ...(card.requirementError !== undefined ? { requirementError: card.requirementError } : {}),
    hasCodeEvidence: card.hasCodeEvidence === true,
  };
}

/**
 * The ranked work for this input. A failed ready read is an explicit
 * "unavailable" result, never an empty one: the caller must report it.
 */
export function rankSchedulerCandidates(input: SchedulerInput): RankingResult {
  return rankCandidates({
    rows: input.cards.map(toRow),
    scope: input.scope ?? captureScope(ALL_BOARDS),
    excluded: [
      ...input.running,
      ...input.cards.filter((card) => card.managedSessionKey).map((card) => card.id),
    ],
    knownAgentIds: input.knownAgentIds,
    worktreePolicy: input.worktreePolicy,
    concurrency: effectiveSchedulerConcurrency(input.config.capacity, input.maxLaunches),
    selectionMode: "isolated",
    activeNoCheckout: input.runningNoCheckout?.length ?? 0,
    noCheckoutMaxConcurrent: input.config.noCheckoutMaxConcurrent,
    now: input.now ?? 0,
    readiness:
      input.readyIds == null
        ? {
            kind: "unavailable",
            ...(input.readyError ? { reason: input.readyError } : {}),
          }
        : { kind: "available", ids: new Set(input.readyIds) },
  });
}

export function availableSlots(config: SchedulerConfig, running: readonly string[]): number {
  const capacity = Number.isFinite(config.capacity) ? Math.max(0, Math.floor(config.capacity)) : 0;
  return Math.max(0, capacity - running.length);
}

/** The tickets this tick would launch, in order, respecting capacity. */
export function nextLaunches(input: SchedulerInput): string[] {
  if (!input.scope) return [];
  const slots = availableSlots(input.config, input.running);
  if (!slots) return [];
  return rankSchedulerCandidates(input)
    .choices.slice(0, effectiveSchedulerConcurrency(slots, input.maxLaunches))
    .map((choice) => choice.id);
}

/**
 * One decision for the current state. It never returns work while paused, and it
 * reports exhaustion explicitly instead of asking to be polled again.
 */
export function decide(input: SchedulerInput): SchedulerDecision {
  if (input.state === "idle" || input.state === "paused") {
    return {
      state: input.state,
      launches: [],
      reason: input.state === "paused" ? "paused" : "not started",
      ...(input.state === "paused" ? { paused: true } : {}),
    };
  }
  if (input.state === "error") {
    // A failed scheduler keeps its last error until the operator presses Play.
    const reason = Object.values(input.failed ?? {})[0] ?? "a previous launch failed";
    return { state: "error", launches: [], reason, error: reason };
  }
  if (!input.scope) {
    return { state: "idle", launches: [], reason: "no scope" };
  }

  const ranked = rankSchedulerCandidates(input);
  if (ranked.readiness === "unavailable") {
    // Fail closed and say why: status and dependency counts are not readiness.
    const reason = `readiness unavailable: ${ranked.readinessReason ?? "the ready set could not be read"}`;
    return { state: "error", launches: [], reason, error: reason };
  }

  const rankedChoices = ranked.choices.map((choice) => ({
    id: choice.id,
    reason: choice.reason,
  }));
  const slots = availableSlots(input.config, input.running);
  const launchLimit = effectiveSchedulerConcurrency(slots, input.maxLaunches);
  const launches = ranked.choices.slice(0, launchLimit).map((choice) => choice.id);
  if (launches.length) {
    return {
      state: "playing",
      launches,
      reason: `launching ${launches.length}: ${ranked.choices[0]!.reason}`,
      ranked: rankedChoices,
    };
  }
  if (ranked.choices.length) {
    // Eligible work exists but every slot is taken: waiting, not exhausted.
    return {
      state: "playing",
      launches: [],
      reason: "waiting for a slot",
      ranked: rankedChoices,
    };
  }

  const skipped = ranked.rejections
    .filter(
      (entry) =>
        entry.reason === "assignee is not a Gateway agent" ||
        entry.reason === "marked manual-only" ||
        entry.reason === "repository missing" ||
        entry.reason === NO_ISOLATED_CHECKOUT_REASON ||
        entry.reason === NO_CHECKOUT_CAPACITY_REASON ||
        entry.reason === "managed worktree requires repository" ||
        entry.reason === "legacy checkout metadata" ||
        entry.reason === "delivery requirement conflict" ||
        entry.reason === "code evidence present" ||
        entry.reason === "unassigned",
    )
    .map((entry) => `${entry.id}: ${entry.reason}`);
  const closable = ranked.closable;
  const reason = skipped.length
    ? skipped.join("; ")
    : closable.length
      ? `no eligible ticket; close ${closable.map((entry) => entry.id).join(", ")}`
      : "no eligible ticket";
  return {
    state: "exhausted",
    launches: [],
    reason,
    exhausted: true,
    ...(closable.length ? { closable } : {}),
  };
}

/** The events the coordinator accepts. Play is always allowed; nothing else is. */
export type SchedulerEvent =
  | { readonly kind: "play"; readonly scope: SchedulerScope }
  | { readonly kind: "pause" }
  | { readonly kind: "failed"; readonly reason: string }
  | { readonly kind: "reset" };

export interface SchedulerTransition {
  readonly state: SchedulerState;
  readonly scope: SchedulerScope | null;
  readonly error?: string;
}

export function transition(
  current: { readonly state: SchedulerState; readonly scope: SchedulerScope | null },
  event: SchedulerEvent,
): SchedulerTransition {
  switch (event.kind) {
    case "play":
      // Play captures the scope; a restart keeps the error's scope out of play.
      return { state: "playing", scope: event.scope };
    case "pause":
      // Pausing never loses the captured scope: running work keeps its owner.
      return { state: "paused", scope: current.scope };
    case "failed":
      return { state: "error", scope: current.scope, error: event.reason };
    case "reset":
      return { state: "idle", scope: null };
  }
}
