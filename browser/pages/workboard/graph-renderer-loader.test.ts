import { expect, it, vi } from "vitest";

const renderer = vi.hoisted(() => ({ evaluations: 0, mountFactoryGraph: vi.fn() }));
vi.mock("./graph-renderer.ts", () => {
  renderer.evaluations += 1;
  return { mountFactoryGraph: renderer.mountFactoryGraph };
});

it("does not evaluate the graph renderer until its loader is activated", async () => {
  const { loadFactoryGraphRenderer } = await import("./graph-renderer-loader.ts");
  expect(renderer.evaluations).toBe(0);

  const view = await import("./graph-view.tsx");
  expect(view.FactoryGraphView).toBeTypeOf("function");
  expect(renderer.evaluations).toBe(0);

  const loaded = await loadFactoryGraphRenderer();
  expect(renderer.evaluations).toBe(1);
  expect(loaded.mountFactoryGraph).toBe(renderer.mountFactoryGraph);
});
