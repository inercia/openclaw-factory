import "../../test/dom.setup.ts";
import { describe, expect, it, vi } from "vitest";

import { waitForFast } from "../../test/wait-for.ts";
import { workboardCss as stylesheet } from "../../styles/workboard.test-source.ts";
import { mountPage } from "./workboard-page.test-support.ts";

const css = stylesheet.replace(/\s+/g, " ");

function expectRule(source: string, selector: string, declarations: string[]): void {
  const marker = `${selector} {`;
  const bodies: string[] = [];
  let start = source.indexOf(marker);
  while (start !== -1) {
    const end = source.indexOf("}", start);
    bodies.push(source.slice(start + marker.length, end));
    start = source.indexOf(marker, end + 1);
  }
  expect(bodies.length, `missing rule ${selector}`).toBeGreaterThan(0);
  const body = bodies.join(" ");
  for (const declaration of declarations) {
    expect(body, `${selector} should declare ${declaration}`).toContain(declaration);
  }
}

// Several breakpoints reuse the same query (the board and the settings page),
// so the required selector picks the block that owns the page rules.
function mediaBlock(source: string, query: string, required: string): string {
  const marker = `@media ${query} {`;
  let start = source.indexOf(marker);
  expect(start, `missing ${marker}`).toBeGreaterThanOrEqual(0);
  while (start !== -1) {
    let depth = 0;
    for (let index = start + marker.length - 1; index < source.length; index += 1) {
      if (source[index] === "{") depth += 1;
      else if (source[index] === "}") {
        depth -= 1;
        if (depth === 0) {
          const block = source.slice(start, index + 1);
          if (block.includes(required)) return block;
          start = source.indexOf(marker, index + 1);
          break;
        }
      }
    }
    if (start === -1) break;
  }
  throw new Error(`missing ${query} block with ${required}`);
}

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
    store: { save: vi.fn() },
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
  await waitForFast(() => expect(document.body.textContent).toContain("Dashboard settings"));
}

async function mountSettings() {
  const page = mountPage({ connected: true, options: baseOptions() });
  await waitForFast(() => expect(page.factory.state.loaded).toBe(true));
  await openSettings();
  const form = document.querySelector<HTMLFormElement>("form.factory-dashboard-settings");
  expect(form).not.toBeNull();
  return form!;
}

// jsdom cannot measure layout, so the geometry is covered in the real-browser
// step. These assertions lock the markup and the shrinkability rules that make
// the page shell and the narrow-viewport layout possible.
describe("dashboard settings narrow viewport", () => {
  it("scrolls the section column instead of the whole page", async () => {
    const form = await mountSettings();
    // The page owns the viewport; a self-imposed form height clipped the actions.
    expect(form.getAttribute("style")).toBeNull();
    expectRule(css, ".factory-settings-page", [
      "grid-template-columns: minmax(200px, 240px) minmax(0, 1fr)",
      "min-height: 0",
    ]);
    expectRule(css, ".factory-draft.factory-dashboard-settings", [
      "grid-template-columns: minmax(0, 1fr)",
      "grid-template-rows: minmax(0, 1fr) auto auto",
      "max-height: none",
    ]);
    expectRule(css, ".factory-settings-page__scroll", ["overflow-y: auto", "min-height: 0"]);
    expectRule(css, ".factory-dashboard-settings > *", ["min-width: 0"]);
    expectRule(css, ".factory-dashboard-settings :is(fieldset, label, select, input, textarea)", [
      "min-width: 0",
    ]);
    expectRule(css, ".factory-dashboard-settings :is(input, select, textarea)", [
      "max-width: 100%",
    ]);
  });

  it("keeps every section tab reachable without horizontal overflow", async () => {
    await mountSettings();
    const tabs = [
      ...document.querySelectorAll<HTMLButtonElement>('.factory-settings-page [role="tab"]'),
    ];
    expect(tabs.map((tab) => tab.textContent?.trim())).toEqual([
      "General",
      "Delivery",
      "Board layout",
      "Sessions",
      "Scheduler",
      "Prompts",
    ]);
    for (const tab of tabs) {
      expect(tab.getAttribute("aria-controls")).toMatch(/^factory-dashboard-settings-/);
      tab.click();
      await waitForFast(() => expect(tab.getAttribute("aria-selected")).toBe("true"));
    }

    const tablet = mediaBlock(css, "(max-width: 900px)", ".factory-settings-page");
    expectRule(tablet, ".factory-settings-page", [
      "grid-template-columns: minmax(0, 1fr)",
      "grid-template-rows: auto minmax(0, 1fr)",
    ]);
    expectRule(tablet, ".factory-settings-page__nav", ["flex-direction: row"]);

    const mobile = mediaBlock(css, "(max-width: 600px)", ".factory-settings-page__nav");
    expectRule(mobile, ".factory-settings-page__nav", ["flex-wrap: wrap"]);
    expectRule(mobile, ".factory-settings-page__nav button", ["flex: 1 1 auto"]);
  });

  it("keeps the sticky action bar inside the form", async () => {
    const form = await mountSettings();
    const deliveryTab = [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find(
      (tab) => tab.textContent?.trim() === "Delivery",
    )!;
    deliveryTab.click();
    await waitForFast(() => expect(deliveryTab.getAttribute("aria-selected")).toBe("true"));
    const actions = form.querySelector("footer.factory-settings-page__actions");
    expect(actions).not.toBeNull();
    const labels = [...actions!.querySelectorAll("button")].map((button) =>
      button.textContent?.trim(),
    );
    expect(labels).toContain("Cancel");
    expect(labels).toContain("Save");
    expectRule(css, ".factory-settings-page__actions", ["position: sticky", "bottom: 0"]);
  });
});
