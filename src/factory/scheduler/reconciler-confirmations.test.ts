import { expect, it, vi } from "vitest";
import { createReconcilerConfirmations } from "./reconciler-confirmations.ts";

it("persists activation once and round-trips confirmations", async () => {
  const values = new Map<string, unknown>();
  const store = {
    lookup: vi.fn(async (key: string) => values.get(key)),
    register: vi.fn(async (key: string, value: unknown) => { values.set(key, value); }),
  };
  const confirmations = createReconcilerConfirmations(store);
  await expect(confirmations.ensureActivation("alpha", "2026-12-09T08:00:00Z"))
    .resolves.toEqual({ activatedAt: "2026-12-09T08:00:00.000Z" });
  await expect(confirmations.ensureActivation("alpha", "2026-12-10T08:00:00Z"))
    .resolves.toEqual({ activatedAt: "2026-12-09T08:00:00.000Z" });
  expect(store.register).toHaveBeenCalledTimes(1);
  await confirmations.confirm("alpha", [{ ticketId: "ob-1", commentId: "c1", sha: "abcdef1" }], {
    now: "2026-12-09T08:05:00Z", confirmedBy: "profile-1",
  });
  expect(await confirmations.isConfirmed("alpha", "ob-1", "c1")).toBe(true);
  expect(values.get("confirm:alpha:ob-1:c1")).toEqual({
    sha: "abcdef1", confirmedAt: "2026-12-09T08:05:00.000Z", confirmedBy: "profile-1",
  });
});
