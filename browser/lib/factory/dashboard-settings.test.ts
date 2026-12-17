import { describe, expect, it } from "vitest";

import {
  createDashboardSettingsClient,
  type DashboardSettingsPatch,
} from "./dashboard-settings.ts";
import { promptCatalogInventory } from "../../../src/shared/prompt-catalog.ts";

describe("dashboard settings client", () => {
  it("parses a resolved payload and keeps the source map", async () => {
    const client = createDashboardSettingsClient({
      dashboardSettings: async () => ({
        workspaceId: "openclaw-beads",
        promptCatalog: promptCatalogInventory(),
        prompts: { startWork: "go" },
        schedulerCapacity: 3,
        sources: { "prompts.startWork": "store", "scheduler.capacity": "store" },
        diagnostics: ["ignored"],
      }),
      saveDashboardSettings: async () => ({}),
    });

    const settings = await client.read();
    expect(settings.workspaceId).toBe("openclaw-beads");
    expect(settings.prompts?.startWork).toBe("go");
    expect(settings.schedulerCapacity).toBe(3);
    expect(settings.sources["prompts.startWork"]).toBe("store");
    expect(settings.diagnostics).toEqual(["ignored"]);
  });

  it("rejects an unvalidated gateway payload instead of using it", async () => {
    const client = createDashboardSettingsClient({
      dashboardSettings: async () => ({ sources: {} }),
      saveDashboardSettings: async () => ({}),
    });
    await expect(client.read()).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
  });

  it("rejects an invalid prompt plugin context from browser previews", async () => {
    const client = createDashboardSettingsClient({
      dashboardSettings: async () => ({
        workspaceId: "openclaw-beads",
        promptCatalog: promptCatalogInventory(),
        promptContext: { plugin: { delivery: { defaults: { review: { required: true } } } } },
        sources: {},
        diagnostics: [],
      }),
      saveDashboardSettings: async () => ({}),
    });
    await expect(client.read()).rejects.toMatchObject({ code: "INVALID_OUTPUT" });
  });

  it("sends the patch through the transport and returns the resolved settings", async () => {
    const patches: DashboardSettingsPatch[] = [];
    const client = createDashboardSettingsClient({
      dashboardSettings: async () => ({ workspaceId: "w", promptCatalog: promptCatalogInventory(), sources: {}, diagnostics: [] }),
      saveDashboardSettings: async (patch) => {
        patches.push(patch);
        return { workspaceId: "w", promptCatalog: promptCatalogInventory(), sources: { "sessions.group": "store" }, diagnostics: [] };
      },
    });

    const result = await client.update({ sessions: { group: "team" } });
    expect(patches).toEqual([{ sessions: { group: "team" } }]);
    expect(result.sources["sessions.group"]).toBe("store");
  });
});
