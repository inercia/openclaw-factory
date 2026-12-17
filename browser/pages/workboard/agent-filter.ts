import { normalizeOptionalString } from "openclaw/plugin-sdk/string-coerce-runtime";
import type { AgentsListResult } from "../../api/types.ts";
import { t } from "../../i18n/index.ts";
import { listSelectableAgents } from "../../lib/agents/display.ts";
import { matchesAgentFilter, matchesAgentScope } from "../../lib/workboard/card-filter.ts";
import type { FactoryCard, FactoryUiState } from "../../lib/workboard/types.ts";

export { matchesAgentFilter, matchesAgentScope };

export type FactoryAgentsList = Pick<AgentsListResult, "defaultId" | "agents">;
type FactoryAgentRow = AgentsListResult["agents"][number];
type FactoryConfiguredAgentOption = { id: string; label: string; isDefault: boolean };
type FactoryAgentFilterOption = {
  id: FactoryUiState["agentFilter"];
  label: string;
  description?: string;
};

export function agentDisplayName(agent: FactoryAgentRow | undefined, fallback: string): string {
  return agent?.name ?? agent?.identity?.name ?? agent?.id ?? fallback;
}

function cardAgentId(card: FactoryCard, agentsList: FactoryAgentsList | null): string {
  return card.agentId?.trim() || agentsList?.defaultId || "";
}

export function findCardAgent(card: FactoryCard, agentsList: FactoryAgentsList | null) {
  const id = cardAgentId(card, agentsList);
  return id ? agentsList?.agents.find((agent) => agent.id === id) : undefined;
}

export function cardAgentLabel(
  card: FactoryCard,
  agentsList: FactoryAgentsList | null,
): string {
  // The card names the holder the store persisted. An unassigned ticket has no
  // agent; falling back to the configured default would print an agent the
  // store never named (ob-3i5.66). Filters may still treat "no explicit
  // assignee" as the default; labels may not.
  const explicit = card.agentId?.trim();
  if (!explicit) return t("factory.unassigned");
  const agent = agentsList?.agents.find((entry) => entry.id === explicit);
  return agentDisplayName(agent, explicit);
}

function buildConfiguredAgentOptions(
  agentsList: FactoryAgentsList | null,
): FactoryConfiguredAgentOption[] {
  const seen = new Set<string>();
  const defaultAgentId = normalizeOptionalString(agentsList?.defaultId) ?? "";
  const options: FactoryConfiguredAgentOption[] = [];
  for (const agent of agentsList?.agents ?? []) {
    const id = normalizeOptionalString(agent.id) ?? "";
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    options.push({
      id,
      label: agentDisplayName(agent, id),
      isDefault: Boolean(defaultAgentId && id === defaultAgentId),
    });
  }
  return options;
}

function defaultAgentFilterLabel(configuredAgents: readonly FactoryConfiguredAgentOption[]) {
  return configuredAgents.find((agent) => agent.isDefault)?.label ?? t("factory.defaultAgent");
}

export function buildAgentFilterOptions(
  agentsList: FactoryAgentsList | null,
  cards: readonly FactoryCard[],
) {
  const configuredAgents = buildConfiguredAgentOptions(agentsList);
  const configuredIds = new Set(configuredAgents.map((agent) => agent.id));
  const cardAgentIds = [
    ...new Set(
      cards
        .map((card) => normalizeOptionalString(card.agentId) ?? "")
        .filter((id) => id && !configuredIds.has(id)),
    ),
  ].toSorted((left, right) => left.localeCompare(right));
  const options: FactoryAgentFilterOption[] = [
    { id: "all", label: t("factory.allAgents") },
    {
      id: "default",
      label: t("factory.agentFilterUnassigned", {
        agent: defaultAgentFilterLabel(configuredAgents),
      }),
      description: t("factory.agentFilterUnassignedHelp"),
    },
  ];
  for (const agent of configuredAgents) {
    options.push({
      id: agent.id,
      label: agent.isDefault
        ? t("factory.agentFilterConfiguredDefault", { agent: agent.label })
        : agent.label,
      ...(agent.isDefault ? { description: t("factory.agentFilterConfiguredDefaultHelp") } : {}),
    });
  }
  for (const id of cardAgentIds) {
    options.push({ id, label: t("factory.agentCurrentUnconfigured", { agent: id }) });
  }
  return options;
}

export function buildAssignableAgentPickerOptions(
  agentsList: FactoryAgentsList | null,
  currentAgentId: string,
  defaultAgentId = agentsList?.defaultId ?? "",
) {
  const selectableList = agentsList
    ? { ...agentsList, agents: listSelectableAgents(agentsList.agents) }
    : null;
  const configuredAgents = buildConfiguredAgentOptions(selectableList);
  const currentId = normalizeOptionalString(currentAgentId) ?? "";
  const currentIsSystem = agentsList?.agents.some(
    (agent) => agent.id === currentId && agent.kind === "system",
  );
  const hasCurrent = currentId
    ? configuredAgents.some((agent) => agent.id === currentId) || currentIsSystem
    : true;
  return [
    {
      id: "",
      label: t("factory.agentFilterUnassigned", {
        agent: defaultAgentFilterLabel(configuredAgents),
      }),
    },
    ...configuredAgents.map((agent) => ({
      id: agent.id,
      label: agent.isDefault
        ? t("factory.agentFilterConfiguredDefault", { agent: agent.label })
        : agent.label,
    })),
    ...(hasCurrent
      ? []
      : [
          {
            id: currentId,
            label: agentsList
              ? t("factory.agentCurrentUnconfigured", { agent: currentId })
              : currentId,
          },
        ]),
  ].map((option) => {
    const effectiveId = option.id || defaultAgentId;
    const agent = agentsList?.agents.find((entry) => entry.id === effectiveId);
    return {
      value: option.id,
      label: agentDisplayName(agent, option.id ? option.label : defaultAgentId || option.label),
      badge: !option.id && defaultAgentId ? t("factory.defaultAgentBadge") : undefined,
      agent: effectiveId ? (agent ?? { id: effectiveId }) : undefined,
      icon: effectiveId ? undefined : ("bot" as const),
    };
  });
}

export function normalizeActiveAgentFilter(
  options: readonly FactoryAgentFilterOption[],
  filter: FactoryUiState["agentFilter"],
): FactoryUiState["agentFilter"] {
  return options.some((option) => option.id === filter) ? filter : "all";
}
