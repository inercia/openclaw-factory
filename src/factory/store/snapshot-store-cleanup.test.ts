import { describe, expect, it, vi } from "vitest";

import {
  purgeRetiredSnapshots,
  RETIRED_SNAPSHOT_KEY_PREFIX,
} from "./snapshot-store-cleanup.ts";

function store(entries: readonly string[], failing: readonly string[] = []) {
  const removed: string[] = [];
  return {
    removed,
    entries: vi.fn(async () => entries.map((key) => ({ key, value: {} }))),
    delete: vi.fn(async (key: string) => {
      if (failing.includes(key)) throw new Error("delete failed");
      removed.push(key);
    }),
  };
}

describe("retired snapshot purge", () => {
  it("deletes every snapshot record and leaves other keys alone", async () => {
    const target = store([
      `${RETIRED_SNAPSHOT_KEY_PREFIX}alpha`,
      `${RETIRED_SNAPSHOT_KEY_PREFIX}beta`,
      "delivery:alpha",
    ]);
    await expect(purgeRetiredSnapshots(target)).resolves.toEqual({ deleted: 2, failed: 0 });
    expect(target.removed).toEqual([
      `${RETIRED_SNAPSHOT_KEY_PREFIX}alpha`,
      `${RETIRED_SNAPSHOT_KEY_PREFIX}beta`,
    ]);
    expect(target.delete).not.toHaveBeenCalledWith("delivery:alpha");
  });

  it("counts a failed delete instead of aborting the remaining records", async () => {
    const target = store(
      [`${RETIRED_SNAPSHOT_KEY_PREFIX}alpha`, `${RETIRED_SNAPSHOT_KEY_PREFIX}beta`],
      [`${RETIRED_SNAPSHOT_KEY_PREFIX}alpha`],
    );
    await expect(purgeRetiredSnapshots(target)).resolves.toEqual({ deleted: 1, failed: 1 });
  });

  it("reports an empty namespace without deleting anything", async () => {
    const target = store([]);
    await expect(purgeRetiredSnapshots(target)).resolves.toEqual({ deleted: 0, failed: 0 });
    expect(target.delete).not.toHaveBeenCalled();
  });
});
