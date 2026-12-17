/** @jsxImportSource @solidjs/web */
import type { JSX } from "@solidjs/web";
import { Show } from "solid-js";
import { AgentAvatar } from "../../components/host-components.tsx";
import { t } from "../../i18n/index.ts";
import { epicColor, epicColorVar } from "../../lib/workboard/epic-color.ts";
import type { FactoryGraphEntry } from "../../lib/workboard/graph-model.ts";
import { cardAgentLabel, type FactoryAgentsList } from "./agent-filter.ts";
import { CardCounts, CardPriority, CardUpdatedTime } from "./view-card-content.tsx";
import { formatStatusLabel } from "./view-helpers.tsx";

export type GraphCardBounds = {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
};

export function FactoryGraphCard(input: {
  entry: FactoryGraphEntry;
  agentsList: FactoryAgentsList | null;
  bounds?: GraphCardBounds;
  zoom: number;
  active: boolean;
  hovered: boolean;
  ref: (element: HTMLButtonElement) => void;
  onFocus: () => void;
  onKeyDown: JSX.EventHandlerUnion<HTMLButtonElement, KeyboardEvent>;
  onClick: () => void;
}) {
  const card = () => input.entry.card;
  const assignee = () => card().agentId?.trim() ?? "";
  const agentLabel = () => cardAgentLabel(card(), input.agentsList);
  const archived = () => Boolean(card().metadata?.archivedAt);
  const notices = () => [
    input.entry.hiddenRelationCount > 0
      ? `${input.entry.hiddenRelationCount} hidden relation${input.entry.hiddenRelationCount === 1 ? "" : "s"}`
      : "",
    input.entry.hiddenParent ? "Parent not loaded" : "",
  ].filter(Boolean);
  const style = (): JSX.CSSProperties => ({
    transform: input.bounds
      ? `translate3d(${input.bounds.x1}px, ${input.bounds.y1}px, 0) scale(${input.zoom})`
      : "translate3d(-1000px, -1000px, 0)",
    visibility: input.bounds ? "visible" : "hidden",
    ...(input.entry.epicId
      ? { "--factory-epic-color": epicColorVar(epicColor(input.entry.epicId)) }
      : {}),
  } as JSX.CSSProperties);

  return (
    <button
      ref={input.ref}
      class={[
        "factory-graph__ticket-link factory-graph-card",
        `status-${card().status}`,
        `priority-${card().priority}`,
        input.active ? "factory-graph-card--active" : "",
        input.hovered ? "factory-graph-card--hovered" : "",
        archived() ? "factory-graph-card--archived" : "",
        card().status === "closed" ? "factory-graph-card--closed" : "",
      ]}
      style={style()}
      type="button"
      data-graph-ticket-id={card().id}
      aria-label={`Open ${card().id}: ${card().title}`}
      tabindex={input.active ? 0 : -1}
      title={card().title}
      onFocus={input.onFocus}
      onKeyDown={input.onKeyDown}
      onClick={input.onClick}
    >
      <span class="factory-graph-card__id factory-card__id factory-truncate">{card().id}</span>
      <span
        class="factory-graph-card__title"
        title={card().title}
      >
        {card().title}
      </span>
      <span class="factory-graph-card__state">
        <span class="factory-graph-card__status">{formatStatusLabel(card().status)}</span>
        <CardPriority card={card()} />
        <Show when={archived()}>
          <span class="factory-card__archived">{t("factory.archived")}</span>
        </Show>
      </span>
      <span class="factory-graph-card__agent">
        <Show
          when={assignee()}
          fallback={<span class="factory-graph-card__unassigned">{t("factory.unassigned")}</span>}
        >
          <span class="factory-agent-avatar" role="img" aria-label={agentLabel()}>
            <AgentAvatar agentId={assignee()} label={agentLabel()} />
          </span>
        </Show>
        <span class="factory-graph-card__agent-name factory-truncate" title={agentLabel()}>
          {agentLabel()}
        </span>
      </span>
      <span class="factory-graph-card__footer">
        <CardCounts card={card()} />
        <CardUpdatedTime updatedAt={card().updatedAt} now={Date.now()} />
      </span>
      <Show when={notices().length > 0}>
        <span class="factory-graph-card__notices" title={notices().join(" · ")}>
          {notices().join(" · ")}
        </span>
      </Show>
    </button>
  );
}
