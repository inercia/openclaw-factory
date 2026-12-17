/** Bounded identity and counts for one authoritative store snapshot. */
export interface StoreProjectionCounts {
  readonly open: number;
  readonly inProgress: number;
}

export interface StoreProjectionIdentity {
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly schemaVersion?: number;
  readonly doltMode?: string;
  readonly generation: number;
  readonly capturedAt: string;
  readonly refreshedAt: string;
  readonly source: "live" | "cache" | (string & {});
  readonly health?: "ok" | "stale" | "error";
  readonly counts?: StoreProjectionCounts;
}

export function storeProjectionIdentityOf(view: {
  readonly workspaceId: string;
  readonly projectId?: string;
  readonly schemaVersion?: number;
  readonly doltMode?: string;
  readonly generation: number;
  readonly capturedAt: string;
  readonly refreshedAt: string;
  readonly source: string;
  readonly health?: "ok" | "stale" | "error";
  readonly counts?: StoreProjectionCounts;
}): StoreProjectionIdentity {
  return {
    workspaceId: view.workspaceId,
    ...(view.projectId ? { projectId: view.projectId } : {}),
    ...(view.schemaVersion !== undefined ? { schemaVersion: view.schemaVersion } : {}),
    ...(view.doltMode ? { doltMode: view.doltMode } : {}),
    generation: view.generation,
    capturedAt: view.capturedAt,
    refreshedAt: view.refreshedAt,
    source: view.source,
    ...(view.health ? { health: view.health } : {}),
    ...(view.counts ? { counts: view.counts } : {}),
  };
}

export function countStoreProjectionRows(
  rows: Iterable<{ readonly status: string }>,
): StoreProjectionCounts {
  let open = 0;
  let inProgress = 0;
  for (const row of rows) {
    if (row.status === "open") open += 1;
    else if (row.status === "in_progress") inProgress += 1;
  }
  return { open, inProgress };
}
