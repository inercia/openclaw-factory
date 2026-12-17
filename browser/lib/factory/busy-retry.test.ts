import { describe, expect, it, vi } from "vitest";

import { retryFactoryBusy } from "./busy-retry.ts";

describe("Factory busy retry", () => {
  it("backs off and recovers from a busy read", async () => {
    const delays: number[] = [];
    const operation = vi.fn<() => Promise<string>>()
      .mockRejectedValueOnce(Object.assign(new Error("busy"), { code: "BUSY" }))
      .mockResolvedValue("ready");

    await expect(retryFactoryBusy(operation, {
      baseDelayMs: 20,
      random: () => 0.5,
      delay: async (milliseconds) => { delays.push(milliseconds); },
    })).resolves.toBe("ready");

    expect(operation).toHaveBeenCalledTimes(2);
    expect(delays).toEqual([15]);
  });

  it("does not retry genuine failures", async () => {
    const operation = vi.fn(async () => {
      throw Object.assign(new Error("broken"), { code: "UNAVAILABLE" });
    });

    await expect(retryFactoryBusy(operation)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(operation).toHaveBeenCalledTimes(1);
  });
});
