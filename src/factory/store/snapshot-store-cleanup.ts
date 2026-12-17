/**
 * One-shot removal of the snapshots the plugin used to persist in the runtime
 * keyed store.
 *
 * Persistence is gone, so nothing can read, expire or purge those rows any
 * more. The plugin deletes them once at startup, reports the count and never
 * writes to the namespace again. The purge is advisory: a keyed store that
 * cannot be opened, listed or written must never delay or fail registration.
 */

export const RETIRED_SNAPSHOT_NAMESPACE = "factory-snapshots";
export const RETIRED_SNAPSHOT_KEY_PREFIX = "snapshot:";

export interface RetiredSnapshotStore {
  entries(): Promise<readonly { readonly key: string }[]>;
  delete(key: string): Promise<void>;
}

export interface RetiredSnapshotPurgeResult {
  readonly deleted: number;
  readonly failed: number;
}

export async function purgeRetiredSnapshots(
  store: RetiredSnapshotStore,
): Promise<RetiredSnapshotPurgeResult> {
  let deleted = 0;
  let failed = 0;
  for (const entry of await store.entries()) {
    if (!entry.key.startsWith(RETIRED_SNAPSHOT_KEY_PREFIX)) continue;
    try {
      await store.delete(entry.key);
      deleted += 1;
    } catch {
      failed += 1;
    }
  }
  return { deleted, failed };
}
