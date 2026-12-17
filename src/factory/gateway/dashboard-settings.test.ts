import { expect, it } from "vitest";
import { call, resolution, setup } from "./fixtures.test-support.ts";

it("registers per-dashboard settings read and a guarded write", async () => {
  const patches: unknown[] = [];
  const { registered } = setup({
    writes: { enabled: true, allowDelete: false, workspaces: ["alpha"] },
    writer: { write: async () => ({ ok: true, value: null, durationMs: 1 }) },
    dashboard: {
      read: async () => resolution(
        { "prompts.discuss": "store" },
        { prompts: { discuss: "x" } },
      ),
      update: async (_workspaceId, patch) => {
        patches.push(patch);
        return resolution({});
      },
    },
  });

  const read = await call(
    registered,
    "factory.viewer.dashboard.read",
    { workspaceId: "alpha" },
    ["operator.read", "ws:alpha"],
  );
  expect(read.ok).toBe(true);
  expect(read.payload).toMatchObject({
    prompts: { discuss: "x" },
    sources: { "prompts.discuss": "store" },
  });

  const readOnly = await call(
    registered,
    "factory.write.dashboard.update",
    { workspaceId: "alpha", patch: { scheduler: { capacity: 3 } } },
    ["operator.read", "ws:alpha"],
  );
  expect(readOnly.ok).toBe(false);
  expect(readOnly.error?.code).toBe("FORBIDDEN");

  const unknownKey = await call(
    registered,
    "factory.write.dashboard.update",
    { workspaceId: "alpha", patch: { nope: 1 } },
    ["operator.write", "ws:alpha"],
  );
  expect(unknownKey.error?.code).toBe("INVALID_REQUEST");

  const written = await call(
    registered,
    "factory.write.dashboard.update",
    { workspaceId: "alpha", patch: { prompts: { discuss: null } } },
    ["operator.write", "ws:alpha"],
  );
  expect(written.ok).toBe(true);
  expect(patches).toEqual([{ prompts: { discuss: null } }]);
});
