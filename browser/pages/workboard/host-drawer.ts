/**
 * ticket: opening this plugin from the sidebar must not leave the overlay on top
 * of it (ob-3i5.33).
 *
 * Built-in sidebar entries navigate through the shell, which closes its own
 * navigation drawer before routing. A plugin page is reached through its link
 * instead, so the drawer stays open and covers the page until the person
 * dismisses it manually. The host exposes no API for a plugin to close that
 * drawer, so this uses the control the shell wires to its own close path: the
 * backdrop click runs the same dismissal (including focus restoration) that a
 * person would trigger.
 *
 * This only acts while the overlay is genuinely open. A persistent desktop
 * sidebar never carries that state, so it is left alone.
 */
const SHELL_OPEN_CLASS = "shell--nav-drawer-open";
const SHELL_SELECTOR = ".shell";
const BACKDROP_SELECTOR = ".shell-nav-backdrop";

export function dismissSidebarOverlay(doc: Document | undefined = globalThis.document): boolean {
  const root = doc;
  if (!root) return false;
  const shell = root.querySelector(SHELL_SELECTOR);
  if (!shell?.classList.contains(SHELL_OPEN_CLASS)) return false;
  const backdrop = root.querySelector<HTMLElement>(BACKDROP_SELECTOR);
  if (!backdrop) return false;
  backdrop.click();
  return true;
}
