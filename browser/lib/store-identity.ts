type StoreIdentity = { readonly id: string };

/** Reserved selection value; it is never a configured store id. */
export const ALL_STORES_WORKSPACE_ID = "__all_stores__";

export function isAllStoresWorkspace(workspaceId: string | null | undefined): boolean {
  return workspaceId === ALL_STORES_WORKSPACE_ID;
}

/**
 * Reconcile an active store after the configured workspace list changes.
 * A single remaining store is unambiguous; otherwise a removed active store
 * must not silently become a different store.
 */
export function reconcileStoreSelection(
  activeWorkspaceId: string | null | undefined,
  available: readonly StoreIdentity[],
): string | undefined {
  if (available.length === 1) return available[0]!.id;
  if (!available.length) return undefined;
  if (activeWorkspaceId === ALL_STORES_WORKSPACE_ID) return activeWorkspaceId;
  return available.some((store) => store.id === activeWorkspaceId)
    ? activeWorkspaceId ?? undefined
    : undefined;
}

export function qualifyStoreId(workspaceId: string, localId: string): string {
  return `${workspaceId}/${localId}`;
}

/**
 * Resolve a qualified issue or board id without guessing when store ids contain
 * the separator. The longest configured store prefix owns the identity.
 */
export function resolveStoreId(
  qualifiedId: string,
  stores: readonly StoreIdentity[],
): { workspaceId: string; localId: string } | null {
  let found: { workspaceId: string; localId: string } | null = null;
  for (const store of stores) {
    const prefix = `${store.id}/`;
    if (!qualifiedId.startsWith(prefix)) continue;
    if (!found || store.id.length > found.workspaceId.length) {
      found = { workspaceId: store.id, localId: qualifiedId.slice(prefix.length) };
    }
  }
  return found?.localId ? found : null;
}

export function localStoreId(
  id: string,
  activeWorkspaceId: string | null | undefined,
  stores: readonly StoreIdentity[],
): string {
  if (!isAllStoresWorkspace(activeWorkspaceId)) return id;
  return resolveStoreId(id, stores)?.localId ?? id;
}

export function workspaceForId(
  id: string,
  activeWorkspaceId: string | null | undefined,
  stores: readonly StoreIdentity[],
): string | undefined {
  if (!isAllStoresWorkspace(activeWorkspaceId)) return activeWorkspaceId ?? undefined;
  return resolveStoreId(id, stores)?.workspaceId;
}

export function bulkStoreBoundaryError(
  ids: readonly string[],
  activeWorkspaceId: string | null | undefined,
  stores: readonly StoreIdentity[],
): string | null {
  if (!isAllStoresWorkspace(activeWorkspaceId)) return null;
  const workspaces = new Set(
    ids.map((id) => resolveStoreId(id, stores)?.workspaceId).filter(Boolean),
  );
  return workspaces.size > 1
    ? "Bulk actions cannot span stores. Select cards from one store."
    : null;
}
