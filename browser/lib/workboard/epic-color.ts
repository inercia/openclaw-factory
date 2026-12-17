/**
 * ticket: one accent colour per epic subtree (ob-3i5.83).
 *
 * The colour comes from the epic's ticket id, so the same epic keeps the same
 * colour across sessions, reloads and browser profiles without storing any
 * choice. The palette is the eight appearance colours the host already resolves
 * for light and dark themes; two epics sharing a colour is acceptable, not a
 * bug, and neighbouring epics usually differ.
 *
 * The map of card to colour is built once per snapshot: cards are grouped under
 * their nearest epic ancestor, never guessed from a label or a board key, and a
 * card whose ancestry leaves the snapshot stays neutral.
 */
import type { FactoryCard } from "./types.ts";

/** The host's appearance palette, in the order its pickers use it. */
export const EPIC_PALETTE = [
  "red",
  "blue",
  "green",
  "yellow",
  "purple",
  "orange",
  "pink",
  "cyan",
] as const;

export type EpicPaletteColor = (typeof EPIC_PALETTE)[number];

/** Stops a malformed parent chain from costing more than a bounded walk. */
const MAX_ANCESTRY = 64;

/** FNV-1a over the UTF-16 code units: small, stable and dependency-free. */
export function hashTicketId(id: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** The palette entry a ticket id always maps to. */
export function epicColor(id: string): EpicPaletteColor {
  return EPIC_PALETTE[hashTicketId(id) % EPIC_PALETTE.length];
}

/** Theme-independent CSS variable for a palette entry. */
export function epicColorVar(color: EpicPaletteColor): string {
  return `var(--session-color-${color})`;
}

/** An epic is the native issue type, never a title, badge or child count. */
export function isEpicCard(card: FactoryCard): boolean {
  return card.metadata?.tickets?.type === "epic";
}

/**
 * The epic that owns this card's colour: the card itself when it is an epic,
 * otherwise its nearest epic ancestor. A missing parent ends the walk with no
 * colour rather than an invented one; a cycle just ends it.
 */
export function ancestorEpicOf(
  card: FactoryCard,
  cardsById: ReadonlyMap<string, FactoryCard>,
): string | undefined {
  if (isEpicCard(card)) {
    return card.id;
  }
  const seen = new Set<string>([card.id]);
  let parentId = card.metadata?.tickets?.parentId;
  while (parentId && seen.size <= MAX_ANCESTRY) {
    if (seen.has(parentId)) {
      return undefined;
    }
    seen.add(parentId);
    const parent = cardsById.get(parentId);
    if (!parent) {
      return undefined;
    }
    if (isEpicCard(parent)) {
      return parent.id;
    }
    parentId = parent.metadata?.tickets?.parentId;
  }
  return undefined;
}

/** The colour of the epic that owns this card, if any. */
export function epicColorOf(
  card: FactoryCard,
  cardsById: ReadonlyMap<string, FactoryCard>,
): EpicPaletteColor | undefined {
  const owner = ancestorEpicOf(card, cardsById);
  return owner === undefined ? undefined : epicColor(owner);
}

// Card writers replace the canonical array; the derived colours follow it.
const lookups = new WeakMap<readonly FactoryCard[], ReadonlyMap<string, EpicPaletteColor>>();

/**
 * Card id to palette colour for one snapshot, cached by the array identity the
 * snapshot owns. Rendering a row is a map lookup; the walk runs once per
 * snapshot, and the switch simply skips the lookup entirely.
 */
export function epicColorLookup(
  cards: readonly FactoryCard[],
  enabled: boolean,
): ReadonlyMap<string, EpicPaletteColor> | null {
  if (!enabled) {
    return null;
  }
  const cached = lookups.get(cards);
  if (cached) {
    return cached;
  }
  const cardsById = new Map(cards.map((card) => [card.id, card]));
  const colors = new Map<string, EpicPaletteColor>();
  for (const card of cards) {
    const color = epicColorOf(card, cardsById);
    if (color) {
      colors.set(card.id, color);
    }
  }
  lookups.set(cards, colors);
  return colors;
}
