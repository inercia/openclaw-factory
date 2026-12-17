import cytoscape, { type Core, type ElementDefinition } from "cytoscape";
import dagre from "cytoscape-dagre";

cytoscape.use(dagre);

export const FACTORY_GRAPH_CARD_WIDTH = 240;
export const FACTORY_GRAPH_CARD_HEIGHT = 156;

type GraphBounds = { x1: number; y1: number; x2: number; y2: number };

function ticketBounds(
  node: cytoscape.NodeSingular,
  rendered: boolean,
): GraphBounds | undefined {
  if (!node.hasClass("factory-ticket")) return undefined;
  const scale = rendered ? node.cy().zoom() : 1;
  const center = rendered ? node.renderedPosition() : node.position();
  const halfWidth = FACTORY_GRAPH_CARD_WIDTH * scale / 2;
  const halfHeight = FACTORY_GRAPH_CARD_HEIGHT * scale / 2;
  return {
    x1: center.x - halfWidth,
    y1: center.y - halfHeight,
    x2: center.x + halfWidth,
    y2: center.y + halfHeight,
  };
}

export type FactoryGraphDirection = "vertical" | "horizontal";

export type FactoryGraphInput = {
  nodes: readonly ElementDefinition[];
  edges: readonly ElementDefinition[];
};

export type FactoryGraphSnapshot = {
  nodes: Array<{
    id: string;
    label: string | undefined;
    parent: string | undefined;
    isParent: boolean;
    position: { x: number; y: number };
    bounds: { x1: number; y1: number; x2: number; y2: number };
    renderedBounds?: { x1: number; y1: number; x2: number; y2: number };
  }>;
  edges: Array<{
    id: string;
    label: string | undefined;
    source: string;
    target: string;
  }>;
  zoom: number;
  pan: { x: number; y: number };
  panningEnabled: boolean;
  zoomingEnabled: boolean;
};

export type FactoryGraphView = {
  update(input: FactoryGraphInput): void;
  layout(direction?: FactoryGraphDirection): void;
  resize(): void;
  fit(): void;
  setZoom(zoom: number): void;
  panBy(x: number, y: number): void;
  snapshot(): FactoryGraphSnapshot;
  destroyed(): boolean;
  dispose(): void;
};

export type FactoryGraphMountOptions = {
  direction?: FactoryGraphDirection;
  headless?: boolean;
  onTicketActivate?: (ticketId: string) => void;
  onTicketHover?: (ticketId: string | null) => void;
  onViewportChange?: (snapshot: FactoryGraphSnapshot) => void;
};

function graphSnapshot(cy: Core): FactoryGraphSnapshot {
  if (cy.destroyed()) return {
    nodes: [],
    edges: [],
    zoom: 0,
    pan: { x: 0, y: 0 },
    panningEnabled: false,
    zoomingEnabled: false,
  };
  return {
    nodes: cy.nodes().map((node) => ({
      id: node.id(),
      label: node.data("label") as string | undefined,
      parent: node.parent().empty() ? undefined : node.parent().first().id(),
      isParent: node.isParent(),
      position: { ...node.position() },
      bounds: ticketBounds(node, false)
        ?? { ...node.boundingBox({ includeLabels: false, includeOverlays: false }) },
      renderedBounds: ticketBounds(node, true)
        ?? { ...node.renderedBoundingBox({ includeLabels: false, includeOverlays: false }) },
    })),
    edges: cy.edges().map((edge) => ({
      id: edge.id(),
      label: edge.data("label") as string | undefined,
      source: edge.source().id(),
      target: edge.target().id(),
    })),
    zoom: cy.zoom(),
    pan: { ...cy.pan() },
    panningEnabled: cy.userPanningEnabled(),
    zoomingEnabled: cy.userZoomingEnabled(),
  };
}

function hostColor(container: HTMLElement, token: string, fallback: string): string {
  const value = getComputedStyle(container).getPropertyValue(token).trim();
  if (!value) return fallback;
  // Cytoscape parses CSS colors differently from the browser and rejects some
  // otherwise valid host-theme values (notably color-mix() and alpha hex).
  // Resolve every token through a one-pixel canvas, compositing transparency
  // into a conventional rgb() value that both canvas renderers understand.
  const canvas = container.ownerDocument.createElement("canvas");
  canvas.width = 1;
  canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return fallback;
  try {
    context.fillStyle = "white";
    context.fillRect(0, 0, 1, 1);
    context.fillStyle = value;
    context.fillRect(0, 0, 1, 1);
    const pixel = context.getImageData(0, 0, 1, 1).data;
    return `rgb(${pixel[0]}, ${pixel[1]}, ${pixel[2]})`;
  } catch {
    return fallback;
  }
}

function graphStyle(container: HTMLElement): cytoscape.StylesheetCSS[] {
  const background = hostColor(container, "--bg", "black");
  const raised = hostColor(container, "--bg-elevated", "dimgray");
  const surface = hostColor(container, "--panel-strong", "slategray");
  const text = hostColor(container, "--text-strong", "white");
  const muted = hostColor(container, "--text-muted", "lightgray");
  const line = hostColor(container, "--border-strong", "gray");
  const accent = hostColor(container, "--accent", "dodgerblue");
  const danger = hostColor(container, "--danger", "crimson");
  const warn = hostColor(container, "--warn", "goldenrod");
  const info = hostColor(container, "--info", "deepskyblue");
  const ok = hostColor(container, "--ok", "seagreen");
  return [
    {
      selector: "node",
      css: {
        label: "data(label)",
        "text-wrap": "wrap",
        "text-valign": "center",
        "text-halign": "center",
        "background-color": surface,
        color: text,
        "font-family": "system-ui, sans-serif",
        "font-size": 12,
        "text-max-width": "216px",
        "text-overflow-wrap": "anywhere",
        width: FACTORY_GRAPH_CARD_WIDTH,
        height: FACTORY_GRAPH_CARD_HEIGHT,
        shape: "round-rectangle",
        "border-color": line,
        "border-width": 1,
      },
    },
    {
      selector: "node.factory-ticket",
      css: {
        label: "",
        "background-opacity": 0,
        "border-opacity": 0,
      },
    },
    { selector: "node.status-open", css: { "border-color": warn } },
    { selector: "node.status-in_progress", css: { "border-color": info } },
    { selector: "node.status-blocked", css: { "border-color": danger } },
    { selector: "node.status-deferred", css: { "border-color": warn } },
    { selector: "node.status-closed", css: { "border-color": ok } },
    { selector: "node.priority-urgent", css: { "border-width": 3, "border-color": danger } },
    { selector: "node.priority-high", css: { "border-width": 2, "border-color": warn } },
    // The HTML overlay owns the visible border. A hidden Cytoscape border would
    // otherwise enlarge edge anchors beyond the actual card bounds.
    { selector: "node.factory-ticket", css: { "border-width": 0 } },
    { selector: "node.is-archived", css: { "background-opacity": 0.6 } },
    {
      selector: ":parent",
      css: {
        label: "data(label)",
        "text-valign": "top",
        "text-halign": "center",
        "background-color": background,
        "background-opacity": 0.54,
        "border-color": accent,
        "border-width": 1,
        padding: "36px",
        shape: "round-rectangle",
        "font-size": 13,
        "font-weight": 700,
      },
    },
    {
      selector: ":parent.is-filtered",
      css: {
        "border-style": "dashed",
        "background-opacity": 0.28,
        color: muted,
      },
    },
    {
      selector: "edge",
      css: {
        label: "data(label)",
        "curve-style": "bezier",
        "target-arrow-shape": "triangle",
        "line-color": line,
        "target-arrow-color": line,
        color: muted,
        "text-background-color": raised,
        "text-background-opacity": 1,
        "text-background-padding": "3px",
        "font-size": 11,
        width: 1.5,
      },
    },
    {
      selector: "edge.is-unknown",
      css: {
        "line-style": "dashed",
        color: text,
      },
    },
  ];
}

function rankDirection(direction: FactoryGraphDirection): "TB" | "LR" {
  return direction === "horizontal" ? "LR" : "TB";
}

function graphElements(input: FactoryGraphInput): ElementDefinition[] {
  return [...input.nodes, ...input.edges];
}

function graphTopology(input: FactoryGraphInput): string {
  const elements = graphElements(input).map((element) => {
    const data = element.data ?? {};
    return [data.id, data.source, data.target, data.parent];
  });
  return JSON.stringify(elements.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right))));
}

/**
 * Owns the Cytoscape instance for one mounted graph surface. The wrapper keeps
 * updates on one core, observes its container once, and destroys both the
 * renderer and observer on disposal.
 */
export function mountFactoryGraph(
  container: HTMLElement,
  input: FactoryGraphInput,
  options: FactoryGraphMountOptions = {},
): FactoryGraphView {
  let direction = options.direction ?? "vertical";
  let topology = graphTopology(input);
  const cy: Core = cytoscape({
    container: options.headless ? undefined : container,
    elements: graphElements(input),
    layout: { name: "preset" },
    headless: options.headless === true,
    styleEnabled: !options.headless,
    userPanningEnabled: true,
    userZoomingEnabled: true,
    boxSelectionEnabled: false,
    style: graphStyle(container),
  });
  let viewportQueued = false;
  const scheduleViewportChange = () => {
    if (viewportQueued || cy.destroyed()) return;
    viewportQueued = true;
    queueMicrotask(() => {
      viewportQueued = false;
      if (!cy.destroyed()) options.onViewportChange?.(graphSnapshot(cy));
    });
  };
  const observer = typeof ResizeObserver === "undefined"
    ? undefined
    : new ResizeObserver(() => {
      cy.resize();
      scheduleViewportChange();
    });
  observer?.observe(container);
  cy.on("tap", "node[kind = 'ticket']", (event) => {
    const ticketId = event.target.id();
    if (ticketId) options.onTicketActivate?.(ticketId);
  });
  cy.on("mouseover", "node[kind = 'ticket']", (event) => {
    options.onTicketHover?.(event.target.id() || null);
  });
  cy.on("mouseout", "node[kind = 'ticket']", () => options.onTicketHover?.(null));
  cy.on("pan zoom resize layoutstop position", scheduleViewportChange);

  const applyLayout = () => {
    cy.layout({
      name: "dagre",
      rankDir: rankDirection(direction),
      animate: false,
      fit: true,
      padding: 32,
    } as cytoscape.LayoutOptions & { rankDir: "TB" | "LR" }).run();
  };
  applyLayout();
  scheduleViewportChange();

  return {
    update(nextInput) {
      if (cy.destroyed()) return;
      const nextTopology = graphTopology(nextInput);
      cy.batch(() => {
        if (nextTopology === topology) {
          for (const definition of graphElements(nextInput)) {
            const element = cy.getElementById(String(definition.data?.id));
            if (definition.data) element.data(definition.data);
            element.classes(definition.classes ?? "");
          }
          return;
        }
        cy.elements().remove();
        cy.add(graphElements(nextInput));
      });
      if (nextTopology !== topology) {
        topology = nextTopology;
        applyLayout();
      } else {
        scheduleViewportChange();
      }
    },
    layout(nextDirection) {
      if (cy.destroyed()) return;
      if (nextDirection) direction = nextDirection;
      applyLayout();
    },
    resize() {
      if (!cy.destroyed()) {
        cy.resize();
        scheduleViewportChange();
      }
    },
    fit() {
      if (!cy.destroyed()) {
        cy.fit(undefined, 32);
        scheduleViewportChange();
      }
    },
    setZoom(zoom) {
      if (!cy.destroyed()) {
        cy.zoom(zoom);
        scheduleViewportChange();
      }
    },
    panBy(x, y) {
      if (cy.destroyed()) return;
      const pan = cy.pan();
      cy.pan({ x: pan.x + x, y: pan.y + y });
      scheduleViewportChange();
    },
    snapshot: () => graphSnapshot(cy),
    destroyed: () => cy.destroyed(),
    dispose() {
      if (cy.destroyed()) return;
      observer?.disconnect();
      cy.destroy();
    },
  };
}
