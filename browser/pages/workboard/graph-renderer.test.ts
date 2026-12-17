import "../../test/dom.setup.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FactoryGraphInput } from "./graph-renderer.ts";
import {
  FACTORY_GRAPH_CARD_HEIGHT,
  FACTORY_GRAPH_CARD_WIDTH,
  mountFactoryGraph,
} from "./graph-renderer.ts";

function renderedContainer(): HTMLElement {
  const canvasContext = new Proxy({
    measureText: (text: string) => ({ width: text.length * 8 }),
  }, {
    get(target, key) {
      return key in target ? target[key as keyof typeof target] : vi.fn();
    },
  }) as unknown as CanvasRenderingContext2D;
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(canvasContext);
  const container = document.createElement("div");
  Object.defineProperties(container, {
    clientWidth: { value: 800 },
    clientHeight: { value: 600 },
  });
  container.getBoundingClientRect = () => ({
    width: 800,
    height: 600,
    top: 0,
    left: 0,
    right: 800,
    bottom: 600,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  });
  return container;
}

function fixture(label = "Blocks"): FactoryGraphInput {
  return {
    nodes: [
      { data: { id: "epic", label: "Graph epic" } },
      { data: { id: "task-a", label: "Task A", parent: "epic" }, classes: "factory-ticket" },
      { data: { id: "task-b", label: "Task B", parent: "epic" }, classes: "factory-ticket" },
      { data: { id: "task-c", label: "Task C" }, classes: "factory-ticket" },
    ],
    edges: [
      { data: { id: "blocks-ab", source: "task-a", target: "task-b", label } },
      { data: { id: "related-bc", source: "task-b", target: "task-c", label: "Related" } },
    ],
  };
}

describe("Factory graph renderer", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("renders labelled directed edges and compound epic membership", () => {
    const graph = mountFactoryGraph(renderedContainer(), fixture());
    try {
      const snapshot = graph.snapshot();
      expect(snapshot.edges).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "blocks-ab", label: "Blocks", source: "task-a", target: "task-b" }),
        expect.objectContaining({ id: "related-bc", label: "Related", source: "task-b", target: "task-c" }),
      ]));
      expect(snapshot.nodes).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: "epic", isParent: true }),
        expect.objectContaining({ id: "task-a", parent: "epic" }),
        expect.objectContaining({ id: "task-b", parent: "epic" }),
      ]));
      const ticket = snapshot.nodes.find((node) => node.id === "task-c")!;
      expect(ticket.bounds.x2 - ticket.bounds.x1).toBe(FACTORY_GRAPH_CARD_WIDTH);
      expect(ticket.bounds.y2 - ticket.bounds.y1).toBe(FACTORY_GRAPH_CARD_HEIGHT);
      const epic = snapshot.nodes.find((node) => node.id === "epic")!;
      for (const child of snapshot.nodes.filter((node) => node.parent === "epic")) {
        expect(child.bounds.x1).toBeGreaterThanOrEqual(epic.bounds.x1);
        expect(child.bounds.y1).toBeGreaterThanOrEqual(epic.bounds.y1);
        expect(child.bounds.x2).toBeLessThanOrEqual(epic.bounds.x2);
        expect(child.bounds.y2).toBeLessThanOrEqual(epic.bounds.y2);
      }
    } finally {
      graph.dispose();
    }
  });

  it("lays out vertically and horizontally with zoom, pan and fit controls", () => {
    const graph = mountFactoryGraph(renderedContainer(), fixture(), {
      direction: "vertical",
    });
    try {
      const taskPosition = (id: string) => graph.snapshot().nodes.find((node) => node.id === id)!.position;
      const aVertical = taskPosition("task-a");
      const bVertical = taskPosition("task-b");
      expect(Math.abs(aVertical.y - bVertical.y)).toBeGreaterThan(Math.abs(aVertical.x - bVertical.x));

      graph.layout("horizontal");
      const aHorizontal = taskPosition("task-a");
      const bHorizontal = taskPosition("task-b");
      expect(Math.abs(aHorizontal.x - bHorizontal.x)).toBeGreaterThan(Math.abs(aHorizontal.y - bHorizontal.y));

      graph.setZoom(2);
      expect(graph.snapshot().zoom).toBe(2);
      expect(graph.snapshot().panningEnabled).toBe(true);
      expect(graph.snapshot().zoomingEnabled).toBe(true);
      expect(() => graph.panBy(12, -7)).not.toThrow();
      expect(() => graph.fit()).not.toThrow();
    } finally {
      graph.dispose();
    }
  });

  it("updates one renderer and disposes its sole resize observer", () => {
    const observed: FakeResizeObserver[] = [];
    class FakeResizeObserver {
      readonly observe = vi.fn();
      readonly disconnect = vi.fn();
      constructor(_callback: ResizeObserverCallback) {
        observed.push(this);
      }
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    const container = document.createElement("div");
    const graph = mountFactoryGraph(container, fixture(), { headless: true });
    expect(observed).toHaveLength(1);
    expect(observed[0]!.observe).toHaveBeenCalledExactlyOnceWith(container);

    graph.setZoom(1.7);
    const positionBeforeRefresh = graph.snapshot().nodes.find((node) => node.id === "task-a")!.position;

    graph.update(fixture("Depends on"));
    expect(observed).toHaveLength(1);
    expect(graph.snapshot().edges.find((edge) => edge.id === "blocks-ab")?.label).toBe("Depends on");
    expect(graph.snapshot().zoom).toBe(1.7);
    expect(graph.snapshot().nodes.find((node) => node.id === "task-a")!.position).toEqual(positionBeforeRefresh);
    graph.resize();

    graph.update({
      ...fixture(),
      nodes: fixture().nodes.concat({ data: { id: "task-d", label: "Task D" } }),
    });
    expect(graph.snapshot().nodes.map((node) => node.id)).toContain("task-d");

    graph.dispose();
    expect(observed[0]!.disconnect).toHaveBeenCalledOnce();
    expect(graph.destroyed()).toBe(true);
    graph.dispose();
    expect(observed[0]!.disconnect).toHaveBeenCalledOnce();
  });

  it("publishes rendered ticket bounds after layout, zoom and pan changes", async () => {
    const onViewportChange = vi.fn();
    const graph = mountFactoryGraph(renderedContainer(), fixture(), { onViewportChange });
    try {
      await vi.waitFor(() => expect(onViewportChange).toHaveBeenCalled());
      const initial = onViewportChange.mock.lastCall![0];
      expect(initial.nodes.find((node: { id: string }) => node.id === "task-a")?.renderedBounds)
        .toEqual(expect.objectContaining({ x1: expect.any(Number), y1: expect.any(Number) }));

      graph.setZoom(1.5);
      await vi.waitFor(() => expect(onViewportChange.mock.lastCall![0].zoom).toBe(1.5));
      const beforePan = onViewportChange.mock.lastCall![0].pan;
      graph.panBy(13, -9);
      await vi.waitFor(() => {
        const next = onViewportChange.mock.lastCall![0].pan;
        expect(next).toEqual({ x: beforePan.x + 13, y: beforePan.y - 9 });
      });
    } finally {
      graph.dispose();
    }
  });

  it("keeps repeated large-graph refreshes on one renderer without stale nodes", () => {
    const largeFixture = (): FactoryGraphInput => {
      const nodes = Array.from({ length: 120 }, (_, index) => ({
        data: { id: `task-${index}`, label: `Task ${index}` },
      }));
      const edges = nodes.slice(1).map((node, index) => ({
        data: {
          id: `edge-${index}`,
          source: node.data.id,
          target: nodes[index]!.data.id,
          label: "Depends on",
        },
      }));
      return { nodes, edges };
    };
    const graph = mountFactoryGraph(renderedContainer(), largeFixture(), { headless: true });
    try {
      for (let revision = 0; revision < 12; revision += 1) {
        const next = largeFixture();
        const final = next.nodes[0]!;
        final.data = { ...final.data, label: `Task 0 revision ${revision}` };
        graph.update(next);
      }
      expect(graph.snapshot().nodes).toHaveLength(120);
      expect(graph.snapshot().edges).toHaveLength(119);
      expect(graph.snapshot().nodes.find((node) => node.id === "task-0")?.label).toBe(
        "Task 0 revision 11",
      );

      const complete = largeFixture();
      const nodes = complete.nodes.slice(0, 80);
      const nodeIds = new Set(nodes.map((node) => node.data?.id));
      const reduced = {
        nodes,
        edges: complete.edges.filter((edge) =>
          nodeIds.has(edge.data?.source) && nodeIds.has(edge.data?.target),
        ),
      };
      graph.update(reduced);
      expect(graph.snapshot().nodes).toHaveLength(80);
      expect(graph.snapshot().nodes.some((node) => node.id === "task-119")).toBe(false);
    } finally {
      graph.dispose();
    }
  });
});
