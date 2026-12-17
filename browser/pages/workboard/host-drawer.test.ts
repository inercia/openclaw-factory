import "../../test/dom.setup.ts";
import { expect, it, vi } from "vitest";
import { dismissSidebarOverlay } from "./host-drawer.ts";

function shell(options: { open: boolean; backdrop?: boolean }) {
  const root = document.createElement("div");
  root.className = options.open ? "shell shell--mobile-nav shell--nav-drawer-open" : "shell";
  const backdrop = document.createElement("button");
  backdrop.className = "shell-nav-backdrop";
  const onClose = vi.fn();
  backdrop.addEventListener("click", onClose);
  if (options.backdrop !== false) root.append(backdrop);
  document.body.append(root);
  return { root, backdrop, onClose };
}

it("closes an open navigation overlay through the backdrop the shell wires", () => {
  const { root, onClose } = shell({ open: true });
  expect(dismissSidebarOverlay()).toBe(true);
  expect(onClose).toHaveBeenCalledOnce();
  root.remove();
});

it("leaves a persistent sidebar alone", () => {
  // Desktop keeps the sidebar visible; there is no overlay to dismiss.
  const { root, onClose } = shell({ open: false });
  expect(dismissSidebarOverlay()).toBe(false);
  expect(onClose).not.toHaveBeenCalled();
  root.remove();
});

it("reports nothing to do when the overlay has no backdrop", () => {
  const { root } = shell({ open: true, backdrop: false });
  expect(dismissSidebarOverlay()).toBe(false);
  root.remove();
});
