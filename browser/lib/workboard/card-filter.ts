import type { GatewaySessionRow } from "../../api/types.ts";
import { matchesBoardFilter } from "./board-filter.ts";
import { factoryCardMatchesHealthKey } from "./derived.ts";
import type {
  FactoryCard,
  FactoryHealthKey,
  FactoryPriority,
  FactoryStatus,
  FactoryUiState,
} from "./types.ts";

export const FACTORY_RECENT_DONE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function matchesAgentFilter(
  card: FactoryCard,
  filter: FactoryUiState["agentFilter"],
): boolean {
  if (filter === "all") {
    return true;
  }
  const explicitAgentId = card.agentId?.trim();
  if (filter === "default") {
    return !explicitAgentId;
  }
  return explicitAgentId === filter;
}

export function matchesAgentScope(
  card: Pick<FactoryCard, "agentId">,
  defaultAgentId: string | null | undefined,
  agentId: string | null | undefined,
): boolean {
  if (!agentId) {
    return true;
  }
  const explicitAgentId = card.agentId?.trim();
  return explicitAgentId === agentId || (!explicitAgentId && defaultAgentId === agentId);
}

export function matchesFactoryCardScope(
  card: FactoryCard,
  input: {
    boardFilter: string;
    defaultAgentId?: string | null;
    scopeAgentId?: string | null;
    agentFilter: string;
    showAgentFilter: boolean;
  },
): boolean {
  return (
    matchesBoardFilter(card, input.boardFilter) &&
    matchesAgentScope(card, input.defaultAgentId, input.scopeAgentId) &&
    (!input.showAgentFilter || matchesAgentFilter(card, input.agentFilter))
  );
}

export function matchesCardQuery(card: FactoryCard, search: string): boolean {
  // Normalize comparison text only; user- and agent-writable text may be NFD
  // (for example after mobile IME input) while the stored value is NFC.
  const query = search.trim().toLowerCase().normalize("NFC");
  if (!query) {
    return true;
  }
  return [
    card.id,
    card.title,
    card.notes,
    card.agentId,
    card.sessionKey,
    card.execution?.engine,
    card.execution?.mode,
    card.execution?.model,
    card.execution?.sessionKey,
    card.metadata?.templateId,
    card.metadata?.automation?.tenant,
    card.metadata?.automation?.idempotencyKey,
    card.metadata?.automation?.workspace?.kind,
    card.metadata?.automation?.workspace?.path,
    card.metadata?.automation?.workspace?.branch,
    ...(card.metadata?.automation?.skills ?? []),
    ...(card.metadata?.automation?.createdCardIds ?? []),
    ...(card.metadata?.comments ?? []).map((comment) => comment.body),
    ...(card.metadata?.links ?? []).flatMap((link) => [link.title, link.url, link.targetCardId]),
    ...(card.metadata?.proof ?? []).flatMap((proof) => [
      proof.label,
      proof.command,
      proof.url,
      proof.note,
    ]),
    ...(card.metadata?.artifacts ?? []).flatMap((artifact) => [
      artifact.label,
      artifact.url,
      artifact.path,
      artifact.mimeType,
    ]),
    ...(card.metadata?.attachments ?? []).flatMap((attachment) => [
      attachment.fileName,
      attachment.mimeType,
      attachment.note,
    ]),
    ...(card.metadata?.workerLogs ?? []).map((log) => log.message),
    card.metadata?.workerProtocol?.state,
    card.metadata?.workerProtocol?.detail,
    card.metadata?.claim?.ownerId,
    ...(card.metadata?.diagnostics ?? []).flatMap((diagnostic) => [
      diagnostic.kind,
      diagnostic.severity,
      diagnostic.title,
      diagnostic.detail,
    ]),
    ...(card.metadata?.notifications ?? []).map((notification) => notification.message),
    ...card.labels,
  ]
    .filter((value): value is string => typeof value === "string")
    .some((value) => value.toLowerCase().normalize("NFC").includes(query));
}

export type FactoryCardFilter = {
  cards: readonly FactoryCard[];
  boardFilter: string;
  defaultAgentId?: string | null;
  scopeAgentId?: string | null;
  agentFilter: string;
  showAgentFilter?: boolean;
  showArchived: boolean;
  query: string;
  statusFilter: ReadonlySet<FactoryStatus>;
  priorityFilter: ReadonlySet<FactoryPriority>;
  attentionFilter: ReadonlySet<FactoryHealthKey>;
  donePeriod: "all" | "week";
  sessions: readonly GatewaySessionRow[];
  knownAgentIds?: readonly string[] | null;
  now?: number;
};

/**
 * The canonical data filter for board, list and graph consumers. Presentation
 * concerns such as status-column collapse and epic collapse happen afterwards.
 */
export function filterFactoryCards(
  input: FactoryCardFilter,
  ignore?: "status" | "priority" | "attention",
): FactoryCard[] {
  const scope = {
    boardFilter: input.boardFilter,
    defaultAgentId: input.defaultAgentId,
    scopeAgentId: input.scopeAgentId,
    agentFilter: input.agentFilter,
    showAgentFilter: input.showAgentFilter !== false,
  };
  const now = input.now ?? Date.now();
  return input.cards.filter((card) => {
    if (!input.showArchived && card.metadata?.archivedAt) {
      return false;
    }
    if (!matchesFactoryCardScope(card, scope) || !matchesCardQuery(card, input.query)) {
      return false;
    }
    if (ignore !== "status" && input.statusFilter.size && !input.statusFilter.has(card.status)) {
      return false;
    }
    if (
      ignore !== "priority" &&
      input.priorityFilter.size &&
      !input.priorityFilter.has(card.priority)
    ) {
      return false;
    }
    if (
      ignore !== "attention" &&
      input.attentionFilter.size &&
      ![...input.attentionFilter].some((key) =>
        factoryCardMatchesHealthKey(card, key, input.sessions, input.knownAgentIds ?? null),
      )
    ) {
      return false;
    }
    return (
      input.donePeriod === "all" ||
      card.status !== "closed" ||
      (card.completedAt ?? card.updatedAt) >= now - FACTORY_RECENT_DONE_WINDOW_MS
    );
  });
}
