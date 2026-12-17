import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";

import { waitForFast } from "../../test/wait-for.ts";
import { mountPage } from "./workboard-page.test-support.ts";

type StorePatch = {
  name?: string | null;
  icon?: string | null;
  description?: string | null;
  columns?: { hideEmpty?: boolean | null; autoCollapseEmpty?: boolean | null };
};

type StoreColumns = { hideEmpty: boolean; autoCollapseEmpty: boolean };

function baseOptions(
  save: (patch: StorePatch) => Promise<unknown>,
  store: { columns?: StoreColumns; overrides?: Record<string, boolean> } = {},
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
          columns: store.columns ?? { hideEmpty: true, autoCollapseEmpty: false },
          ...(store.overrides ? { overrides: store.overrides } : {}),
        },
      ],
      select: vi.fn(),
    },
    store: { save },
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

function tab(label: string) {
  const found = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (item) => item.textContent?.trim() === label,
  );
  expect(found).toBeTruthy();
  found!.click();
  return found!;
}

describe("dashboard settings store sections", () => {
  it("shows the General section with inherited values and saves an edit", async () => {
    const save = vi.fn(async (patch: StorePatch) => ({
      name: patch.name ?? "Alpha",
      icon: "kanban",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    }));
    const page = mountPage({ connected: true, options: baseOptions(save) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    tab("General");
    await waitForFast(() =>
      expect(document.body.querySelector('input[maxlength="80"]')).not.toBeNull(),
    );
    expect(document.body.textContent).toContain("Inherited");
    const input = document.body.querySelector<HTMLInputElement>('input[maxlength="80"]')!;
    expect(input.value).toBe("Alpha");
    expect(input.disabled).toBe(false);
    input.value = "Renamed";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    const submit = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Save",
    );
    expect(submit).toBeTruthy();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toMatchObject({ name: "Renamed" });
  });

  it("keeps unsaved edits when the page republishes unchanged data", async () => {
    const save = vi.fn(async () => ({}));
    const page = mountPage({ connected: true, options: baseOptions(save) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    tab("General");
    await waitForFast(() =>
      expect(document.body.querySelector('input[maxlength="80"]')).not.toBeNull(),
    );
    const input = document.body.querySelector<HTMLInputElement>('input[maxlength="80"]')!;
    input.value = "Unsaved name";
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
    // Host activity republishes the presentation with a rebuilt store object.
    page.fixture.notify();
    page.fixture.notify();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(
      document.body.querySelector<HTMLInputElement>('input[maxlength="80"]')!.value,
    ).toBe("Unsaved name");
    expect(save).not.toHaveBeenCalled();
  });

  it("sends null when a store value is reset to inherited", async () => {
    const save = vi.fn(async () => ({
      name: "Alpha",
      icon: "kanban",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    }));
    const options = baseOptions(save);
    const page = mountPage({
      connected: true,
      options: {
        ...options,
        stores: {
          list: async () => [
            {
              id: "alpha",
              name: "Alpha",
              icon: "kanban",
              columns: { hideEmpty: false, autoCollapseEmpty: false },
              overrides: {
                name: true,
                icon: true,
                description: false,
                hideEmpty: true,
                autoCollapseEmpty: false,
              },
            },
          ],
          select: vi.fn(),
        },
      },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    tab("Board layout");
    await waitForFast(() =>
      expect(document.body.textContent).toContain("Set here"),
    );
    const reset = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Reset to inherited",
    );
    expect(reset).toBeTruthy();
    reset!.click();
    const submit = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Save",
    );
    expect(submit).toBeTruthy();
    await waitForFast(() => expect(submit!.disabled).toBe(false));
    submit!.click();
    await waitForFast(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toEqual({
      columns: { hideEmpty: null, autoCollapseEmpty: null },
    });
  });

  it("stays read-only without write capability", async () => {
    const save = vi.fn(async () => ({}));
    const options = baseOptions(save);
    const page = mountPage({
      connected: true,
      options: { ...options, canWrite: false },
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openSettings();
    tab("General");
    await waitForFast(() =>
      expect(document.body.querySelector('input[maxlength="80"]')).not.toBeNull(),
    );
    const fieldset = document.body.querySelector("fieldset");
    expect(fieldset?.hasAttribute("disabled")).toBe(true);
  });

  async function openLayout() {
    await openSettings();
    tab("Board layout");
    await waitForFast(() =>
      expect(document.querySelector("#factory-setting-empty-columns")).not.toBeNull(),
    );
  }

  function emptyColumnsRow(): HTMLElement {
    const select = document.querySelector("#factory-setting-empty-columns");
    expect(select).not.toBeNull();
    return select!.closest(".factory-settings__row") as HTMLElement;
  }

  function submitButton(): HTMLButtonElement {
    const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Save",
    );
    expect(found).toBeTruthy();
    return found!;
  }

  it("renders one tri-state control instead of two independent checkboxes", async () => {
    const save = vi.fn(async () => ({}));
    const page = mountPage({ connected: true, options: baseOptions(save) });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openLayout();

    const row = emptyColumnsRow();
    expect(row.querySelectorAll("select")).toHaveLength(1);
    expect(row.querySelectorAll('input[type="checkbox"]')).toHaveLength(0);
    const select = row.querySelector("select") as HTMLSelectElement;
    expect([...select.options].map((option) => option.value)).toEqual([
      "show",
      "collapse",
      "hide",
    ]);
    expect([...select.options].map((option) => option.textContent?.trim())).toEqual([
      "Show",
      "Collapse",
      "Hide",
    ]);
    expect(select.value).toBe("hide");
    expect(row.textContent).toContain("Inherited");
    expect(document.querySelector("#factory-setting-hide-empty-columns")).toBeNull();
    expect(document.querySelector("#factory-setting-auto-collapse-empty")).toBeNull();
  });

  const modes = [
    {
      mode: "show",
      stored: { hideEmpty: true, autoCollapseEmpty: false },
      expected: { hideEmpty: false, autoCollapseEmpty: false },
    },
    {
      mode: "collapse",
      stored: { hideEmpty: false, autoCollapseEmpty: false },
      expected: { hideEmpty: false, autoCollapseEmpty: true },
    },
    {
      mode: "hide",
      stored: { hideEmpty: false, autoCollapseEmpty: false },
      expected: { hideEmpty: true, autoCollapseEmpty: false },
    },
  ] as const;

  it.each(modes)("saves $mode as the matching boolean pair", async ({ mode, stored, expected }) => {
    const save = vi.fn(async () => ({
      name: "Alpha",
      icon: "kanban",
      columns: expected,
    }));
    const page = mountPage({
      connected: true,
      options: baseOptions(save, { columns: stored }),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openLayout();

    const select = document.querySelector("#factory-setting-empty-columns") as HTMLSelectElement;
    select.value = mode;
    select.dispatchEvent(new Event("change", { bubbles: true }));
    await waitForFast(() => expect(submitButton().disabled).toBe(false));
    submitButton().click();
    await waitForFast(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0]).toEqual({ columns: expected });
  });

  it("shows a legacy pair that set both booleans as collapse without dirtying the form", async () => {
    const save = vi.fn(async () => ({}));
    const page = mountPage({
      connected: true,
      options: baseOptions(save, { columns: { hideEmpty: true, autoCollapseEmpty: true } }),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openLayout();

    const select = document.querySelector("#factory-setting-empty-columns") as HTMLSelectElement;
    expect(select.value).toBe("collapse");
    expect(submitButton().disabled).toBe(true);
  });
});
