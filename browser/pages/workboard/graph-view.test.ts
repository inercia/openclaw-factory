import "../../test/dom.setup.ts";
import { createComponent, render } from "@solidjs/web";
import { createSignal, flush } from "solid-js";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryFilteredGraph } from "../../lib/workboard/graph-model.ts";
import type {
  FactoryGraphMountOptions,
  FactoryGraphSnapshot,
  FactoryGraphView,
} from "./graph-renderer.ts";
import { FactoryGraphView as GraphView } from "./graph-view.tsx";

function emptyGraph(): FactoryFilteredGraph {
  return {
    nodes: [],
    containers: [],
    edges: [],
    hiddenRelationCount: 0,
    hiddenParentCount: 0,
  };
}

function controller(): FactoryGraphView {
  return {
    update: vi.fn(),
    layout: vi.fn(),
    resize: vi.fn(),
    fit: vi.fn(),
    setZoom: vi.fn(),
    panBy: vi.fn(),
    snapshot: vi.fn(() => ({
      nodes: [],
      edges: [],
      zoom: 1,
      pan: { x: 0, y: 0 },
      panningEnabled: true,
      zoomingEnabled: true,
    })),
    destroyed: vi.fn(() => false),
    dispose: vi.fn(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.textContent = "";
});

describe("Factory graph view", () => {
  it("loads once, exposes layout and zoom controls, and disposes", async () => {
    const graph = controller();
    const mountFactoryGraph = vi.fn(() => graph);
    const container = document.createElement("div");
    document.body.append(container);
    const dispose = render(() => createComponent(GraphView, {
      graph: emptyGraph(),
      partial: true,
      loadRenderer: async () => ({ mountFactoryGraph }),
    }), container);

    expect(container.querySelector('[role="status"]')?.textContent).toContain("Loading graph");
    await vi.waitFor(() => expect(mountFactoryGraph).toHaveBeenCalledOnce());
    flush();

    expect(container.querySelector('[aria-label="Graph orientation"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Graph view controls"]')).not.toBeNull();
    expect(container.textContent).toContain("More tickets are available");
    container.querySelector<HTMLButtonElement>('[aria-label="Horizontal layout"]')!.click();
    flush();
    expect(graph.layout).toHaveBeenCalledWith("horizontal");
    container.querySelector<HTMLButtonElement>('[aria-label="Fit graph to view"]')!.click();
    expect(graph.fit).toHaveBeenCalledOnce();

    dispose();
    expect(graph.dispose).toHaveBeenCalledOnce();
  });

  it("contains loader failures in the graph surface", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const dispose = render(() => createComponent(GraphView, {
      graph: emptyGraph(),
      loadRenderer: async () => { throw new Error("fixture layout failure"); },
    }), container);

    await vi.waitFor(() => expect(container.querySelector('[role="alert"]')).not.toBeNull());
    expect(container.textContent).toContain("Graph unavailable");
    dispose();
  });

  it("opens ticket nodes from their keyboard controls and preserves a focus target", async () => {
    const graph = controller();
    const onOpenTicket = vi.fn();
    const container = document.createElement("div");
    document.body.append(container);
    const dispose = render(() => createComponent(GraphView, {
      graph: {
        ...emptyGraph(),
        nodes: [{
          id: "ob-graph.1",
          card: {
            id: "ob-graph.1",
            title: "Keyboard graph ticket",
            status: "open",
            priority: "normal",
          } as never,
          parentId: null,
          containerId: null,
          epicId: null,
          hiddenRelationCount: 0,
          filteredOut: false,
          hiddenParent: false,
        }],
      },
      loadRenderer: async () => ({ mountFactoryGraph: vi.fn(() => graph) }),
      onOpenTicket,
    }), container);

    await vi.waitFor(() => expect(container.querySelector(".factory-graph__ticket-link")).not.toBeNull());
    const ticket = container.querySelector<HTMLButtonElement>(".factory-graph__ticket-link")!;
    ticket.focus();
    ticket.click();

    expect(onOpenTicket).toHaveBeenCalledExactlyOnceWith("ob-graph.1");
    expect(document.activeElement).toBe(ticket);
    dispose();
  });

  it("provides one roving keyboard stop across graph tickets", async () => {
    const graph = controller();
    const container = document.createElement("div");
    document.body.append(container);
    const nodes = ["ob-graph.1", "ob-graph.2", "ob-graph.3"].map((id) => ({
      id,
      card: { id, title: id, status: "open", priority: "normal" } as never,
      parentId: null,
      containerId: null,
      epicId: null,
      hiddenRelationCount: 0,
      filteredOut: false,
      hiddenParent: false,
    }));
    const dispose = render(() => createComponent(GraphView, {
      graph: { ...emptyGraph(), nodes },
      loadRenderer: async () => ({ mountFactoryGraph: vi.fn(() => graph) }),
    }), container);

    await vi.waitFor(() => expect(container.querySelectorAll(".factory-graph__ticket-link")).toHaveLength(3));
    const tickets = [...container.querySelectorAll<HTMLButtonElement>(".factory-graph__ticket-link")];
    expect(tickets.map((ticket) => ticket.tabIndex)).toEqual([0, -1, -1]);
    tickets[0]!.focus();
    tickets[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    flush();
    expect(document.activeElement).toBe(tickets[1]);
    expect(tickets.map((ticket) => ticket.tabIndex)).toEqual([-1, 0, -1]);
    tickets[1]!.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    flush();
    expect(document.activeElement).toBe(tickets[2]);
    expect(container.querySelector(".factory-graph__surface")?.getAttribute("aria-hidden")).toBe("true");
    dispose();
  });

  it("keeps live card overlays aligned with the graph viewport and shows explicit ownership", async () => {
    const graph = controller();
    let publishViewport: ((snapshot: FactoryGraphSnapshot) => void) | undefined;
    let publishHover: ((ticketId: string | null) => void) | undefined;
    const mountFactoryGraph = vi.fn(
      (_container: HTMLElement, _input: unknown, options: FactoryGraphMountOptions = {}) => {
        publishViewport = options.onViewportChange;
        publishHover = options.onTicketHover;
        return graph;
      },
    );
    const container = document.createElement("div");
    document.body.append(container);
    const assigned = {
      id: "ob-graph.assigned",
      title: "A long graph card title that remains available to assistive technology",
      status: "in_progress",
      priority: "urgent",
      agentId: "programador",
      updatedAt: Date.now() - 60_000,
      metadata: { tickets: { type: "task", dependencyCount: 2, dependentCount: 1, commentCount: 3 } },
    };
    const unassigned = {
      id: "ob-graph.unassigned",
      title: "Unassigned graph card",
      status: "open",
      priority: "normal",
    };
    const unknown = {
      id: "ob-graph.unknown",
      title: "Unknown agent graph card",
      status: "open",
      priority: "normal",
      agentId: "retired-agent",
    };
    const nodes = [assigned, unassigned, unknown].map((card) => ({
      id: card.id,
      card: card as never,
      parentId: null,
      containerId: null,
      epicId: null,
      hiddenRelationCount: 1,
      filteredOut: false,
      hiddenParent: false,
    }));
    const dispose = render(() => createComponent(GraphView, {
      graph: { ...emptyGraph(), nodes },
      agentsList: {
        defaultId: "default-agent",
        agents: [{ id: "programador", name: "Programador", identity: undefined } as never],
      },
      loadRenderer: async () => ({ mountFactoryGraph }),
    }), container);

    await vi.waitFor(() => expect(publishViewport).toBeTypeOf("function"));
    publishViewport!({
      nodes: [{
        id: assigned.id,
        label: assigned.title,
        parent: undefined,
        isParent: false,
        position: { x: 145, y: 104 },
        bounds: { x1: 25, y1: 40, x2: 265, y2: 168 },
        renderedBounds: { x1: 31, y1: 47, x2: 331, y2: 207 },
      }],
      edges: [],
      zoom: 1.25,
      pan: { x: 3, y: 4 },
      panningEnabled: true,
      zoomingEnabled: true,
    });
    flush();

    const cards = [...container.querySelectorAll<HTMLButtonElement>(".factory-graph-card")];
    expect(cards[0]!.style.transform).toContain("translate3d(31px, 47px");
    expect(cards[0]!.style.transform).toContain("scale(1.25)");
    expect(cards[0]!.textContent).toContain("A long graph card title");
    const title = cards[0]!.querySelector<HTMLElement>(".factory-graph-card__title")!;
    expect(title.textContent).toBe(assigned.title);
    expect(title.title).toBe(assigned.title);
    expect(cards[0]!.getAttribute("aria-label")).toBe(`Open ${assigned.id}: ${assigned.title}`);
    expect(cards[0]!.textContent).toContain("Programador");
    expect(cards[0]!.querySelector("[data-test-agent-avatar]")).not.toBeNull();
    expect(cards[0]!.textContent).toContain("1 hidden relation");
    expect(cards[1]!.textContent).toContain("Unassigned");
    expect(cards[1]!.querySelector("[data-test-agent-avatar]")).toBeNull();
    expect(cards[2]!.textContent).toContain("retired-agent");
    expect(cards[2]!.textContent).not.toContain("Programador");
    expect(cards[2]!.querySelector("[data-test-agent-avatar]")).not.toBeNull();
    publishHover!(assigned.id);
    flush();
    expect(cards[0]!.classList.contains("factory-graph-card--hovered")).toBe(true);
    dispose();
  });

  it("reconciles repeated graph updates without stale or duplicate cards", async () => {
    const graph = controller();
    const mountFactoryGraph = vi.fn(() => graph);
    const entry = (id: string) => ({
      id,
      card: { id, title: id, status: "open", priority: "normal" } as never,
      parentId: null,
      containerId: null,
      epicId: null,
      hiddenRelationCount: 0,
      filteredOut: false,
      hiddenParent: false,
    });
    let setGraph!: (value: FactoryFilteredGraph) => void;
    const container = document.createElement("div");
    document.body.append(container);
    const dispose = render(() => {
      const [current, update] = createSignal<FactoryFilteredGraph>({
        ...emptyGraph(),
        nodes: [entry("first")],
      });
      setGraph = update;
      return createComponent(GraphView, {
        get graph() {
          return current();
        },
        loadRenderer: async () => ({ mountFactoryGraph }),
      });
    }, container);

    await vi.waitFor(() => {
      expect(mountFactoryGraph).toHaveBeenCalledOnce();
      expect(container.querySelectorAll(".factory-graph-card")).toHaveLength(1);
    });
    setGraph({ ...emptyGraph(), nodes: [entry("second")] });
    flush();
    expect([...container.querySelectorAll("[data-graph-ticket-id]")].map((node) =>
      node.getAttribute("data-graph-ticket-id"),
    )).toEqual(["second"]);
    setGraph({ ...emptyGraph(), nodes: [entry("first"), entry("second")] });
    flush();
    expect(container.querySelectorAll(".factory-graph-card")).toHaveLength(2);
    dispose();
    expect(graph.dispose).toHaveBeenCalledOnce();
  });
});
