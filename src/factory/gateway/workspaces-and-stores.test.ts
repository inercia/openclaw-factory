import { expect, it, vi } from "vitest";
import { PROMPT_TEMPLATE_KEYS } from "../../shared/dashboard-prompt-keys.ts";
import { call, dependencies, resolution, setup } from "./fixtures.test-support.ts";

it("keeps the workspaces payload unchanged without a store override", async () => {
  const pluginOnly = await setup({
    dashboard: { read: async () => resolution({ "sessions.group": "plugin" }) },
  });
  const without = await call(pluginOnly.registered, "factory.viewer.workspaces.list", {}, [
    "operator.read",
    "ws:alpha",
    "ws:beta",
  ]);
  expect(without.ok).toBe(true);
  for (const entry of (without.payload as { workspaces: Record<string, unknown>[] }).workspaces) {
    expect(entry).not.toHaveProperty("dashboard");
  }

  const withStore = await setup({
    dashboard: {
      read: async () =>
        resolution(
          { "sessions.group": "store" },
          { sessions: { group: "store" } },
        ),
    },
  });
  const withDashboard = await call(withStore.registered, "factory.viewer.workspaces.list", {}, [
    "operator.read",
    "ws:alpha",
    "ws:beta",
  ]);
  const entries = (withDashboard.payload as { workspaces: Record<string, unknown>[] }).workspaces;
  expect(entries.every((entry) => entry.dashboard !== undefined)).toBe(true);
});

it("reports every shared prompt template from plugin composition", async () => {
  const prompts = Object.fromEntries(PROMPT_TEMPLATE_KEYS.map((key) => [key, `plugin ${key}`]));
  const { registered } = setup({ prompts: prompts as never });

  const response = await call(registered, "factory.viewer.workspaces.list", {}, ["operator.read", "ws:alpha"]);
  expect(response.ok).toBe(true);
  expect((response.payload as { prompts: Record<string, string> }).prompts).toEqual(prompts);
});

it("returns bounded repository discovery only for an authorized workspace", async () => {
  const listRepositories = vi.fn(() => ({
    repositories: [{ path: "/srv/project", label: "workspace/project", root: "/srv" }],
    truncated: false,
    scannedAt: "2026-01-01T00:00:00.000Z",
    boardRepositoryPath: "/srv/project",
  }));
  const { registered } = setup({ listRepositories });
  const allowed = await call(registered, "factory.viewer.repositories.list", {
    workspaceId: "alpha",
    refresh: true,
  }, ["operator.read", "ws:alpha"]);
  expect(allowed.ok).toBe(true);
  expect(allowed.payload).toMatchObject({
    workspaceId: "alpha",
    repositories: [{ path: "/srv/project" }],
    truncated: false,
  });
  expect(listRepositories).toHaveBeenCalledWith({ workspaceId: "alpha", refresh: true });

  const denied = await call(registered, "factory.viewer.repositories.list", {
    workspaceId: "beta",
  }, ["operator.read", "ws:alpha"]);
  expect(denied.ok).toBe(false);
});

it("describes each store for the switcher, falling back to its directory name", async () => {
  const { registered } = setup({
    stores: {
      display: (workspaceId) =>
        workspaceId === "beta"
          ? { name: "Team board", icon: "kanban", description: "Ops backlog" }
          : undefined,
    },
  });
  const response = await call(registered, "factory.viewer.workspaces.list", {}, [
    "operator.read",
    "ws:alpha",
    "ws:beta",
  ]);
  expect(response.ok, JSON.stringify(response.error)).toBe(true);
  expect((response.payload as { workspaces: unknown }).workspaces).toEqual([
    {
      id: "alpha",
      name: "alpha",
      availability: "available",
      shape: "store-root",
      icon: "layers",
      linkPrefix: "fx",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    },
    {
      id: "beta",
      name: "Team board",
      availability: "available",
      shape: "store-root",
      icon: "kanban",
      linkPrefix: "fx",
      description: "Ops backlog",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    },
  ]);
});

it("keeps listing a store when its metadata read fails", async () => {
  const { registered } = setup({
    stores: {
      display: () => {
        throw new Error("bd config failed");
      },
    },
  });
  const response = await call(registered, "factory.viewer.workspaces.list", {}, [
    "operator.read",
    "ws:alpha",
  ]);
  expect(response.ok).toBe(true);
  expect((response.payload as { workspaces: unknown }).workspaces).toEqual([
    {
      id: "alpha",
      name: "alpha",
      availability: "available",
      shape: "store-root",
      icon: "layers",
      linkPrefix: "fx",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
    },
  ]);
});

it("identifies an unavailable store without hiding the healthy one and recovers on refresh", async () => {
  const { registered } = setup();
  const betaDirectory = dependencies.reader.ticketsDirs.get("beta")!;
  dependencies.reader.ticketsDirs.delete("beta");

  const unavailable = await call(
    registered,
    "factory.viewer.workspaces.list",
    {},
    ["operator.read", "ws:alpha", "ws:beta"],
  );
  expect(unavailable.ok).toBe(true);
  expect((unavailable.payload as { workspaces: unknown[] }).workspaces).toEqual([
    expect.objectContaining({ id: "alpha", availability: "available" }),
    expect.objectContaining({
      id: "beta",
      availability: "unavailable",
      availabilityError: {
        code: "unknown_workspace",
        message: expect.stringContaining("unavailable"),
      },
    }),
  ]);

  dependencies.reader.ticketsDirs.set("beta", betaDirectory);
  const restored = await call(
    registered,
    "factory.viewer.workspaces.list",
    {},
    ["operator.read", "ws:alpha", "ws:beta"],
  );
  expect((restored.payload as { workspaces: unknown[] }).workspaces).toEqual([
    expect.objectContaining({ id: "alpha", availability: "available" }),
    expect.objectContaining({ id: "beta", availability: "available" }),
  ]);
});

it("registers guarded default-store bootstrap for administrators", async () => {
  const bootstrap = vi.fn(async () => ({
    ok: true as const,
    state: "created" as const,
    workspaceId: "default",
    boardReadable: true as const,
  }));
  const { registered } = setup({ storeBootstrap: { bootstrap } });

  const denied = await call(registered, "factory.stores.bootstrap", {}, ["operator.read"]);
  expect(denied).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });
  expect(bootstrap).not.toHaveBeenCalled();

  const allowed = await call(registered, "factory.stores.bootstrap", {}, ["operator.admin"]);
  expect(allowed).toMatchObject({
    ok: true,
    payload: { ok: true, state: "created", workspaceId: "default" },
  });
  expect(bootstrap).toHaveBeenCalledOnce();

  const advertised = await call(registered, "factory.viewer.workspaces.list", {}, [
    "operator.read",
  ]);
  expect(advertised.payload).toMatchObject({ bootstrap: { available: true } });
});
