import { afterEach, beforeEach, vi } from "vitest";
import { installDomComponents } from "./dom-host.ts";
import { factoryTestHost } from "./host.setup.ts";

const missingPopoverMethods = (["showPopover", "hidePopover"] as const).filter(
  (method) => typeof HTMLElement.prototype[method] !== "function",
);
beforeEach(() => {
  // The viewer remembers the last view in local storage (ob-3i5.24); one test's
  // choice must not become the next test's starting state.
  window.localStorage.clear();
  // The unit DOM has no top layer. Browser coverage owns native dismissal behavior.
  for (const method of missingPopoverMethods) {
    Object.defineProperty(HTMLElement.prototype, method, {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  }
  installDomComponents(factoryTestHost().host);
});

afterEach(() => {
  document.body.replaceChildren();
  for (const method of missingPopoverMethods) {
    Reflect.deleteProperty(HTMLElement.prototype, method);
  }
});
