/**
 * Per-ticket in-flight actions.
 *
 * Every card action and every per-ticket write asks this registry before it
 * sends anything, so two UI entry points cannot launch the same operation
 * twice:
 *
 * - an identical intent joins the promise already running, and both callers
 *   see the same result;
 * - a different intent is refused with the action that owns the ticket, so the
 *   conflict reaches the operator instead of being silently merged;
 * - a settled action always removes its entry, so a failed write leaves the
 *   ticket actionable.
 *
 * The registry is in-process and UI-scoped. It complements, never replaces, the
 * backend per-ticket registry (`src/factory/ticket-operations.ts`), which stays
 * authoritative across agents, processes and the CLI.
 */

import { notifyFactory, type FactoryHost } from "./runtime.ts";
import type {
  FactoryCardAction,
  FactoryCardActionInfo,
  FactoryUiState,
} from "./types.ts";

/** What an admission decided for one call. */
export type CardActionAdmission =
  | { readonly status: "run" }
  | { readonly status: "reuse"; readonly promise: Promise<unknown> }
  | { readonly status: "conflict"; readonly info: FactoryCardActionInfo };

/** The entry that owns a ticket, or undefined when nothing is running. */
export function cardActionOf(
  state: FactoryUiState,
  cardId: string,
): FactoryCardActionInfo | undefined {
  return state.cardActions.get(cardId)?.info;
}

/** The action a card shows while it is busy; undefined when it is idle. */
export function cardActionKind(state: FactoryUiState, cardId: string): string | undefined {
  return cardActionOf(state, cardId)?.kind;
}

/**
 * Decides whether a call may run, must join an existing action, or conflicts
 * with one. A card marked busy without an entry (a lifecycle outside this
 * registry) is a conflict too: never assume it is free.
 */
export function admitCardActions(
  state: FactoryUiState,
  cardIds: readonly string[],
  info: FactoryCardActionInfo,
): CardActionAdmission {
  for (const cardId of cardIds) {
    const active = state.cardActions.get(cardId);
    if (active) {
      if (active.info.intent === info.intent) {
        return { status: "reuse", promise: active.promise };
      }
      return { status: "conflict", info: active.info };
    }
    if (state.busyCardIds.has(cardId)) {
      return { status: "conflict", info: { kind: "unknown", intent: "", since: 0 } };
    }
  }
  return { status: "run" };
}

/**
 * Marks the cards busy and returns the one promise every duplicate shares.
 * The operation starts in a microtask, so the entry exists before its first
 * effect and a same-tick second click always joins it.
 */
export function trackCardAction<T>(
  state: FactoryUiState,
  cardIds: readonly string[],
  info: FactoryCardActionInfo,
  operation: () => Promise<T>,
): Promise<T> {
  const promise = Promise.resolve().then(operation);
  const entry: FactoryCardAction = { info, promise };
  for (const cardId of cardIds) {
    state.cardActions.set(cardId, entry);
    state.busyCardIds.add(cardId);
  }
  const settle = () => {
    for (const cardId of cardIds) {
      if (state.cardActions.get(cardId)?.promise !== promise) continue;
      state.cardActions.delete(cardId);
      state.busyCardIds.delete(cardId);
    }
  };
  // Settle on both paths: a failed action must leave the ticket actionable.
  void promise.then(settle, settle);
  return promise;
}

/** The action identity an intent names: `kind` or `kind:fingerprint`. */
export function cardActionInfo(intent: string): FactoryCardActionInfo {
  const kind = intent.split(":")[0]?.trim();
  return { kind: kind || "unknown", intent, since: Date.now() };
}

/** What a UI-level single-card action did. */
export type CardActionRun<T> =
  | { readonly status: "ran"; readonly value: T }
  | { readonly status: "reused"; readonly value: T }
  | { readonly status: "conflict"; readonly message: string };

/**
 * Runs one card action through the registry and paints the busy state. A
 * duplicate intent joins the running request; a different intent returns the
 * conflict message for the caller's error surface.
 */
export async function runCardAction<T>(
  host: FactoryHost,
  state: FactoryUiState,
  cardId: string,
  intent: string,
  operation: () => Promise<T>,
): Promise<CardActionRun<T>> {
  const info = cardActionInfo(intent);
  const admission = admitCardActions(state, [cardId], info);
  if (admission.status === "reuse") {
    return { status: "reused", value: (await admission.promise) as T };
  }
  if (admission.status === "conflict") {
    return { status: "conflict", message: busyConflictMessage(cardId, admission.info) };
  }
  const promise = trackCardAction(state, [cardId], info, operation);
  notifyFactory(host);
  try {
    return { status: "ran", value: await promise };
  } finally {
    notifyFactory(host);
  }
}

const ACTION_WORDS: Readonly<Record<string, string>> = {
  archive: "being archived",
  assign: "being reassigned",
  comment: "saving a comment",
  discuss: "opening its session",
  delete: "being deleted",
  integrate: "integrating",
  move: "moving",
  start: "starting",
  stop: "stopping",
  update: "saving",
  verify: "requesting verification",
};

/** The operator-facing reason a second, different action was refused. */
export function busyConflictMessage(cardId: string, info: FactoryCardActionInfo): string {
  const word = ACTION_WORDS[info.kind] ?? "busy with another action";
  return `${cardId} is already ${word}. Wait for it to finish.`;
}
