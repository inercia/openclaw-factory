import "./test/dom.setup.ts";
import { assert } from "vitest";
import type { ControlUiPage } from "openclaw/plugin-sdk/control-ui";
import { expect, it, vi } from "vitest";
import factoryPlugin from "./index.ts";
import { factoryTestHost } from "./test/host.setup.ts";
import { createViewContext } from "./test/host.ts";

const page = vi.hoisted(() => ({ evaluations: 0, mount: vi.fn() }));
// mock-isolation: Count page evaluation without importing the page through the mock itself.
vi.mock("./pages/workboard/workboard-page.tsx", () => {
  page.evaluations += 1;
  return { createFactoryPage: () => page.mount };
});

// Factory intentionally does not register the predecessor's board widget.
// Lazy page, navigation and accessory behavior is covered by the active mount suites.
it.skip("registers navigation, accessories and widgets without evaluating the page", async () => {
  const { host, registrations } = factoryTestHost();
  const dispose = await factoryPlugin.activate(host);
  try {
    expect(registrations.has("navigation/factory")).toBe(true);
    expect(registrations.has("accessory/linked-card")).toBe(true);
    expect(registrations.has("widget/board")).toBe(true);
    expect(page.evaluations).toBe(0);
    const registered = registrations.get("page/factory") as ControlUiPage;
    const container = document.createElement("div");
    const context = createViewContext(host, {});
    const handle = registered.mount(container, context);
    assert.ok(handle, "lazy handle");
    try {
      await vi.dynamicImportSettled();
      expect(page.evaluations).toBe(1);
      handle.update?.(context);
      expect(page.mount).toHaveBeenCalledExactlyOnceWith(container, context);
    } finally {
      handle.dispose?.();
    }
  } finally {
    dispose?.();
  }
});
