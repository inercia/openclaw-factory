import { describe, expect, it, vi } from "vitest";
import { recoverBootstrapValue } from "./bootstrap-recovery.ts";

describe("first-use bootstrap recovery", () => {
  it("waits through repeated unavailable reads and returns the persisted value", async () => {
    let elapsed = 0;
    const unavailable = Object.assign(new Error("plugin is retiring"), {
      code: "UNAVAILABLE",
    });
    const load = vi.fn<() => Promise<string | undefined>>()
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockRejectedValueOnce(unavailable)
      .mockResolvedValue("default");

    const result = await recoverBootstrapValue(load, {
      timeoutMs: 10_000,
      now: () => elapsed,
      sleep: async (delayMs) => { elapsed += delayMs; },
    });

    expect(result).toEqual({ ok: true, value: "default", attempts: 6 });
    expect(elapsed).toBe(3_750);
  });

  it("remains bounded and reports the last transient read failure", async () => {
    let elapsed = 0;
    const unavailable = Object.assign(new Error("replacement is still starting"), {
      code: "UNAVAILABLE",
    });
    const result = await recoverBootstrapValue(
      async () => { throw unavailable; },
      {
        timeoutMs: 750,
        initialDelayMs: 100,
        maxDelayMs: 250,
        now: () => elapsed,
        sleep: async (delayMs) => { elapsed += delayMs; },
      },
    );

    expect(result).toEqual({ ok: false, attempts: 5, lastError: unavailable });
    expect(elapsed).toBe(750);
  });
});
