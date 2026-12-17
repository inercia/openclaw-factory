import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";

import { waitForFast } from "../../test/wait-for.ts";
import { mountPage } from "./workboard-page.test-support.ts";

function baseOptions() {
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

function settingsTrigger(): HTMLButtonElement {
  const trigger = document.querySelector<HTMLButtonElement>(".factory-settings");
  expect(trigger).not.toBeNull();
  return trigger!;
}

async function openSettings() {
  const trigger = settingsTrigger();
  trigger.click();
  await waitForFast(() =>
    expect(document.body.querySelector('[role="menuitem"]')).not.toBeNull(),
  );
  const item = [...document.body.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
    (entry) => entry.textContent?.includes("Dashboard"),
  );
  expect(item).toBeTruthy();
  item!.click();
  await waitForFast(() =>
    expect(document.querySelector(".factory-settings-page")).not.toBeNull(),
  );
  return trigger;
}

function page(): HTMLElement {
  const found = document.querySelector<HTMLElement>(".factory-settings-page");
  expect(found).not.toBeNull();
  return found!;
}

function boardHost(): HTMLElement {
  const found = document.querySelector<HTMLElement>(".factory-board-host");
  expect(found).not.toBeNull();
  return found!;
}

function tab(label: string): HTMLButtonElement {
  const found = [...page().querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (item) => item.textContent?.trim() === label,
  );
  expect(found).toBeTruthy();
  return found!;
}

describe("dashboard settings page", () => {
  it("renders as a page instead of a dialog and hides the mounted board", async () => {
    const mounted = mountPage({ connected: true, options: baseOptions() });
    await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));

    expect(boardHost().hasAttribute("hidden")).toBe(false);
    await openSettings();

    expect(document.querySelector("[data-test-dialog]")).toBeNull();
    expect(document.querySelector("dialog")).toBeNull();
    expect(boardHost().hasAttribute("hidden")).toBe(true);
    expect(boardHost().hasAttribute("inert")).toBe(true);
    expect(page().querySelector("h1")?.textContent?.trim()).toBe("Dashboard settings");
    expect(page().textContent).toContain("Alpha");
  });

  it("renders enum and toggle settings as rows with host pickers", async () => {
    const mounted = mountPage({ connected: true, options: baseOptions() });
    await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));
    await openSettings();
    tab("Delivery").click();
    await waitForFast(() =>
      expect(document.querySelector("#factory-dashboard-settings-delivery")).not.toBeNull(),
    );

    const section = document.querySelector("#factory-dashboard-settings-delivery")!;
    expect(section.querySelectorAll(".factory-settings__card").length).toBeGreaterThanOrEqual(2);
    expect(section.querySelectorAll(".factory-settings__row").length).toBeGreaterThanOrEqual(4);
    expect(section.querySelector("select")).toBeNull();
    expect(section.querySelector('[data-test-select-picker]')).not.toBeNull();
    const branchLabel = section.querySelector('label[for="factory-setting-target-branch"]');
    expect(branchLabel?.textContent?.trim()).toBe("Target branch");
    expect(section.querySelector("#factory-setting-target-branch")).not.toBeNull();
  });

  it("switches sections from the rail", async () => {
    const mounted = mountPage({ connected: true, options: baseOptions() });
    await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));
    await openSettings();

    expect(document.querySelector("#factory-dashboard-settings-general")).not.toBeNull();
    tab("Delivery").click();
    await waitForFast(() =>
      expect(document.querySelector("#factory-dashboard-settings-delivery")).not.toBeNull(),
    );
    expect(document.querySelector("#factory-dashboard-settings-general")).toBeNull();
    expect(tab("Delivery").getAttribute("aria-selected")).toBe("true");
    expect(tab("General").getAttribute("aria-selected")).toBe("false");
  });

  it("closes on Escape and restores focus to the Settings trigger", async () => {
    const mounted = mountPage({ connected: true, options: baseOptions() });
    await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));
    const trigger = await openSettings();

    const insidePage = document.activeElement;
    expect(insidePage && page().contains(insidePage)).toBe(true);
    insidePage!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );

    await waitForFast(() => expect(document.querySelector(".factory-settings-page")).toBeNull());
    expect(boardHost().hasAttribute("hidden")).toBe(false);
    await waitForFast(() => expect(document.activeElement).toBe(trigger));
  });

  it("exposes execution, trigger and cleanup controls and saves them", async () => {
    const options = baseOptions();
    const automatic = {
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
          execution: "linked_session_prompt" as const,
          trigger: "automatic" as const,
          handoff: "staged" as const,
        },
        cleanup: { afterIntegration: "automatic" as const },
      },
      revision: "1",
      initialized: true,
      problems: [],
      statusCustom: "",
      canSave: true,
    };
    const save = vi.fn(async (policy: unknown) => ({ ...automatic, policy }));
    options.delivery = {
      read: async () => automatic,
      save,
    } as typeof options.delivery;
    const mounted = mountPage({ connected: true, options });
    await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));
    await openSettings();
    tab("Delivery").click();
    await waitForFast(() =>
      expect(document.querySelector("#factory-dashboard-settings-delivery")).not.toBeNull(),
    );

    const section = document.querySelector("#factory-dashboard-settings-delivery")!;
    expect(section.querySelectorAll(".factory-settings__card").length).toBeGreaterThanOrEqual(3);
    const labels = [
      ...section.querySelectorAll(".factory-settings__label > span, .factory-settings__label > label"),
    ].map((label) => label.textContent?.trim());
    expect(labels).toEqual(
      expect.arrayContaining([
        "Integration execution",
        "Integration trigger",
        "After verified integration",
      ]),
    );

    const submit = [...page().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Save",
    );
    expect(submit).toBeTruthy();
    submit!.click();
    await waitForFast(() => expect(save).toHaveBeenCalled());
    expect(save.mock.calls[0]![0]).toMatchObject({
      integration: {
        execution: "linked_session_prompt",
        trigger: "automatic",
        handoff: "staged",
      },
      cleanup: { afterIntegration: "automatic" },
    });
  });

  it("closes from Cancel and restores focus to the Settings trigger", async () => {
    const mounted = mountPage({ connected: true, options: baseOptions() });
    await waitForFast(() => expect(mounted.factory.state.loaded).toBe(true));
    const trigger = await openSettings();

    const cancel = [...page().querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent?.trim() === "Cancel",
    );
    expect(cancel).toBeTruthy();
    cancel!.click();

    await waitForFast(() => expect(document.querySelector(".factory-settings-page")).toBeNull());
    expect(boardHost().hasAttribute("hidden")).toBe(false);
    await waitForFast(() => expect(document.activeElement).toBe(trigger));
  });
});
