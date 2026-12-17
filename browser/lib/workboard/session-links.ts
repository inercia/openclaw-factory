import { factoryHost } from "../../host.ts";
import { isActiveFactoryCard } from "./card-state.ts";
import type { FactoryCard } from "./types.ts";

// These reserved names exist per agent; a saved card key alone cannot identify one.
export function isReservedSessionKey(sessionKey: string): boolean {
  const key = factoryHost().sessions.normalizeKey(sessionKey);
  return key === "global" || key === "unknown";
}

function factorySessionLookupKeys(sessionKey: string): string[] {
  const key = factoryHost().sessions.normalizeKey(sessionKey);
  if (!key) {
    return [];
  }
  // Only a stored agentless Factory link is provisional. Never collapse two
  // explicit agent identities just because their local session tails agree.
  const suffixIndex = key.lastIndexOf(":subagent:factory-");
  return suffixIndex < 0 ? [key] : [key, key.slice(suffixIndex + 1)];
}

export function factorySessionKeyMatches(
  candidate: string | undefined,
  linkedSessionKey: string,
): boolean {
  return Boolean(
    candidate &&
    factorySessionLookupKeys(candidate).includes(
      factoryHost().sessions.normalizeKey(linkedSessionKey),
    ),
  );
}

function cardSessionKeys(card: FactoryCard): string[] {
  return [
    card.sessionKey,
    card.execution?.sessionKey,
    ...(card.metadata?.attempts?.map((attempt) => attempt.sessionKey) ?? []),
    ...(card.events?.map((event) => event.sessionKey) ?? []),
  ]
    .filter((key): key is string => typeof key === "string")
    .map((key) => factoryHost().sessions.normalizeKey(key))
    .filter(Boolean);
}

function compareSessionCards(left: FactoryCard, right: FactoryCard): number {
  return (
    Number(!isActiveFactoryCard(left)) - Number(!isActiveFactoryCard(right)) ||
    right.updatedAt - left.updatedAt
  );
}

export function findFactorySessionCard(
  cards: readonly FactoryCard[],
  sessionKey: string,
): FactoryCard | null {
  if (isReservedSessionKey(sessionKey)) {
    return null;
  }
  // A local session tail cannot establish its agent owner. Provisional link
  // resolution belongs to session-resolution; this lookup needs recorded identity.
  const key = factoryHost().sessions.normalizeKey(sessionKey);
  let selected: FactoryCard | null = null;
  for (const card of cards) {
    if (
      cardSessionKeys(card).includes(key) &&
      (!selected || compareSessionCards(card, selected) < 0)
    ) {
      selected = card;
    }
  }
  return selected;
}
