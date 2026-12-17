import "../../test/dom.setup.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

import { waitForFast } from "../../test/wait-for.ts";
import { mountPage } from "./workboard-page.test-support.ts";

type PromptPatch = {
  prompts?: {
    startWork?: string | null;
    unblock?: string | null;
    resumeWork?: string | null;
    actions?: readonly { title: string; text: string; confirm: boolean; icon?: string }[] | null;
  };
};

function settings(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    workspaceId: "alpha",
    prompts: {
      startWork: "Stored start {{ticketId}}",
      unblock: "Plugin unblock {{ticketId}}",
      resumeWork: "Default resume {{ticketId}}",
      actions: [{ title: "Check status", text: "Stored check {{ticketId}}", confirm: false }],
    },
    sources: {
      "prompts.startWork": "store",
      "prompts.unblock": "plugin",
      "prompts.resumeWork": "default",
      "prompts.actions": "store",
    },
    diagnostics: [],
    ...overrides,
  };
}

function baseOptions(
  read: () => Promise<unknown>,
  update: (patch: PromptPatch) => Promise<unknown>,
  canWrite = true,
) {
  return {
    canWrite,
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
    dashboardSettings: { read, update },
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

async function openPrompts() {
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
    expect(document.body.querySelector('[role="tab"]')).not.toBeNull(),
  );
  const tab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
    (entry) => entry.textContent?.trim() === "Prompts",
  );
  expect(tab).toBeTruthy();
  tab!.click();
  await waitForFast(() =>
    expect(document.querySelector('[data-prompt-row="startWork"]')).not.toBeNull(),
  );
}

function rowButton(id: string) {
  const row = document.querySelector<HTMLButtonElement>(`[data-prompt-row="${id}"]`);
  expect(row).not.toBeNull();
  return row!;
}

function submitButton() {
  const submit = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => item.textContent?.trim() === "Save",
  );
  expect(submit).toBeTruthy();
  return submit!;
}

function editorTextarea() {
  const area = document.querySelector<HTMLTextAreaElement>(
    "#factory-dashboard-settings-prompts textarea",
  );
  expect(area).not.toBeNull();
  return area!;
}

describe("dashboard settings prompts section", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("renders two-line rows with SVG icons and separate row actions", async () => {
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), vi.fn()),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    const list = document.querySelector<HTMLUListElement>(
      "#factory-dashboard-settings-prompts ul.factory-prompts__list",
    );
    expect(list).not.toBeNull();

    const row = rowButton("startWork");
    expect(row.parentElement?.tagName).toBe("LI");
    expect(row.parentElement?.parentElement).toBe(list);
    expect(row.classList.contains("factory-prompts__row")).toBe(true);
    expect(row.querySelector(".factory-prompts__summary .factory-prompts__icon svg")).not.toBeNull();
    expect(row.querySelector(".factory-prompts__name")?.textContent).toBe("Start work");
    expect(row.querySelector(".factory-prompts__preview")?.textContent).toBe(
      "Stored start {{ticketId}}",
    );
    expect(row.parentElement?.querySelector(".factory-dashboard-settings__badge")?.textContent).toBe(
      "This dashboard",
    );
    for (const key of ["startWork", "unblock", "resumeWork"]) {
      expect(rowButton(key).parentElement?.querySelector(".factory-prompts__delete")).toBeNull();
    }
    expect(rowButton("action:0").nextElementSibling?.getAttribute("aria-label")).toBe(
      "Delete: Check status",
    );
    expect(document.querySelector(".factory-prompts__heading button")?.textContent?.trim()).toBe(
      "Add prompt",
    );
    expect(document.querySelector(".factory-prompts__editor")).not.toBeNull();
    // Only the prompts panel opts into the fill-height layout.
    const panel = document.querySelector("#factory-dashboard-settings-prompts");
    expect(panel?.classList.contains("factory-dashboard-settings__section--prompts")).toBe(true);
  });

  it("lists the prompts with their source badges and saves an edit", async () => {
    const update = vi.fn(async () => settings());
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), update),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    expect(rowButton("startWork").textContent).toContain("Start work");
    expect(rowButton("unblock").textContent).toContain("Unblock");
    expect(rowButton("resumeWork").textContent).toContain("Resume work");
    expect(rowButton("action:0").textContent).toContain("Check status");
    expect(rowButton("startWork").parentElement?.textContent).toContain("This dashboard");
    expect(rowButton("unblock").parentElement?.textContent).toContain("Plugin default");
    expect(rowButton("resumeWork").parentElement?.textContent).toContain("Built-in");
    expect(rowButton("startWork").textContent).toContain("Stored start {{ticketId}}");

    const area = editorTextarea();
    expect(area.value).toBe("Stored start {{ticketId}}");
    area.value = "Edited {{ticketId}}";
    area.dispatchEvent(new InputEvent("input", { bubbles: true }));

    const submit = submitButton();
    await waitForFast(() => expect(submit.disabled).toBe(false));
    submit.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0]).toEqual({ prompts: { startWork: "Edited {{ticketId}}" } });
  });

  it("clears a store override with the shared 'use plugin default' control", async () => {
    const update = vi.fn(async () => settings());
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), update),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    const reset = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Use plugin default",
    );
    expect(reset).toBeTruthy();
    reset!.click();
    const submit = submitButton();
    await waitForFast(() => expect(submit.disabled).toBe(false));
    submit.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0]).toEqual({ prompts: { startWork: null } });
  });

  it("persists action additions and deletions only after saving", async () => {
    let stored = settings();
    const update = vi.fn(async (patch: PromptPatch) => {
      stored = settings({ prompts: { ...stored.prompts, ...patch.prompts } });
      return stored;
    });
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => stored, update),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    const add = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Add prompt",
    );
    expect(add).toBeTruthy();
    add!.click();
    await waitForFast(() =>
      expect(document.querySelector('[data-prompt-row="action:1"]')).not.toBeNull(),
    );

    await waitForFast(() => expect(document.activeElement).toBe(rowButton("action:1")));
    expect(editorTextarea().value).toBe("Work on ticket {{ticketId}}: {{title}}");
    const up = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.textContent?.trim() === "Move up",
    );
    up!.click();
    await waitForFast(() => {
      const rows = [...document.querySelectorAll("[data-prompt-row]")].map((entry) =>
        entry.getAttribute("data-prompt-row"),
      );
      expect(rows.slice(7)).toEqual(["action:0", "action:1"]);
      expect(rowButton("action:0").textContent).toContain("New action");
    });

    // Drop the original action so the saved list is only the new one.
    rowButton("action:1").click();
    await waitForFast(() =>
      expect(editorTextarea().value).toBe("Stored check {{ticketId}}"),
    );
    const remove = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (item) => item.getAttribute("aria-label") === "Delete: Check status",
    );
    remove!.click();
    await waitForFast(() =>
      expect(document.querySelector('[data-prompt-row="action:1"]')).toBeNull(),
    );
    expect(rowButton("action:0").textContent).toContain("New action");
    await waitForFast(() => expect(document.activeElement).toBe(rowButton("action:0")));
    expect(rowButton("action:0").getAttribute("aria-pressed")).toBe("true");
    expect(update).not.toHaveBeenCalled();

    const submit = submitButton();
    await waitForFast(() => expect(submit.disabled).toBe(false));
    submit.click();
    await waitForFast(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls[0]![0]).toMatchObject({
      prompts: {
        actions: [
          { title: "New action", text: "Work on ticket {{ticketId}}: {{title}}", confirm: false },
        ],
      },
    });

    const cancel = async () => {
      const button = [
        ...document.querySelectorAll<HTMLButtonElement>(
          ".factory-settings-page__actions button",
        ),
      ].find((item) => item.textContent?.trim() === "Cancel");
      await waitForFast(() => expect(button?.disabled).toBe(false));
      button!.click();
    };
    await cancel();
    await waitForFast(() => expect(document.querySelector("#factory-dashboard-settings-prompts")).toBeNull());
    await openPrompts();
    expect(rowButton("action:0").textContent).toContain("New action");
    expect(document.querySelector('[data-prompt-row="action:1"]')).toBeNull();

    expect(document.querySelector<HTMLButtonElement>(".factory-prompts__delete")!.disabled).toBe(false);
    document.querySelector<HTMLButtonElement>(".factory-prompts__delete")!.click();
    await waitForFast(() => {
      expect(document.querySelector('[data-prompt-row="action:0"]')).toBeNull();
      expect(document.activeElement).toBe(rowButton("startWork"));
    });
    document.querySelector<HTMLButtonElement>(".factory-prompts__heading button")!.click();
    await waitForFast(() => expect(document.activeElement).toBe(rowButton("action:0")));
    await cancel();
    await waitForFast(() => expect(document.querySelector("#factory-dashboard-settings-prompts")).toBeNull());
    await openPrompts();
    expect(rowButton("action:0").textContent).toContain("New action");
    expect(submitButton().disabled).toBe(true);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it("reports an unknown placeholder with the plugin's message", async () => {
    const update = vi.fn(async () => settings());
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), update),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    const area = editorTextarea();
    area.value = "Hello {{slug}}";
    area.dispatchEvent(new InputEvent("input", { bubbles: true }));

    await waitForFast(() =>
      expect(document.querySelector("#factory-dashboard-settings-prompts [role='alert']")?.textContent)
        .toBe("Unknown prompt placeholder: {{slug}}"),
    );
    expect(submitButton().disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });

  it("shows structured Handlebars guidance and side-effect-free previews for every editor", async () => {
    const update = vi.fn(async () => settings());
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), update),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    const help = document.querySelector(".factory-prompts__help");
    expect(help?.textContent).toContain("#if, #unless, else, and eq/ne");
    expect(help?.textContent).toContain("{{ticketId}}");
    expect(help?.textContent).toContain("{{plugin.delivery.defaults.integrationMode}}");
    expect(help?.textContent).toContain("{{board.delivery.integrationHandoff}}");
    expect(help?.textContent).toContain('{{#if (eq plugin.delivery.defaults.integrationMode "pull_request")}}');

    for (const id of [
      "startWork",
      "unblock",
      "resumeWork",
      "discuss",
      "deliveryNudge",
      "wakeUp",
      "verification",
      "action:0",
    ]) {
      rowButton(id).click();
      await waitForFast(() => expect(rowButton(id).getAttribute("aria-pressed")).toBe("true"));
      const area = editorTextarea();
      const protectedSlot = id === "deliveryNudge"
        ? "{{nextAction}} "
        : id === "wakeUp"
          ? "{{ticketId}} "
          : id === "verification"
            ? "{{ticketId}} {{sha}} "
            : "";
      area.value = `${protectedSlot}{{#if (eq board.delivery.integrationHandoff "staged")}}staged{{else}}inline{{/if}}`;
      area.dispatchEvent(new InputEvent("input", { bubbles: true }));
      await waitForFast(() =>
        expect(document.querySelector(".factory-prompts__render-preview > pre")?.textContent)
          .toContain("staged"),
      );
    }

    rowButton("verification").click();
    await waitForFast(() =>
      expect(document.querySelector(".factory-prompts__preview-provenance")?.textContent)
        .toContain("Editable wording"),
    );
    expect(document.querySelector(".factory-prompts__preview-provenance")?.textContent)
      .toContain("Injected protected facts");
    expect(document.querySelector(".factory-prompts__preview-provenance")?.textContent)
      .toContain("Fixed server-owned suffix");

    expect(document.querySelector(".factory-prompts__preview-values")?.textContent)
      .toContain("board.delivery.integrationHandoff");
    expect(update).not.toHaveBeenCalled();
  });

  it("reports invalid action conditions and keeps the action preview local", async () => {
    const update = vi.fn(async () => settings());
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), update),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();
    rowButton("action:0").click();
    await waitForFast(() =>
      expect(rowButton("action:0").getAttribute("aria-pressed")).toBe("true"),
    );

    const area = editorTextarea();
    area.value = "{{#with ticketId}}hidden{{/with}}";
    area.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await waitForFast(() =>
      expect(document.querySelector(".factory-prompts__render-preview [role='alert']")?.textContent)
        .toBe("Unsupported prompt helper: with"),
    );
    expect(document.querySelector(".factory-prompts__render-preview > pre")).toBeNull();
    expect(submitButton().disabled).toBe(true);
    expect(update).not.toHaveBeenCalled();
  });

  it("is read-only without write permission", async () => {
    const page = mountPage({
      connected: true,
      options: baseOptions(async () => settings(), vi.fn(), false),
    });
    await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
    await openPrompts();

    expect(editorTextarea().closest("fieldset")?.disabled).toBe(true);
    expect(document.body.textContent).toContain("Read only");
    expect(document.querySelector(".factory-prompts__heading button")).toBeNull();
    expect(document.querySelector(".factory-prompts__delete")).toBeNull();
  });
});
