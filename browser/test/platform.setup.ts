import { vi } from "vitest";

// Keep missing top-layer methods available through onTestFinished cleanup.
for (const method of ["showPopover", "hidePopover"] as const) {
  if (typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype[method] !== "function") {
    Object.defineProperty(HTMLElement.prototype, method, {
      configurable: true, writable: true, value: vi.fn(),
    });
  }
}
