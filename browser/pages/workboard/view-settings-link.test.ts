import { expect, it, vi } from "vitest";
import { expectDefined } from "@openclaw/normalization-core";
import "../../test/dom.setup.ts";
import { createFactoryView } from "./view.test-support.ts";

function settingsTrigger(container: Element) {
  return container.querySelector<HTMLButtonElement>(
    ".factory-heading__actions .factory-settings",
  );
}

function settingsMenu(container: Element) {
  return expectDefined(
    container.querySelector<HTMLElement>(".factory-settings-menu"),
    "settings menu",
  );
}

it("renders the Settings menu trigger last in the header actions", () => {
  const view = createFactoryView({
    canWrite: true,
    settingsHref: "/base/?view=settings",
    onOpenDashboardSettings: vi.fn(),
  });
  view.renderView();
  const actions = view.container.querySelector(".factory-heading__actions")!;
  const trigger = settingsTrigger(view.container)!;
  expect(trigger).not.toBeNull();
  expect([...actions.children].at(-1)).toBe(trigger);
  expect(trigger.getAttribute("aria-label")).toBe("Settings");
  expect(trigger.getAttribute("title")).toBe("Open Factory settings");
  expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
  const cleanup = [...actions.children].findIndex((child) =>
    child.classList.contains("factory-cleanup"),
  );
  expect(cleanup).toBeGreaterThan(-1);
  expect(cleanup).toBeLessThan([...actions.children].indexOf(trigger));
});

it("renders plugin and dashboard destinations in the menu", () => {
  const onOpenDashboardSettings = vi.fn();
  const view = createFactoryView({
    settingsHref: "/openclaw/?view=settings",
    onOpenDashboardSettings,
  });
  view.renderView();
  const menu = settingsMenu(view.container);
  const items = [...menu.querySelectorAll<HTMLElement>('[role="menuitem"]')];
  expect(items.map((item) => item.textContent?.trim())).toEqual([
    "Plugin settings",
    "Dashboard settings",
  ]);
  expect(items[0]?.tagName).toBe("A");
  expect(items[0]?.getAttribute("href")).toBe("/openclaw/?view=settings");
  (items[1] as HTMLButtonElement).click();
  expect(onOpenDashboardSettings).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(settingsTrigger(view.container));
});

it("stays available on a read-only board", () => {
  const onOpenDashboardSettings = vi.fn();
  const view = createFactoryView({ canWrite: false, onOpenDashboardSettings });
  view.renderView();
  expect(view.container.querySelector(".factory-cleanup")).toBeNull();
  const trigger = settingsTrigger(view.container)!;
  expect(trigger.disabled).toBe(false);
  expect(settingsMenu(view.container).querySelectorAll('[role="menuitem"]')).toHaveLength(1);
});

it("omits Plugin settings when the host has no settings destination", () => {
  const view = createFactoryView({ onOpenDashboardSettings: vi.fn() });
  view.renderView();
  const items = settingsMenu(view.container).querySelectorAll('[role="menuitem"]');
  expect(items).toHaveLength(1);
  expect(items[0]?.textContent?.trim()).toBe("Dashboard settings");
});

it("supports ArrowDown and Escape keyboard navigation", async () => {
  const view = createFactoryView({
    settingsHref: "/base/?view=settings",
    onOpenDashboardSettings: vi.fn(),
  });
  view.renderView();
  const trigger = settingsTrigger(view.container)!;
  const menu = settingsMenu(view.container);
  menu.hidePopover = vi.fn();

  trigger.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  await Promise.resolve();
  expect(document.activeElement?.textContent?.trim()).toBe("Plugin settings");

  document.activeElement?.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
  );
  expect(menu.hidePopover).toHaveBeenCalledTimes(1);
  expect(document.activeElement).toBe(trigger);
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("keeps delivery policy errors out of the board body", () => {
  const view = createFactoryView({ canWrite: true, onOpenDashboardSettings: vi.fn() });
  view.state.loaded = true;
  view.state.deliveryPolicyError = "The board is busy; retrying";
  view.renderView();
  expect(view.container.querySelector(".factory-delivery-notice")).toBeNull();
  expect(view.container.querySelector('[role="alert"]')).toBeNull();
});

it("omits the control when neither destination is available", () => {
  const view = createFactoryView({ canWrite: true });
  view.renderView();
  expect(settingsTrigger(view.container)).toBeNull();
  expect(view.container.querySelector(".factory-settings-menu")).toBeNull();
});
