import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";

import { waitForFast } from "../../test/wait-for.ts";
import type { DashboardSettingsPatch } from "../../lib/factory/dashboard-settings.ts";
import type { SelectPicker } from "./view.test-support.ts";
import { mountPage } from "./workboard-page.test-support.ts";

type Settings = ReturnType<typeof baseSettings>;

function baseSettings(overrides: Partial<{
  sources: Record<string, "store" | "plugin" | "default">;
  worktree: "off" | "auto" | "required";
  wakeUp: boolean;
  autoWake: boolean;
  capacity: number;
  cleanup: boolean;
  autoClose: boolean;
  autoIntegrate: boolean;
  unblock: boolean;
  nudgeIdleMinutes?: number;
  nudgeInProgressMinutes?: number;
}> = {}) {
  return {
    workspaceId: "alpha",
    sessions: {
      group: "",
      wakeUpEnabled: overrides.wakeUp ?? true,
      archiveOnDeparture: true,
      archiveOnDepartureIdleMs: 60_000,
      openAfterStart: true,
      worktree: overrides.worktree ?? ("off" as const),
    },
    schedulerCleanupOrphanSessions: overrides.cleanup ?? false,
    schedulerAutoCloseCompletedEpics: overrides.autoClose,
    schedulerAutoIntegrate: overrides.autoIntegrate ?? true,
    schedulerUnblockWhenDependenciesClosed: overrides.unblock ?? false,
    schedulerCapacity: overrides.capacity ?? 2,
    nudge: {
      idleMinutes: overrides.nudgeIdleMinutes ?? 15,
      inProgressMinutes: overrides.nudgeInProgressMinutes ?? 30,
    },
    deferrals: { autoWake: overrides.autoWake ?? true },
    sources: {
      "sessions.worktree": "plugin" as const,
      "sessions.worktreeBaseRef": "default" as const,
      "sessions.worktreeName": "default" as const,
      "sessions.wakeUpEnabled": "plugin" as const,
      "sessions.archiveOnDeparture": "plugin" as const,
      "sessions.archiveOnDepartureIdleMs": "plugin" as const,
      "scheduler.capacity": "plugin" as const,
      "scheduler.nudgeIdleMinutes": "plugin" as const,
      "scheduler.nudgeInProgressMinutes": "plugin" as const,
      "deferrals.autoWake": "plugin" as const,
      ...overrides.sources,
    },
    diagnostics: [],
  };
}

function baseOptions(
  update: (patch: DashboardSettingsPatch) => Promise<Settings>,
  settings: Settings = baseSettings(),
) {
  return {
    canWrite: true,
    requestTransport: {
      request: async (method: string) =>
        method === "factory.cards.list" ? { cards: [], boards: [], statuses: [] } : {},
    },
    stores: {
      list: async () => [
        {
          id: "alpha",
          name: "Alpha",
          icon: "kanban",
          columns: { hideEmpty: true, autoCollapseEmpty: false },
        },
      ],
      select: vi.fn(),
    },
    store: { save: vi.fn(async () => ({})) },
    dashboardSettings: {
      read: async () => settings,
      update,
    },
    delivery: {
      read: async () => ({
        workspaceId: "alpha",
        projectId: "aaaaaaaa-1111-4111-8111-111111111111",
        status: "setup_required" as const,
        setupReason: "fresh",
        policy: {
          schemaVersion: 1 as const,
          integrationMode: "direct_merge" as const,
          targetBranch: "main",
          review: { required: false, reviewer: "either" as const, independent: false },
          integration: {
            execution: "manual" as const,
            trigger: "explicit" as const,
            handoff: "staged" as const,
          },
          cleanup: { afterIntegration: "manual" as const },
        },
        revision: "1",
        initialized: true,
        problems: [],
        statusCustom: "",
        canSave: true,
      }),
      save: vi.fn(),
    },
  };
}

async function openSettings() {
  const trigger = document.querySelector<HTMLButtonElement>(".factory-settings");
  expect(trigger).not.toBeNull();
  trigger!.click();
  await waitForFast(() =>
    expect(document.body.querySelector('[role="menuitem"]')).not.toBeNull(),
  );
  const item = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent?.includes("Dashboard"),
  );
  expect(item).toBeTruthy();
  item!.click();
  await waitForFast(() =>
    expect(document.body.textContent).toContain("Dashboard settings"),
  );
}

async function tab(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (item) => item.textContent?.trim() === label,
  );
  expect(found).toBeTruthy();
  found!.click();
  await waitForFast(() =>
    expect(found!.getAttribute("aria-selected")).toBe("true"),
  );
}

function submitButton() {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === "Save",
  );
}

describe("dashboard settings sessions and scheduling sections", () => {
  it("saves a worktree change from the Sessions section", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({ sessions: { worktree: "required" } });
      return baseSettings({ worktree: "required", sources: { "sessions.worktree": "store" } });
    });
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Sessions");
    await waitForFast(() =>
      expect(document.body.textContent).toContain("Managed worktree"),
    );
    const select = document.querySelector<SelectPicker>(
      "#factory-dashboard-settings-sessions [data-test-select-picker]",
    )!;
    expect(select.value).toBe("off");
    select.onSelect("required");
    const submit = submitButton();
    expect(submit).toBeTruthy();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("shows a help line under every Sessions and Scheduler row", async () => {
    const page = mountPage({ connected: true, options: baseOptions(vi.fn()) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Sessions");
    await waitForFast(() => expect(document.body.textContent).toContain("Managed worktree"));
    const text = document.body.textContent ?? "";
    expect(text).toContain("Off uses the primary checkout");
    expect(text).toContain("Branch or ref new worktrees start from");
    expect(text).toContain("Prefix for new worktree names");
    expect(text).toContain("Nudges linked sessions that have gone quiet");
    expect(text).toContain("Archive a ticket's session");
    expect(text).toContain("How long the session must be quiet");
    await tab("Scheduler");
    await waitForFast(() => expect(document.body.textContent).toContain("Concurrent launches"));
    expect(document.body.textContent).toContain("Effective capacity is the lower");
    expect(document.body.textContent).toContain("Reopens deferred tickets automatically");
  });

  it("sends null when a per-dashboard value is reset to the plugin default", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({ sessions: { worktree: null } });
      return baseSettings({ sources: { "sessions.worktree": "plugin" } });
    });
    const page = mountPage({
      connected: true,
      options: baseOptions(
        update,
        baseSettings({ worktree: "auto", sources: { "sessions.worktree": "store" } }),
      ),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Sessions");
    await waitForFast(() => expect(document.body.textContent).toContain("This dashboard"));
    const useDefault = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Use plugin default",
    );
    expect(useDefault).toBeTruthy();
    useDefault!.click();
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("saves capacity, orphan cleanup, epic closure and auto-wake from the Scheduling section", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({ scheduler: { capacity: 3, cleanupOrphanSessions: true, autoCloseCompletedEpics: true }, deferrals: { autoWake: false } });
      return baseSettings({ capacity: 3, autoWake: false, cleanup: true, autoClose: true });
    });
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    await waitForFast(() => expect(document.body.textContent).toContain("Concurrent launches"));
    const capacity = document.querySelector<HTMLInputElement>(
      '#factory-dashboard-settings-scheduling input[type="number"]',
    )!;
    expect(capacity.value).toBe("2");
    capacity.value = "3";
    capacity.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const [autoIntegrate, cleanup, autoClose, , autoWake] = document.querySelectorAll<HTMLInputElement>(
      "#factory-dashboard-settings-scheduling input[type=checkbox]",
    );
    expect(autoIntegrate.checked).toBe(true);
    expect(cleanup.checked).toBe(false);
    cleanup.click();
    expect(autoClose.checked).toBe(false);
    autoClose.click();
    expect(autoWake.checked).toBe(true);
    autoWake.checked = false;
    autoWake.dispatchEvent(new Event("change", { bubbles: true }));
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("saves the automatic integration toggle", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({ scheduler: { autoIntegrate: false } });
      return baseSettings({ autoIntegrate: false });
    });
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    const checkbox = document.querySelector<HTMLInputElement>("#factory-setting-auto-integrate")!;
    expect(checkbox.checked).toBe(true);
    checkbox.checked = false;
    checkbox.dispatchEvent(new Event("change", { bubbles: true }));
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("saves the dependency-unblock authorization toggle", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({ scheduler: { unblockWhenDependenciesClosed: true } });
      return baseSettings({ unblock: true });
    });
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    const checkbox = document.querySelector<HTMLInputElement>(
      "#factory-setting-unblock-when-dependencies-closed",
    )!;
    expect(checkbox.checked).toBe(false);
    expect(document.body.textContent).toContain("Normal dependency readiness still applies");
    checkbox.click();
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("rejects a capacity outside the accepted range before writing", async () => {
    const update = vi.fn(async () => baseSettings());
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    await waitForFast(() => expect(document.body.textContent).toContain("Concurrent launches"));
    const capacity = document.querySelector<HTMLInputElement>(
      '#factory-dashboard-settings-scheduling input[type="number"]',
    )!;
    capacity.value = "99";
    capacity.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() =>
      expect(document.body.textContent).toContain("Capacity must be a whole number from 1 to 64"),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("saves nudge timing from the Scheduling section", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({
        scheduler: { nudgeIdleMinutes: 5, nudgeInProgressMinutes: 45 },
      });
      return baseSettings({ nudgeIdleMinutes: 5, nudgeInProgressMinutes: 45 });
    });
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    await waitForFast(() => expect(document.body.textContent).toContain("Session idle minutes"));
    const idle = document.querySelector<HTMLInputElement>(
      "#factory-setting-nudge-idle-minutes",
    )!;
    const inProgress = document.querySelector<HTMLInputElement>(
      "#factory-setting-nudge-in-progress-minutes",
    )!;
    expect(idle.value).toBe("15");
    expect(inProgress.value).toBe("30");
    idle.value = "5";
    idle.dispatchEvent(new InputEvent("input", { bubbles: true }));
    inProgress.value = "45";
    inProgress.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("resets nudge timing to the inherited value", async () => {
    const update = vi.fn(async (patch: DashboardSettingsPatch) => {
      expect(patch).toEqual({ scheduler: { nudgeIdleMinutes: null } });
      return baseSettings();
    });
    const settings = baseSettings({ sources: { "scheduler.nudgeIdleMinutes": "store" } });
    const page = mountPage({ connected: true, options: baseOptions(update, settings) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    await waitForFast(() => expect(document.body.textContent).toContain("Session idle minutes"));
    const row = document.querySelector("#factory-setting-nudge-idle-minutes")!.parentElement!;
    const useDefault = [...row.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Use plugin default",
    );
    expect(useDefault).toBeTruthy();
    useDefault!.click();
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
  });

  it("rejects an out-of-range nudge threshold before writing", async () => {
    const update = vi.fn(async () => baseSettings());
    const page = mountPage({ connected: true, options: baseOptions(update) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Scheduler");
    await waitForFast(() => expect(document.body.textContent).toContain("Session idle minutes"));
    const idle = document.querySelector<HTMLInputElement>(
      "#factory-setting-nudge-idle-minutes",
    )!;
    idle.value = "600000";
    idle.dispatchEvent(new InputEvent("input", { bubbles: true }));
    expect(idle.value).toBe("600000");
    const submit = submitButton();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() =>
      expect(document.body.textContent).toContain(
        "Nudge minutes must be whole numbers from 0 to 525600",
      ),
    );
    expect(update).not.toHaveBeenCalled();
  });

  it("stays read-only without write capability", async () => {
    const options = baseOptions(vi.fn(async () => baseSettings()));
    const page = mountPage({
      connected: true,
      options: { ...options, canWrite: false },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    await tab("Sessions");
    await waitForFast(() =>
      expect(document.querySelector("#factory-dashboard-settings-sessions fieldset")).not.toBeNull(),
    );
    const fieldset = document.querySelector("#factory-dashboard-settings-sessions fieldset");
    expect(fieldset?.hasAttribute("disabled")).toBe(true);
    expect(fieldset?.querySelector<SelectPicker>("[data-test-select-picker]")?.disabled).toBe(true);
  });
});
