export function loadFactoryGraphRenderer() {
  // This is deliberately not a static dependency of the ordinary board path.
  return import("./graph-renderer.ts");
}

export function loadFactoryGraphView() {
  // Loading the presentation never reaches Cytoscape from the ordinary board.
  return import("./graph-view.tsx");
}
