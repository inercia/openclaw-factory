import { describe, expect, it } from "vitest";
import * as transport from "./transport.ts";

describe("public transport barrel", () => {
  it("preserves the runtime export surface", () => {
    expect(Object.keys(transport).sort()).toEqual([
      "ALL_STORES_WORKSPACE_ID",
      "FACTORY_SNAPSHOT_CHANGED_EVENT",
      "createSnapshotTransport",
    ]);
  });
});
