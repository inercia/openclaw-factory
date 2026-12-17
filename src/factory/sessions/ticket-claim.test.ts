import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTicketClaim } from "./ticket-claim.ts";

const lockOf = (dir: string, id: string) =>
  join(dir, createHash("sha256").update(id).digest("hex").slice(0, 32) + ".lock");

describe("ticket claim", () => {
  it("serializes work for one identity and releases afterwards", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claim-"));
    const claim = createTicketClaim({ dir, pollMs: 1 });
    const order: string[] = [];
    await Promise.all([1, 2].map((n) => claim.run("ws#t#primary", async () => {
      order.push(`start${n}`);
      await new Promise((r) => setTimeout(r, 20));
      order.push(`end${n}`);
    })));
    expect(order[0]!.replace(/\d/, "")).toBe("start");
    expect(order[1]!.replace(/\d/, "")).toBe("end");
    expect(await readdir(dir)).toEqual([]);
  });

  it("recovers from an expired lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claim-"));
    await writeFile(lockOf(dir, "id"), JSON.stringify({ owner: "dead", at: 0 }));
    const claim = createTicketClaim({ dir, ttlMs: 1000, now: () => 10_000, sleep: async () => {} });
    expect(await claim.run("id", async () => "ran")).toBe("ran");
  });

  it("waits a bounded time on a live lock, then fails closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claim-"));
    let t = 1000;
    await writeFile(lockOf(dir, "id"), JSON.stringify({ owner: "live", at: t }));
    const claim = createTicketClaim({
      dir, ttlMs: 1_000_000, waitMs: 50, pollMs: 10, now: () => t, sleep: async (ms) => { t += ms; },
    });
    await expect(claim.run("id", async () => "ran")).rejects.toMatchObject({ code: "SESSION_LAUNCH_BUSY" });
    // The live holder's lock is not removed by a waiter that never held it.
    expect(await readdir(dir)).toHaveLength(1);
  });

  it("releases the claim when work throws", async () => {
    const dir = await mkdtemp(join(tmpdir(), "claim-"));
    const claim = createTicketClaim({ dir });
    await expect(claim.run("id", async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    expect(await readdir(dir)).toEqual([]);
  });
});
