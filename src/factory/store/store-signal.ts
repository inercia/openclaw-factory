/**
 * Store change signal: the seam between snapshot refreshes and cache
 * invalidation.
 *
 * `SnapshotStoreChangeSignal` is driven by `FactorySnapshotService.observe`: every
 * published view (poll, manual refresh or a journal refresh) reduces to
 * the workspace, project identity and ticket versions the cache compares. Any
 * change source that publishes through the snapshot service implements the same
 * interface; the repository never learns which mechanism fired.
 *
 * One instance fans out per workspace: a change published for one workspace is
 * never delivered to another workspace's listener.
 */

import type { FactorySnapshotService, SnapshotView } from "./snapshots.ts";

export interface StoreChange {
  readonly workspaceId: string;
  readonly projectId?: string;
  /**
   * Ticket id to `updated_at|comment_count`, collected from every board and
   * unfiled row. A comment write leaves `updated_at` untouched, so the count is
   * part of the version: otherwise the cached comments never invalidate.
   */
  readonly versions: ReadonlyMap<string, string>;
  /** Snapshot generation at publication; monotonic per workspace. */
  readonly generation: number;
  readonly changedAt: string;
}

export interface StoreChangeSignal {
  /** Registers one listener for one workspace; returns its unsubscribe. */
  subscribe(workspaceId: string, listener: (change: StoreChange) => void): () => void;
  /** Last published generation for a workspace, or undefined before the first. */
  generation(workspaceId: string): number | undefined;
  /** Detaches from the underlying source and drops every listener. */
  close(): void;
}

/** Version key for a row: a comment write bumps only the count. */
function rowVersion(issue: { readonly updatedAt: string; readonly commentCount: number }): string {
  return `${issue.updatedAt}|${issue.commentCount}`;
}

/** Reduces a snapshot view to the change payload the cache consumes. */
export function changeFromSnapshot(view: SnapshotView): StoreChange {
  const versions = new Map<string, string>();
  for (const board of view.boards) {
    for (const column of board.columns) {
      for (const issue of column.issues) versions.set(issue.id, rowVersion(issue));
    }
  }
  for (const issue of view.unfiled) versions.set(issue.id, rowVersion(issue));
  return {
    workspaceId: view.workspaceId,
    ...(view.projectId ? { projectId: view.projectId } : {}),
    versions,
    generation: view.generation,
    changedAt: view.refreshedAt,
  };
}

/**
 * Poll-driven implementation. The snapshot service already coalesces refreshes
 * and publishes one view per successful read, so this class only fans out and
 * keeps the per-workspace generation.
 */
export class SnapshotStoreChangeSignal implements StoreChangeSignal {
  private readonly listeners = new Map<string, Set<(change: StoreChange) => void>>();
  private readonly generations = new Map<string, number>();
  private readonly detach: () => void;
  private closed = false;

  constructor(snapshots: FactorySnapshotService) {
    this.detach = snapshots.observe((view) => this.publish(changeFromSnapshot(view)));
  }

  subscribe(workspaceId: string, listener: (change: StoreChange) => void): () => void {
    if (this.closed) return () => undefined;
    const listeners = this.listeners.get(workspaceId) ?? new Set();
    listeners.add(listener);
    this.listeners.set(workspaceId, listeners);
    return () => {
      const current = this.listeners.get(workspaceId);
      if (!current) return;
      current.delete(listener);
      if (!current.size) this.listeners.delete(workspaceId);
    };
  }

  generation(workspaceId: string): number | undefined {
    return this.generations.get(workspaceId);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.listeners.clear();
    this.generations.clear();
  }

  private publish(change: StoreChange): void {
    if (this.closed) return;
    this.generations.set(change.workspaceId, change.generation);
    for (const listener of this.listeners.get(change.workspaceId) ?? []) {
      try {
        listener(change);
      } catch {
        // A cache listener must not turn a good snapshot into an error.
      }
    }
  }
}
