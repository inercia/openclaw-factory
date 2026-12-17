import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";

import {
  ChangeCoalescer,
  createSnapshotRefresh,
  type WatchTimers,
} from "./store-change.ts";
import { FactorySnapshotService } from "./snapshots.ts";
import type { FactoryReadRequest, FactoryReadResult } from "./runner.ts";
import { WorkspaceRegistry, type FactoryStoreReader } from "./workspaces.ts";

/** Deterministic clock: timers fire when `advance` crosses their due time. */
class FakeClock implements WatchTimers {
  private current = 0;
  private sequence = 0;
  private readonly timers = new Map<number, { at: number; callback: () => void }>();

  now(): number {
    return this.current;
  }

  setTimer(delayMs: number, callback: () => void): unknown {
    const id = ++this.sequence;
    this.timers.set(id, { at: this.current + Math.max(0, delayMs), callback });
    return id;
  }

  clearTimer(handle: unknown): void {
    this.timers.delete(handle as number);
  }

  advance(ms: number): void {
    const target = this.current + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, timer]) => timer.at <= target)
        .sort((left, right) => left[1].at - right[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.current = due[1].at;
      due[1].callback();
    }
    this.current = target;
  }
}

describe("change coalescing", () => {
  it("reduces a burst to one refresh and counts the changes", () => {
    const clock = new FakeClock();
    const flushes: number[] = [];
    const coalescer = new ChangeCoalescer({ onFlush: (count) => flushes.push(count), timers: clock });

    for (let index = 0; index < 11; index += 1) {
      coalescer.notify();
      clock.advance(10);
    }
    clock.advance(300);

    expect(flushes).toEqual([11]);
    coalescer.stop();
  });

  it("still refreshes during a stream that never goes quiet", () => {
    const clock = new FakeClock();
    const flushes: number[] = [];
    const coalescer = new ChangeCoalescer({ onFlush: (count) => flushes.push(count), timers: clock });

    for (let index = 0; index < 15; index += 1) {
      coalescer.notify();
      clock.advance(100);
    }
    clock.advance(1_000);

    // The max wait ends the first burst at ~1 s even though changes continue;
    // the trailing events are not lost, they form the next refresh.
    expect(flushes).toEqual([10, 5]);
    coalescer.stop();
  });

  it("throttles a second burst instead of refreshing immediately", () => {
    const clock = new FakeClock();
    const at: number[] = [];
    const coalescer = new ChangeCoalescer({ onFlush: () => at.push(clock.now()), timers: clock });

    coalescer.notify();
    clock.advance(400);
    expect(at).toEqual([250]);

    coalescer.notify();
    clock.advance(400);
    // The trailing event is not dropped: it fires once the throttle lifts.
    expect(at).toEqual([250, 750]);
    coalescer.stop();
  });

  it("drops a burst the caller rejects without notifying anyone", () => {
    const clock = new FakeClock();
    const flushes: number[] = [];
    let allowed = false;
    const coalescer = new ChangeCoalescer({
      onFlush: (count) => flushes.push(count),
      shouldFlush: () => allowed,
      timers: clock,
    });

    coalescer.notify();
    clock.advance(300);
    expect(flushes).toEqual([]);

    allowed = true;
    coalescer.notify();
    clock.advance(500);
    expect(flushes).toEqual([1]);
    coalescer.stop();
  });
});

describe("snapshot refresh effect", () => {
  const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "bd-1.3.4");
  const LIST = JSON.parse(readFileSync(join(FIXTURES, "list.json"), "utf8")) as unknown;
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "factory-store-change-"));
  });

  class SnapshotReader implements FactoryStoreReader {
    listCalls = 0;
    constructor(readonly ticketsDir: string) {}

    async read<T>(_workspaceId: string, request: FactoryReadRequest): Promise<FactoryReadResult<T>> {
      const ok = (value: unknown): FactoryReadResult<T> => ({
        ok: true,
        value: value as T,
        durationMs: 1,
      });
      if (request.command === "where") {
        return ok({ path: this.ticketsDir, prefix: "fx", schema_version: 1 });
      }
      if (request.command === "context") {
        return ok({
          bd_version: "1.3.4",
          beads_dir: this.ticketsDir,
          dolt_mode: "server",
          is_redirected: false,
          is_worktree: false,
          project_id: "abcdef01-1111-4111-8111-111111111111",
          schema_version: 1,
        });
      }
      if (request.command === "list") {
        this.listCalls += 1;
        return ok(LIST);
      }
      return ok(undefined);
    }
  }

  it("marks the cached view stale and refetches while a viewer is leased", async () => {
    const root = join(scratch, "effect");
    const ticketsDir = join(root, ".beads");
    mkdirSync(ticketsDir, { recursive: true });
    const reader = new SnapshotReader(ticketsDir);
    const registry = WorkspaceRegistry.create({ executable: "bd", workspaces: { ws: root } });
    const snapshots = new FactorySnapshotService({ registry, reader });
    const effect = createSnapshotRefresh(snapshots);

    const first = await snapshots.read("ws", "tab-1");
    expect(reader.listCalls).toBe(1);

    effect("ws");
    const retained = await snapshots.read("ws", "tab-1");
    expect(retained).toMatchObject({ health: "stale", source: "cache" });
    const second = await snapshots.refresh("ws");
    expect(reader.listCalls).toBe(2);
    expect(second.generation).toBe(first.generation + 1);

    // Nobody is watching: soft invalidation is enough. The next read serves the
    // retained view immediately and starts a background refetch.
    snapshots.release("ws", "tab-1");
    effect("ws");
    const stale = await snapshots.read("ws", "tab-2");
    expect(stale).toMatchObject({ health: "stale", source: "cache" });
    await snapshots.refresh("ws");
    expect(reader.listCalls).toBe(3);
    await snapshots.stop();
  });
});
