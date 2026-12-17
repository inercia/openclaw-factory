import type { TransportRequest } from "./transport/types.ts";

export interface DiscoveredRepositoryOption {
  readonly path: string;
  readonly label: string;
  readonly root: string;
}

export type RepositoryDiscoveryLimit = "maxDepth" | "maxResults" | "timeoutMs";

export interface RepositoryListPayload {
  readonly repositories?: readonly DiscoveredRepositoryOption[];
  readonly truncated?: boolean;
  readonly scannedAt?: string;
  readonly boardRepositoryPath?: string;
  readonly depthReached?: number;
  readonly directoriesVisited?: number;
  readonly elapsedMs?: number;
  readonly limit?: RepositoryDiscoveryLimit;
}

const CACHE_TTL_MS = 5 * 60_000;
type CacheEntry = {
  at: number;
  value: RepositoryListPayload;
  version: number;
  normal?: Promise<RepositoryListPayload>;
  refresh?: Promise<RepositoryListPayload>;
};
const caches = new WeakMap<TransportRequest, Map<string, CacheEntry>>();

function entries(request: TransportRequest): Map<string, CacheEntry> {
  let cache = caches.get(request);
  if (!cache) {
    cache = new Map();
    caches.set(request, cache);
  }
  return cache;
}

/** Shares cached and concurrent repository discovery across picker remounts. */
export async function listDiscoveredRepositories(
  request: TransportRequest,
  workspaceId: string,
  refresh = false,
  now = Date.now,
): Promise<RepositoryListPayload> {
  const cache = entries(request);
  const current = cache.get(workspaceId);
  if (!refresh) {
    if (current && now() - current.at < CACHE_TTL_MS) return current.value;
    if (current?.refresh) return current.refresh;
    if (current?.normal) return current.normal;
  } else if (current?.refresh) {
    return current.refresh;
  }

  const entry: CacheEntry = current ?? { at: 0, value: {}, version: 0 };
  const version = entry.version + 1;
  entry.version = version;
  cache.set(workspaceId, entry);
  const pending = Promise.resolve(request("factory.viewer.repositories.list", {
    workspaceId,
    ...(refresh ? { refresh: true } : {}),
  })).then((payload) => payload as RepositoryListPayload).then((payload) => {
    if (entry.version === version) {
      entry.at = now();
      entry.value = payload;
    }
    return payload;
  });

  if (refresh) entry.refresh = pending;
  else entry.normal = pending;
  try {
    return await pending;
  } finally {
    if (refresh && entry.refresh === pending) entry.refresh = undefined;
    if (!refresh && entry.normal === pending) entry.normal = undefined;
  }
}
