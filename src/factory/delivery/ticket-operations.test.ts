import { describe, expect, it } from "vitest";

import {
  createTicketOperations,
  TicketConflictError,
  type TicketObservation,
} from "./ticket-operations.ts";

/** Resolves on demand, so a test controls exactly when an operation settles. */
function gate() {
  let open = (): void => undefined;
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open: () => open() };
}

const ticket = { workspaceId: "alpha", issueId: "fx-b1.1" };

describe("per-ticket operation registry", () => {
  it("serves identical concurrent reads from one in-flight operation", async () => {
    const registry = createTicketOperations();
    const hold = gate();
    let loads = 0;
    const load = async () => {
      loads += 1;
      await hold.promise;
      return { body: "read" };
    };

    const first = registry.runRead({ ...ticket, operation: "body" }, load);
    const second = registry.runRead({ ...ticket, operation: "body" }, load);
    expect(loads).toBe(1);

    hold.open();
    const [a, b] = await Promise.all([first, second]);
    // Coalesced callers share the value, and the entry is released afterwards.
    expect(a).toBe(b);
    expect(registry.stats()).toMatchObject({ reads: 2, coalescedReads: 1 });
  });

  it("keeps a new revision and a different operation as separate reads", async () => {
    const registry = createTicketOperations();
    const hold = gate();
    let loads = 0;
    const load = async () => {
      loads += 1;
      await hold.promise;
      return loads;
    };

    const first = registry.runRead({ ...ticket, operation: "delivery", revision: "r1" }, load);
    const second = registry.runRead({ ...ticket, operation: "delivery", revision: "r2" }, load);
    const comments = registry.runRead({ ...ticket, operation: "comments" }, load);
    expect(loads).toBe(3);

    hold.open();
    await Promise.all([first, second, comments]);
    expect(registry.stats().coalescedReads).toBe(0);
  });

  it("serializes writes for one ticket in FIFO order", async () => {
    const registry = createTicketOperations();
    const events: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const write = (name: string) => async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      events.push(`start:${name}`);
      await new Promise((resolve) => setTimeout(resolve, 5));
      events.push(`end:${name}`);
      running -= 1;
      return name;
    };

    const results = await Promise.all([
      registry.runWrite(ticket, write("first")),
      registry.runWrite(ticket, write("second")),
    ]);

    expect(results).toEqual(["first", "second"]);
    expect(events).toEqual(["start:first", "end:first", "start:second", "end:second"]);
    expect(maxRunning).toBe(1);
    expect(registry.stats()).toMatchObject({ writes: 2, writeWaits: 1 });
  });

  it("does not serialize writes to different tickets", async () => {
    const registry = createTicketOperations();
    const hold = gate();
    let running = 0;
    let maxRunning = 0;
    const write = async () => {
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await hold.promise;
      running -= 1;
    };

    const first = registry.runWrite(ticket, write);
    const second = registry.runWrite({ ...ticket, issueId: "fx-b1.2" }, write);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(maxRunning).toBe(2);

    hold.open();
    await Promise.all([first, second]);
    expect(registry.stats().writeWaits).toBe(0);
  });

  it("refuses a queued write whose observed status is stale", async () => {
    let status = "open";
    const registry = createTicketOperations({
      observe: async () => ({ status, updatedAt: 1 }),
    });
    const applied: string[] = [];

    const first = registry.runWrite(ticket, async () => {
      status = "in_progress";
      applied.push("first");
      return "first";
    });
    const second = registry.runWrite(
      ticket,
      async () => {
        applied.push("second");
        return "second";
      },
      { expectedStatus: "open" },
    );

    await expect(second).rejects.toBeInstanceOf(TicketConflictError);
    await expect(second).rejects.toMatchObject({ code: "CONFLICT", issueId: ticket.issueId });
    expect(await first).toBe("first");
    expect(applied).toEqual(["first"]);
    expect(registry.stats().conflicts).toBe(1);
  });

  it("refuses a queued write whose observed update time is stale", async () => {
    let updatedAt = 1_000;
    const registry = createTicketOperations({
      observe: async (): Promise<TicketObservation> => ({ status: "open", updatedAt }),
    });

    const first = registry.runWrite(ticket, async () => {
      updatedAt = 2_000;
      return "first";
    });
    const second = registry.runWrite(ticket, async () => "second", {
      expectedUpdatedAt: 1_000,
    });

    await expect(second).rejects.toMatchObject({ code: "CONFLICT" });
    await first;
  });

  it("lets an unobservable ticket reach the store guard instead of inventing a conflict", async () => {
    const registry = createTicketOperations({ observe: async () => undefined });
    const first = registry.runWrite(ticket, async () => "first");
    const second = registry.runWrite(ticket, async () => "second", { expectedStatus: "open" });
    await expect(Promise.all([first, second])).resolves.toEqual(["first", "second"]);
    expect(registry.stats().conflicts).toBe(0);
  });

  it("makes a read wait for the write already queued for that ticket", async () => {
    const registry = createTicketOperations();
    const hold = gate();
    const events: string[] = [];

    const write = registry.runWrite(ticket, async () => {
      events.push("write:start");
      await hold.promise;
      events.push("write:end");
      return "written";
    });
    const read = registry.runRead({ ...ticket, operation: "body" }, async () => {
      events.push("read");
      return "fresh";
    });

    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(events).toEqual(["write:start"]);

    hold.open();
    expect(await Promise.all([write, read])).toEqual(["written", "fresh"]);
    expect(events).toEqual(["write:start", "write:end", "read"]);
    expect(registry.stats().readWaits).toBe(1);
  });

  it("returns the first result for a repeated intent without applying twice", async () => {
    const registry = createTicketOperations();
    let applied = 0;
    const intent = async () => {
      applied += 1;
      return { ok: true, applied };
    };

    const first = await registry.runWrite(ticket, intent, { idempotencyKey: "click-1" });
    const replay = await registry.runWrite(ticket, intent, { idempotencyKey: "click-1" });
    expect(replay).toBe(first);
    expect(applied).toBe(1);
    expect(registry.stats().idempotentReplays).toBe(1);
  });

  it("joins a duplicate intent that arrives while the first attempt runs", async () => {
    const registry = createTicketOperations();
    const hold = gate();
    let applied = 0;
    const intent = async () => {
      applied += 1;
      await hold.promise;
      return applied;
    };

    const first = registry.runWrite(ticket, intent, { idempotencyKey: "click-2" });
    const duplicate = registry.runWrite(ticket, intent, { idempotencyKey: "click-2" });
    hold.open();
    expect(await Promise.all([first, duplicate])).toEqual([1, 1]);
    expect(applied).toBe(1);
  });

  it("keeps a failed intent retryable", async () => {
    const registry = createTicketOperations();
    let attempts = 0;
    const intent = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("store refused");
      return "applied";
    };

    await expect(
      registry.runWrite(ticket, intent, { idempotencyKey: "click-3" }),
    ).rejects.toThrow("store refused");
    await expect(
      registry.runWrite(ticket, intent, { idempotencyKey: "click-3" }),
    ).resolves.toBe("applied");
    expect(attempts).toBe(2);
  });

  it("invalidates and notifies only after a write that changed the store", async () => {
    const invalidated: string[] = [];
    const notified: string[] = [];
    const registry = createTicketOperations({
      invalidated: (workspaceId, issueId) => invalidated.push(`${workspaceId}/${issueId}`),
      notified: (workspaceId, issueId) => notified.push(`${workspaceId}/${issueId}`),
    });

    await registry.runWrite(ticket, async () => ({ ok: true }), {
      succeeded: (result) => result.ok,
    });
    await registry.runWrite(ticket, async () => ({ ok: false }), {
      succeeded: (result) => result.ok,
    });

    expect(invalidated).toEqual([`${ticket.workspaceId}/${ticket.issueId}`]);
    expect(notified).toEqual([`${ticket.workspaceId}/${ticket.issueId}`]);
  });

  it("releases the lane after a failed write so the next one still runs", async () => {
    const registry = createTicketOperations();
    const first = registry.runWrite(ticket, async () => {
      throw new Error("first failed");
    });
    const second = registry.runWrite(ticket, async () => "second");

    await expect(first).rejects.toThrow("first failed");
    await expect(second).resolves.toBe("second");
    expect(registry.stats()).toMatchObject({ writes: 2, writeWaits: 1 });
  });
});
