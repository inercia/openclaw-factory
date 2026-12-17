import { describe, expect, it, vi } from "vitest";

import type { FactorySnapshotService, SnapshotView } from "./snapshots.ts";
import { SnapshotStoreChangeSignal, changeFromSnapshot } from "./store-signal.ts";

function view(workspaceId: string, generation: number, issueId: string, updatedAt: string, commentCount = 0): SnapshotView {
  return {
    workspaceId,
    projectId: `project-${workspaceId}`,
    generation,
    capturedAt: "2026-11-19T10:00:00Z",
    refreshedAt: "2026-11-19T10:00:00Z",
    health: "ok",
    boards: [
      {
        key: "board",
        epicId: "epic",
        columns: [
          {
            status: "open",
            issues: [
              {
                id: issueId,
                title: "Ticket",
                issueType: "task",
                status: "open",
                priority: 2,
                labels: [],
                dependencyCount: 0,
                dependentCount: 0,
                commentCount,
                createdAt: "2026-11-19T09:00:00Z",
                updatedAt,
              },
            ],
          },
        ],
      },
    ],
    unfiled: [],
    diagnostics: [],
  } as unknown as SnapshotView;
}

function fakeSnapshots() {
  let listener: ((view: SnapshotView) => void) | undefined;
  let detached = false;
  const service = {
    observe: (next: (view: SnapshotView) => void) => {
      listener = next;
      return () => {
        detached = true;
        listener = undefined;
      };
    },
  } as unknown as FactorySnapshotService;
  return {
    service,
    publish: (next: SnapshotView) => listener?.(next),
    detached: () => detached,
  };
}

describe("SnapshotStoreChangeSignal", () => {
  it("reduces a snapshot to workspace, project, versions and generation", () => {
    const change = changeFromSnapshot(view("alpha", 3, "ob-1", "2026-11-19T10:00:00Z"));
    expect(change).toEqual({
      workspaceId: "alpha",
      projectId: "project-alpha",
      versions: new Map([["ob-1", "2026-11-19T10:00:00Z|0"]]),
      generation: 3,
      changedAt: "2026-11-19T10:00:00Z",
    });
  });

  it("treats a comment-only change as a new version", () => {
    const before = changeFromSnapshot(view("alpha", 3, "ob-1", "2026-11-19T10:00:00Z", 4));
    const after = changeFromSnapshot(view("alpha", 4, "ob-1", "2026-11-19T10:00:00Z", 5));
    expect(before.versions.get("ob-1")).toBe("2026-11-19T10:00:00Z|4");
    expect(after.versions.get("ob-1")).toBe("2026-11-19T10:00:00Z|5");
    expect(after.versions.get("ob-1")).not.toBe(before.versions.get("ob-1"));
  });

  it("delivers a change only to listeners of its workspace", () => {
    const snapshots = fakeSnapshots();
    const signal = new SnapshotStoreChangeSignal(snapshots.service);
    const alpha = vi.fn();
    const beta = vi.fn();
    signal.subscribe("alpha", alpha);
    signal.subscribe("beta", beta);

    snapshots.publish(view("alpha", 1, "ob-1", "2026-11-19T10:00:00Z"));
    expect(alpha).toHaveBeenCalledTimes(1);
    expect(beta).not.toHaveBeenCalled();
    expect(signal.generation("alpha")).toBe(1);
    expect(signal.generation("beta")).toBeUndefined();

    snapshots.publish(view("beta", 7, "ob-2", "2026-11-19T11:00:00Z"));
    expect(beta).toHaveBeenCalledTimes(1);
    expect(signal.generation("beta")).toBe(7);
  });

  it("unsubscribes one listener without affecting the others", () => {
    const snapshots = fakeSnapshots();
    const signal = new SnapshotStoreChangeSignal(snapshots.service);
    const first = vi.fn();
    const second = vi.fn();
    const stop = signal.subscribe("alpha", first);
    signal.subscribe("alpha", second);
    stop();

    snapshots.publish(view("alpha", 1, "ob-1", "2026-11-19T10:00:00Z"));
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("isolates a throwing listener and stops after close", () => {
    const snapshots = fakeSnapshots();
    const signal = new SnapshotStoreChangeSignal(snapshots.service);
    const seen = vi.fn();
    signal.subscribe("alpha", () => {
      throw new Error("listener failed");
    });
    signal.subscribe("alpha", seen);

    snapshots.publish(view("alpha", 1, "ob-1", "2026-11-19T10:00:00Z"));
    expect(seen).toHaveBeenCalledTimes(1);

    signal.close();
    expect(snapshots.detached()).toBe(true);
    snapshots.publish(view("alpha", 2, "ob-1", "2026-11-19T12:00:00Z"));
    expect(seen).toHaveBeenCalledTimes(1);
    expect(signal.generation("alpha")).toBeUndefined();
  });
});
