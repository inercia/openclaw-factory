import { describe, expect, it } from "vitest";

import {
  STORE_STORAGE_VERSION,
  chooseStore,
  loadPersistedStore,
  readPersistedStore,
  savePersistedStore,
  serializeStore,
  storeStorageKey,
} from "./store-selection.ts";

describe("store selection persistence", () => {
  it("keys one store choice per plugin, profile and surface", () => {
    const key = storeStorageKey({
      pluginId: "factory",
      profile: "programador",
      surface: "/factory",
    });
    expect(key).toBe("factory.store:factory:programador:/factory");
    expect(
      storeStorageKey({ pluginId: "factory", profile: null, surface: "two words" }),
    ).toBe("factory.store:factory:default:default");
  });

  it("round-trips a store id", () => {
    const raw = serializeStore("beta");
    expect(JSON.parse(raw)).toEqual({ version: STORE_STORAGE_VERSION, workspaceId: "beta" });
    expect(readPersistedStore(raw)).toBe("beta");
  });

  it("ignores malformed, foreign and empty entries", () => {
    expect(readPersistedStore(null)).toBeNull();
    expect(readPersistedStore("{broken")).toBeNull();
    expect(readPersistedStore(JSON.stringify({ version: 99, workspaceId: "beta" }))).toBeNull();
    expect(readPersistedStore(JSON.stringify({ version: 1, workspaceId: "" }))).toBeNull();
    expect(readPersistedStore(JSON.stringify(["beta"]))).toBeNull();
  });

  it("survives a storage that throws", () => {
    const storage = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(loadPersistedStore(storage, "key")).toBeNull();
    expect(() => savePersistedStore(storage, "key", "beta")).not.toThrow();
  });

  it("restores a listed store and otherwise requires an unambiguous choice", () => {
    expect(chooseStore("beta", ["alpha", "beta"])).toBe("beta");
    expect(chooseStore("gone", ["alpha", "beta"])).toBeNull();
    expect(chooseStore(null, ["alpha", "beta"])).toBeNull();
    expect(chooseStore(null, ["alpha"])).toBe("alpha");
    expect(chooseStore("beta", [])).toBeNull();
  });
});
