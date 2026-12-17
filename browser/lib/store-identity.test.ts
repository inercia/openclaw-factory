import { describe, expect, it } from "vitest";
import {
  ALL_STORES_WORKSPACE_ID,
  bulkStoreBoundaryError,
  qualifyStoreId,
  resolveStoreId,
} from "./store-identity.ts";

const stores = [{ id: "alpha" }, { id: "beta" }];

describe("qualified store identity", () => {
  it("keeps the same qualified id stable across reads", () => {
    expect(qualifyStoreId("alpha", "same")).toBe("alpha/same");
    expect(resolveStoreId("alpha/same", stores)).toEqual({
      workspaceId: "alpha",
      localId: "same",
    });
  });

  it("resolves the longest store prefix", () => {
    expect(resolveStoreId("alpha/ops/issue", [{ id: "alpha" }, { id: "alpha/ops" }])).toEqual({
      workspaceId: "alpha/ops",
      localId: "issue",
    });
  });

  it("rejects bulk actions that span stores and permits one store", () => {
    expect(bulkStoreBoundaryError(
      ["alpha/one", "beta/two"],
      ALL_STORES_WORKSPACE_ID,
      stores,
    )).toMatch(/cannot span stores/i);
    expect(bulkStoreBoundaryError(
      ["alpha/one", "alpha/two"],
      ALL_STORES_WORKSPACE_ID,
      stores,
    )).toBeNull();
  });
});
