/** @jsxImportSource @solidjs/web */
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { icons } from "../../components/icons.tsx";
import type { FactoryFilteredGraph } from "../../lib/workboard/graph-model.ts";
import type {
  FactoryGraphDirection,
  FactoryGraphSnapshot,
  FactoryGraphView as FactoryGraphController,
} from "./graph-renderer.ts";
import type { FactoryAgentsList } from "./agent-filter.ts";
import { FactoryGraphCard } from "./graph-card.tsx";
import { presentFactoryGraph } from "./graph-presentation.ts";

function loadFactoryGraphRenderer() {
  return import("./graph-renderer.ts");
}

export function FactoryGraphView(input: {
  graph: FactoryFilteredGraph;
  agentsList?: FactoryAgentsList | null;
  loading?: boolean;
  partial?: boolean;
  loadRenderer?: typeof loadFactoryGraphRenderer;
  onOpenTicket?: (ticketId: string) => void;
}) {
  let container!: HTMLDivElement;
  let active = true;
  const ticketRefs = new Map<string, HTMLButtonElement>();
  const [renderer, setRenderer] = createSignal<FactoryGraphController>();
  const [viewport, setViewport] = createSignal<FactoryGraphSnapshot>();
  const [hoveredTicketId, setHoveredTicketId] = createSignal<string>();
  const [phase, setPhase] = createSignal<"loading" | "ready" | "error">("loading");
  const [direction, setDirection] = createSignal<FactoryGraphDirection>("vertical");
  const [activeTicketId, setActiveTicketId] = createSignal(input.graph.nodes[0]?.id);
  const presentation = createMemo(() => presentFactoryGraph(input.graph));
  const renderedNodes = createMemo(
    () => new Map((viewport()?.nodes ?? []).map((node) => [node.id, node])),
  );
  const visibleCount = createMemo(() => input.graph.nodes.length);
  const visibleTicketIds = createMemo(() => input.graph.nodes.map((entry) => entry.id));
  const empty = createMemo(() => visibleCount() === 0 && input.graph.containers.length === 0);

  const openTicket = (ticketId: string) => {
    ticketRefs.get(ticketId)?.focus({ preventScroll: true });
    input.onOpenTicket?.(ticketId);
  };

  const reportError = () => {
    if (!active) return;
    setPhase("error");
    renderer()?.dispose();
    setRenderer(undefined);
    setViewport(undefined);
    setHoveredTicketId(undefined);
  };

  queueMicrotask(() => {
    if (!active) return;
    void (input.loadRenderer ?? loadFactoryGraphRenderer)()
      .then(({ mountFactoryGraph }) => {
        if (!active) return;
        const graph = mountFactoryGraph(container, presentation(), {
          direction: direction(),
          onTicketActivate: openTicket,
          onTicketHover: setHoveredTicketId,
          onViewportChange: setViewport,
        });
        if (!active) {
          graph.dispose();
          return;
        }
        setRenderer(graph);
        setPhase("ready");
      })
      .catch(reportError);
  });

  createEffect(
    () => [renderer(), presentation()] as const,
    ([graph, next]) => {
      if (!graph) return;
      try {
        graph.update(next);
      } catch {
        reportError();
      }
    },
  );
  createEffect(
    () => [renderer(), direction()] as const,
    ([graph, nextDirection]) => {
      if (!graph) return;
      try {
        graph.layout(nextDirection);
      } catch {
        reportError();
      }
    },
  );
  createEffect(
    visibleTicketIds,
    (ids) => {
      const visible = new Set(ids);
      for (const id of ticketRefs.keys()) {
        if (!visible.has(id)) ticketRefs.delete(id);
      }
      if (!activeTicketId() || !visible.has(activeTicketId()!)) {
        setActiveTicketId(ids[0]);
      }
    },
  );
  onCleanup(() => {
    active = false;
    ticketRefs.clear();
    renderer()?.dispose();
  });

  const zoom = (factor: number) => {
    const graph = renderer();
    if (graph) graph.setZoom(graph.snapshot().zoom * factor);
  };
  const navigateTickets = (event: KeyboardEvent, currentId: string) => {
    const ids = input.graph.nodes.map((entry) => entry.id);
    const current = ids.indexOf(currentId);
    let next = current;
    switch (event.key) {
      case "ArrowDown":
      case "ArrowRight":
        next = current < ids.length - 1 ? current + 1 : 0;
        break;
      case "ArrowUp":
      case "ArrowLeft":
        next = current > 0 ? current - 1 : ids.length - 1;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = ids.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    const id = ids[next];
    if (!id) return;
    setActiveTicketId(id);
    ticketRefs.get(id)?.focus();
  };

  return (
    <section class="factory-graph" aria-label="Ticket relationship graph">
      <div class="factory-graph__controls" aria-label="Graph view controls">
        <div class="factory-graph__control-group" aria-label="Graph orientation">
          <button
            class="btn factory-graph__control"
            type="button"
            aria-label="Vertical layout"
            aria-pressed={direction() === "vertical" ? "true" : "false"}
            disabled={phase() !== "ready"}
            onClick={() => setDirection("vertical")}
          >
            {icons.chevronDown}
          </button>
          <button
            class="btn factory-graph__control"
            type="button"
            aria-label="Horizontal layout"
            aria-pressed={direction() === "horizontal" ? "true" : "false"}
            disabled={phase() !== "ready"}
            onClick={() => setDirection("horizontal")}
          >
            {icons.chevronRight}
          </button>
        </div>
        <div class="factory-graph__control-group" aria-label="Graph zoom">
          <button
            class="btn factory-graph__control"
            type="button"
            aria-label="Zoom out"
            disabled={phase() !== "ready"}
            onClick={() => zoom(0.8)}
          >
            {icons.minus}
          </button>
          <button
            class="btn factory-graph__control"
            type="button"
            aria-label="Zoom in"
            disabled={phase() !== "ready"}
            onClick={() => zoom(1.25)}
          >
            {icons.plus}
          </button>
          <button
            class="btn factory-graph__control"
            type="button"
            aria-label="Fit graph to view"
            disabled={phase() !== "ready"}
            onClick={() => renderer()?.fit()}
          >
            {icons.maximize}
          </button>
        </div>
      </div>
      <div class="factory-graph__surface" ref={container} aria-hidden="true" />
      <p id="factory-graph-ticket-help" class="sr-only">
        Use the arrow keys, Home, or End to move between graph tickets. Press Enter to open a ticket.
      </p>
      <div
        class="factory-graph__ticket-navigation"
        role="group"
        aria-label="Graph tickets"
        aria-describedby="factory-graph-ticket-help"
      >
        <For each={input.graph.nodes}>
          {(entry) => (
            <FactoryGraphCard
              entry={entry}
              agentsList={input.agentsList ?? null}
              bounds={renderedNodes().get(entry.id)?.renderedBounds}
              zoom={viewport()?.zoom ?? 1}
              active={activeTicketId() === entry.id}
              hovered={hoveredTicketId() === entry.id}
              ref={(element) => ticketRefs.set(entry.id, element)}
              onFocus={() => setActiveTicketId(entry.id)}
              onKeyDown={(event) => navigateTickets(event, entry.id)}
              onClick={() => openTicket(entry.id)}
            />
          )}
        </For>
      </div>
      <Show when={phase() === "loading" || input.loading}>
        <div class="factory-graph__state" role="status">
          <strong>Loading graph…</strong>
          <span>Preparing ticket cards and relationships.</span>
        </div>
      </Show>
      <Show when={phase() === "error"}>
        <div class="factory-graph__state factory-graph__state--error" role="alert">
          <strong>Graph unavailable</strong>
          <span>The relationship layout could not be rendered.</span>
        </div>
      </Show>
      <Show when={phase() === "ready" && !input.loading && empty()}>
        <div class="factory-graph__state" role="status">
          <strong>No tickets to graph</strong>
          <span>Change the board filters to show related work.</span>
        </div>
      </Show>
      <Show when={input.partial || input.graph.hiddenRelationCount > 0}>
        <p class="factory-graph__notice" role="status">
          {input.partial ? "More tickets are available. " : ""}
          {input.graph.hiddenRelationCount > 0
            ? `${input.graph.hiddenRelationCount} relationship${input.graph.hiddenRelationCount === 1 ? " is" : "s are"} hidden by the active filters.`
            : ""}
        </p>
      </Show>
    </section>
  );
}
