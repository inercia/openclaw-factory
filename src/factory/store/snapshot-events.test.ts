import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFactorySnapshotChangeEventService,
  FACTORY_SNAPSHOT_CHANGED_EVENT,
} from "./snapshot-events.ts";
import type { FactorySnapshotService, SnapshotView } from "./snapshots.ts";

afterEach(() => vi.useRealTimers());

function view(workspaceId: string, generation: number): SnapshotView {
  return {
    workspaceId,
    generation,
    capturedAt: `2026-11-25T20:00:${String(generation).padStart(2, "0")}Z`,
    refreshedAt: `2026-11-25T20:00:${String(generation).padStart(2, "0")}Z`,
    health: "ok",
    source: "live",
    ageMs: 0,
    boards: [],
    unfiled: [],
    diagnostics: [],
  };
}

function harness(authorized: (workspaceId: string) => boolean | Promise<boolean> = () => true) {
  let listener: ((next: SnapshotView) => void) | undefined;
  const snapshots = {
    observe(next: (next: SnapshotView) => void) {
      listener = next;
      return () => {
        listener = undefined;
      };
    },
  } as Pick<FactorySnapshotService, "observe"> as FactorySnapshotService;
  const emit = vi.fn();
  const service = createFactorySnapshotChangeEventService({ snapshots, authorized });
  service.start({ gatewayEvents: { emit } });
  return {
    emit,
    service,
    publish(next: SnapshotView) {
      listener?.(next);
    },
  };
}

describe("Factory snapshot change events", () => {
  it("coalesces to the newest publication and emits at most once per second per workspace", async () => {
    vi.useFakeTimers();
    const current = harness();

    current.publish(view("alpha", 1));
    await vi.advanceTimersByTimeAsync(0);
    current.publish(view("alpha", 2));
    current.publish(view("alpha", 3));
    await vi.advanceTimersByTimeAsync(999);
    expect(current.emit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(current.emit.mock.calls).toEqual([
      [
        FACTORY_SNAPSHOT_CHANGED_EVENT,
        { workspaceId: "alpha", generation: 1, capturedAt: view("alpha", 1).capturedAt },
        { scope: "operator.read" },
      ],
      [
        FACTORY_SNAPSHOT_CHANGED_EVENT,
        { workspaceId: "alpha", generation: 3, capturedAt: view("alpha", 3).capturedAt },
        { scope: "operator.read" },
      ],
    ]);
    await current.service.stop();
  });

  it("isolates workspaces and applies the snapshot authorizer", async () => {
    vi.useFakeTimers();
    const current = harness((workspaceId) => workspaceId === "alpha");
    current.publish(view("alpha", 4));
    current.publish(view("beta", 9));
    await vi.advanceTimersByTimeAsync(0);

    expect(current.emit).toHaveBeenCalledTimes(1);
    expect(current.emit.mock.calls[0]?.[1]).toEqual({
      workspaceId: "alpha",
      generation: 4,
      capturedAt: view("alpha", 4).capturedAt,
    });
    await current.service.stop();
  });

  it("ignores a non-live view and contains event-listener failures", async () => {
    vi.useFakeTimers();
    const current = harness();
    current.emit.mockImplementationOnce(() => {
      throw new Error("synthetic listener failure");
    });
    current.publish({ ...view("alpha", 1), source: "cache", health: "stale" });
    current.publish(view("alpha", 2));

    expect(() => current.publish(view("alpha", 3))).not.toThrow();
    await vi.advanceTimersByTimeAsync(0);
    expect(current.emit).toHaveBeenCalledTimes(1);

    current.publish(view("alpha", 4));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(current.emit).toHaveBeenCalledTimes(2);
    expect(current.emit.mock.calls[1]?.[1]).toMatchObject({ generation: 4 });
    await current.service.stop();
  });
});
