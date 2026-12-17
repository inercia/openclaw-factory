import { describe, expect, it } from "vitest";

import { hasSourceDirtyStatus, sourceDirtyStatusLines } from "./git-status.ts";

describe("source dirty status", () => {
  it("ignores only untracked Factory runtime artifacts", () => {
    const status = [
      "?? .openclaw/tmp/beads-circuit/state.json",
      "?? .openclaw/tmp/node-compile-cache/cache.bin",
    ].join("\n");
    expect(sourceDirtyStatusLines(status)).toEqual([]);
    expect(hasSourceDirtyStatus(status)).toBe(false);
  });

  it("preserves genuine tracked and untracked source dirtiness", () => {
    const status = [
      "?? .openclaw/tmp/state.json",
      " M src/factory/example.ts",
      "?? notes.txt",
      "D  deleted.ts",
    ].join("\n");
    expect(sourceDirtyStatusLines(status)).toEqual([
      " M src/factory/example.ts",
      "?? notes.txt",
      "D  deleted.ts",
    ]);
  });

  it("does not ignore tracked changes beneath the runtime path", () => {
    expect(hasSourceDirtyStatus(" M .openclaw/tmp/source-data.json")).toBe(true);
  });
});
