/**
 * The store the viewer is showing, remembered per person and surface (ob-gqo.4).
 *
 * The store choice is not part of a board view: filters are per store, but which
 * store is open is one decision. It lives under its own key so the per-store
 * `factory.view` entries keep their meaning, and it is validated on the way in.
 * A removed or unauthorized remembered store requires a new explicit choice
 * when more than one store remains.
 */

export const STORE_STORAGE_VERSION = 1;

export interface StoreSelectionScope {
  readonly pluginId?: string;
  readonly profile?: string | null;
  readonly surface?: string;
}

function part(value: string | null | undefined, fallback: string): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text && /^[A-Za-z0-9._:@/-]{1,64}$/.test(text) ? text : fallback;
}

/** One key per person and surface; the store id is the stored value. */
export function storeStorageKey(scope: StoreSelectionScope): string {
  return [
    "factory.store",
    part(scope.pluginId, "factory"),
    part(scope.profile, "default"),
    part(scope.surface, "default"),
  ].join(":");
}

export interface PersistedStoreSelection {
  readonly version: number;
  readonly workspaceId: string;
}

export function readPersistedStore(raw: string | null | undefined): string | null {
  if (typeof raw !== "string" || !raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.version !== STORE_STORAGE_VERSION) return null;
  const id = typeof record.workspaceId === "string" ? record.workspaceId.trim() : "";
  return id || null;
}

export function serializeStore(workspaceId: string): string {
  return JSON.stringify({
    version: STORE_STORAGE_VERSION,
    workspaceId,
  } satisfies PersistedStoreSelection);
}

export interface StoreStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Storage is best effort: a denied or full store only costs the memory. */
export function loadPersistedStore(
  storage: StoreStorage | undefined,
  key: string,
): string | null {
  try {
    return readPersistedStore(storage?.getItem(key) ?? null);
  } catch {
    return null;
  }
}

export function savePersistedStore(
  storage: StoreStorage | undefined,
  key: string,
  workspaceId: string,
): void {
  try {
    storage?.setItem(key, serializeStore(workspaceId));
  } catch {
    // A full or denied store only costs the memory of the choice.
  }
}

/** The remembered store, or the sole store when the list is unambiguous. */
export function chooseStore(
  saved: string | null | undefined,
  available: readonly string[],
): string | null {
  if (available.length === 1) return available[0] ?? null;
  if (saved === "__all_stores__" && available.length > 1) return saved;
  if (saved && available.includes(saved)) return saved;
  return null;
}
