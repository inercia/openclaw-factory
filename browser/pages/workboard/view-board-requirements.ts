import { createEffect, onCleanup } from "solid-js";
import type { ViewerDeliveryRequirements } from "../../lib/factory/types.ts";
import {
  requestDeliveryRequirementsBulk,
} from "../../lib/workboard/delivery-requirements.ts";
import { boardRequirementState } from "../../lib/workboard/requirement-state.ts";
import type { FactoryCard } from "../../lib/workboard/types.ts";
import type { FactoryProps } from "./view-helpers.tsx";

/** A board revision is coalesced for this long before its read starts. */
export const BOARD_REQUIREMENTS_DEBOUNCE_MS = 200;
/** The bulk read accepts at most this many tickets; larger boards chunk. */
export const BOARD_REQUIREMENTS_BATCH = 200;

/**
 * The tickets whose requirement settings a card action can need: the open
 * cards the board is showing. Closed tickets complete from their own status,
 * and archived or collapsed rows are not visible, so neither is read.
 */
export function boardRequirementIds(cards: readonly FactoryCard[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const card of cards) {
    if (card.status === "closed" || card.metadata?.archivedAt) continue;
    if (seen.has(card.id)) continue;
    seen.add(card.id);
    ids.push(card.id);
  }
  return ids;
}

/**
 * Loads the delivery requirement settings for the board's open cards once per
 * board revision and publishes them to the card action bars. Refreshes are
 * debounced and coalesced, only the newest answer is applied, and a failed
 * read hands every card back to the single-ticket read.
 */
export function createBoardRequirementSettings(input: {
  factory: () => FactoryProps;
  cards: () => readonly FactoryCard[];
  debounceMs?: number;
  request?: typeof requestDeliveryRequirementsBulk;
}): void {
  const debounceMs = input.debounceMs ?? BOARD_REQUIREMENTS_DEBOUNCE_MS;
  const request = input.request ?? requestDeliveryRequirementsBulk;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scheduled = "";
  // Card action bars can mount before this controller's effect runs; claiming
  // the read now keeps each of them from starting its own per-ticket read.
  boardRequirementState(input.factory().host).setStatus("loading");

  const load = async (
    client: NonNullable<FactoryProps["client"]>,
    ids: readonly string[],
    run: number,
  ) => {
    const state = boardRequirementState(input.factory().host);
    const wanted = new Set(ids);
    const settings = new Map<string, ViewerDeliveryRequirements>();
    try {
      const chunks: string[][] = [];
      for (let index = 0; index < ids.length; index += BOARD_REQUIREMENTS_BATCH) {
        chunks.push(ids.slice(index, index + BOARD_REQUIREMENTS_BATCH));
      }
      const answers = await Promise.all(chunks.map((chunk) => request(client, chunk)));
      // A newer revision started after this read: its answer replaces ours.
      if (run !== generation) return;
      for (const answer of answers) {
        for (const [id, value] of answer) {
          if (wanted.has(id)) settings.set(id, value);
        }
      }
      state.setSettings(settings);
      state.setStatus("ready");
    } catch {
      if (run !== generation) return;
      // One failed bulk read enables the existing per-ticket path; retrying
      // here would rebuild the request storm this load exists to remove.
      state.setStatus("failed");
    }
  };

  createEffect(
    () => {
      const factory = input.factory();
      return {
        client: factory.client,
        ids: boardRequirementIds(input.cards()),
        // The board's snapshot and change signal define the revision.
        revision: factory.revision ?? 0,
        host: factory.host,
      };
    },
    () => {
      const factory = input.factory();
      const client = factory.client;
      const ids = boardRequirementIds(input.cards());
      const signature = [factory.revision ?? 0, ...ids].join("\u0000");
      if (signature === scheduled) return;
      scheduled = signature;
      generation += 1;
      if (timer) clearTimeout(timer);
      const state = boardRequirementState(factory.host);
      if (!client || ids.length === 0) {
        state.setSettings(new Map());
        state.setStatus(undefined);
        return;
      }
      const run = generation;
      // Last known settings stay visible while the refresh runs; a card that
      // never had one waits instead of starting its own read.
      state.setStatus("loading");
      timer = setTimeout(() => {
        void load(client, ids, run);
      }, debounceMs);
    },
  );

  onCleanup(() => {
    generation += 1;
    if (timer) clearTimeout(timer);
    boardRequirementState(input.factory().host).setStatus(undefined);
  });
}
