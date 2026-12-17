import { describe, expect, it } from "vitest";

import type { FactoryRepository } from "./repository.ts";
import type { FactoryReadRequest, FactoryReadResult } from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";
import {
  createStoreMetadataService,
  parseStoreDisplay,
  planStoreMetadataUpdate,
} from "./store-metadata.ts";

function repositoryWith(config: Record<string, unknown>) {
  const configState = { ...config };
  const writes: FactoryWriteRequest[] = [];
  const repository = {
    read: async <T>(_workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> => {
      expect(request).toEqual({ command: "config" });
      return { ok: true, value: { ...configState } as T, durationMs: 1 };
    },
    write: async (_workspaceId: string, request: FactoryWriteRequest) => {
      writes.push(request);
      if (request.kind !== "config") throw new Error("unexpected write");
      if (request.action === "unset") delete configState[request.key];
      else configState[request.key] = request.value!;
      return { ok: true as const, value: {}, durationMs: 1 };
    },
  } as unknown as FactoryRepository;
  return { repository, configState, writes };
}

describe("store metadata", () => {
  it("resolves documented defaults and degrades malformed values with diagnostics", () => {
    const display = parseStoreDisplay(
      {
        "custom.openclaw.store.name": 42,
        "custom.openclaw.store.icon": "definitely-not-an-icon",
        "custom.openclaw.store.columns.hideEmpty": "perhaps",
      },
      "my-store",
    );

    expect(display).toEqual({
      name: "my-store",
      icon: "layers",
      columns: { hideEmpty: true, autoCollapseEmpty: false },
      overrides: {
        name: true,
        icon: true,
        description: false,
        hideEmpty: true,
        autoCollapseEmpty: false,
      },
      diagnostics: [
        "Store metadata name is malformed and was ignored",
        "Store metadata icon is invalid and was ignored",
        "Store metadata columns.hideEmpty is malformed and its default was used",
      ],
    });
  });

  it("round-trips set and clear while preserving unknown store keys", async () => {
    const state = repositoryWith({
      "custom.openclaw.store.foreign": "owned-elsewhere",
      "custom.openclaw.store.name": "Old name",
      "custom.openclaw.store.description": "Remove me",
    });
    const service = createStoreMetadataService({
      repository: state.repository,
      root: () => "/srv/my-store",
    });

    const updated = await service.update("store", {
      name: "Team board",
      icon: "kanban",
      description: null,
      columns: { hideEmpty: false, autoCollapseEmpty: true },
    });
    expect(updated).toEqual({
      name: "Team board",
      icon: "kanban",
      columns: { hideEmpty: false, autoCollapseEmpty: true },
      overrides: {
        name: true,
        icon: true,
        description: false,
        hideEmpty: true,
        autoCollapseEmpty: true,
      },
    });
    expect(state.configState).toMatchObject({
      "custom.openclaw.store.schemaVersion": "1",
      "custom.openclaw.store.foreign": "owned-elsewhere",
      "custom.openclaw.store.name": "Team board",
      "custom.openclaw.store.icon": "kanban",
      "custom.openclaw.store.columns.hideEmpty": "false",
      "custom.openclaw.store.columns.autoCollapseEmpty": "true",
    });
    expect(state.configState).not.toHaveProperty("custom.openclaw.store.description");

    await service.update("store", { name: "Team board", icon: "kanban" });
    expect(state.writes).toHaveLength(6);
    const cleared = await service.update("store", { name: null, icon: null });
    expect(cleared.name).toBe("my-store");
    expect(cleared.icon).toBe("layers");
    expect(await service.display("store")).toEqual(cleared);
  });

  it("rejects invalid icons and over-long descriptions without planning writes", () => {
    expect(() => planStoreMetadataUpdate({}, { icon: "made-up" })).toThrow(
      "icon is not a supported viewer icon",
    );
    expect(() => planStoreMetadataUpdate({}, { description: "x".repeat(501) })).toThrow(
      "description must be at most 500 characters",
    );
    expect(planStoreMetadataUpdate({}, { columns: { hideEmpty: undefined } })).toEqual([]);
  });

  it("does not interpret or overwrite an unsupported metadata version", () => {
    const display = parseStoreDisplay({
      "custom.openclaw.store.schemaVersion": "2",
      "custom.openclaw.store.name": "Future value",
    }, "my-store");
    expect(display.name).toBe("my-store");
    expect(display.diagnostics).toContain(
      "Store metadata schemaVersion is unsupported; documented defaults were used",
    );
    expect(() => planStoreMetadataUpdate({
      "custom.openclaw.store.schemaVersion": "2",
    }, { name: "Do not write" })).toThrow("Store metadata schemaVersion is unsupported");
  });
  it("reports store overrides and permits restoring inherited column defaults", () => {
    const raw = {
      "custom.openclaw.store.columns.hideEmpty": "false",
      "custom.openclaw.store.foreign": "keep",
    };
    expect(parseStoreDisplay(raw, "example").overrides?.hideEmpty).toBe(true);
    expect(parseStoreDisplay(raw, "example").overrides?.autoCollapseEmpty).toBe(false);
    expect(parseStoreDisplay({}, "example").overrides?.hideEmpty).toBe(false);

    const planned = planStoreMetadataUpdate(raw, { columns: { hideEmpty: null } });
    expect(planned).toContainEqual({ key: "custom.openclaw.store.columns.hideEmpty" });
    expect(planned.some((change) => change.key.endsWith(".foreign"))).toBe(false);
    expect(planned.some((change) => change.value !== undefined && change.key.endsWith(".foreign"))).toBe(false);
  });
});
