import { expect, it } from "vitest";
import { factoryPageTarget, factorySettingsHref } from "./page-target.ts";

it("links to the plugin settings editor relative to the host base path", () => {
  expect(factorySettingsHref({ basePath: "", pluginId: "factory" })).toBe(
    "/settings/plugins/factory?view=settings",
  );
  expect(factorySettingsHref({ basePath: "/openclaw", pluginId: "factory" })).toBe(
    "/openclaw/settings/plugins/factory?view=settings",
  );
});

it("normalizes a trailing base-path slash and encodes the plugin id", () => {
  expect(factorySettingsHref({ basePath: "/openclaw/", pluginId: "factory" })).toBe(
    "/openclaw/settings/plugins/factory?view=settings",
  );
  expect(factorySettingsHref({ basePath: "", pluginId: "factory ui" })).toBe(
    "/settings/plugins/factory%20ui?view=settings",
  );
});

it("builds one canonical target for workspace and ticket deep links", () => {
  expect(factoryPageTarget("ob-3i5", {
    workspaceId: "planning",
    ticketId: "ob-3i5.2",
  })).toEqual({
    id: "factory",
    path: ["ob-3i5"],
    params: { workspaceId: "planning", ticketId: "ob-3i5.2" },
  });
  expect(factoryPageTarget(undefined, { ticketId: "ob-3i5.2" })).toEqual({
    id: "factory",
    path: [],
    params: { ticketId: "ob-3i5.2" },
  });
});
