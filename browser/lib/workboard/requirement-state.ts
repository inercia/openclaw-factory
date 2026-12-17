import { createSignal, type Accessor } from "solid-js";
import type { ViewerDeliveryRequirements } from "../factory/types.ts";

/**
 * Requirement settings the board read once for its open cards (ob-3i5.226.3).
 * A card action reads this signal instead of calling the per-ticket read, so
 * N visible cards cost one bulk request, and every card re-renders exactly
 * when the shared answer changes.
 */
export type BoardRequirementState = {
  /** Settings keyed by the card id the board rendered. */
  readonly settings: Accessor<ReadonlyMap<string, ViewerDeliveryRequirements>>;
  /** Loading means a bulk read is in flight; failed enables the single-card path. */
  readonly status: Accessor<"loading" | "ready" | "failed" | undefined>;
  readonly setSettings: (settings: ReadonlyMap<string, ViewerDeliveryRequirements>) => void;
  readonly setStatus: (status: "loading" | "ready" | "failed" | undefined) => void;
};

const boardStates = new WeakMap<object, BoardRequirementState>();

export function boardRequirementState(host: object): BoardRequirementState {
  let state = boardStates.get(host);
  if (!state) {
    const [settings, setSettings] = createSignal<
      ReadonlyMap<string, ViewerDeliveryRequirements>
    >(new Map(), { ownedWrite: true });
    const [status, setStatus] = createSignal<"loading" | "ready" | "failed" | undefined>(
      undefined,
      { ownedWrite: true },
    );
    state = { settings, status, setSettings, setStatus };
    boardStates.set(host, state);
  }
  return state;
}

/** A store switch drops answers that belonged to the previous store. */
export function resetBoardRequirementState(host: object): void {
  const state = boardStates.get(host);
  if (!state) return;
  state.setSettings(new Map());
  state.setStatus(undefined);
}
