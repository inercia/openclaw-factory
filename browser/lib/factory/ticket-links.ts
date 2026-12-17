import type { ViewerWorkspace } from "./types.ts";
export const FACTORY_TICKET_LINK_PROVIDER_ID = "factory-ticket";
const MAX_SCAN_CANDIDATES = 32;
const MAX_CACHE_ENTRIES = 128;
const CACHE_TTL_MS = 30_000;
const ISSUE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PREFIX = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export type FactoryTicketLinkMatch = {
  readonly workspaceId: string;
  readonly title?: string;
};

export type FactoryTicketLinkResolution = {
  readonly candidate: string;
  readonly status: "not_found" | "unique" | "ambiguous";
  readonly matches?: readonly FactoryTicketLinkMatch[];
};

type FactoryTicketPageTarget = {
  readonly id: string;
  readonly path: readonly string[];
  readonly params?: Readonly<Record<string, string>>;
};

export type FactoryMarkdownLinkProvider = {
  readonly id: string;
  readonly scan: (text: string) => readonly string[];
  readonly resolve: (
    candidate: string,
    context: { readonly signal: AbortSignal },
  ) => Promise<
    | {
        readonly href: string;
        readonly label: string;
        readonly title?: string;
      }
    | undefined
  >;
};

export function factoryTicketCandidates(
  text: string,
  prefixes: readonly string[],
  limit = MAX_SCAN_CANDIDATES,
): string[] {
  const verifiedPrefixes = [...new Set(prefixes.filter((prefix) => PREFIX.test(prefix)))];
  if (!verifiedPrefixes.length || !text || limit <= 0) return [];
  const candidates: string[] = [];
  const seen = new Set<string>();
  const token = /[A-Za-z0-9][A-Za-z0-9._-]{0,127}/g;
  for (const match of text.matchAll(token)) {
    if (candidates.length >= Math.min(limit, MAX_SCAN_CANDIDATES)) break;
    const candidate = match[0];
    const index = match.index ?? 0;
    const before = text[index - 1] ?? "";
    const after = text[index + candidate.length] ?? "";
    if (!ISSUE_ID.test(candidate)) continue;
    if (/[\p{L}\p{N}._/-]/u.test(before) || /[\p{L}\p{N}._/-]/u.test(after)) continue;
    if (!verifiedPrefixes.some((prefix) =>
      candidate === prefix ||
      candidate.startsWith(`${prefix}.`) ||
      candidate.startsWith(`${prefix}-`) ||
      candidate.startsWith(`${prefix}_`),
    )) continue;
    // A URL is an existing Markdown link/autolink concern, but bare URLs can
    // still reach a text scanner. Reject the complete URL span here as well.
    const lineStart = Math.max(text.lastIndexOf(" ", index), text.lastIndexOf("\n", index), text.lastIndexOf("\t", index));
    const lineEndCandidates = [text.indexOf(" ", index), text.indexOf("\n", index), text.indexOf("\t", index)]
      .filter((value) => value >= 0);
    const lineEnd = lineEndCandidates.length ? Math.min(...lineEndCandidates) : text.length;
    const surrounding = text.slice(lineStart + 1, lineEnd);
    if (/^(?:https?:\/\/|www\.)/i.test(surrounding) || /^(?:\.\.?\/|\/)/.test(surrounding)) continue;
    if (!seen.has(candidate)) {
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}

export function parseFactoryTicketLinkResult(payload: unknown): readonly FactoryTicketLinkResolution[] {
  if (!payload || typeof payload !== "object" || !Array.isArray((payload as { results?: unknown }).results)) {
    return [];
  }
  const results: FactoryTicketLinkResolution[] = [];
  for (const raw of (payload as { results: unknown[] }).results) {
    if (!raw || typeof raw !== "object") continue;
    const entry = raw as Record<string, unknown>;
    if (typeof entry.candidate !== "string" || !ISSUE_ID.test(entry.candidate)) continue;
    if (entry.status !== "not_found" && entry.status !== "unique" && entry.status !== "ambiguous") continue;
    const matches: FactoryTicketLinkMatch[] = [];
    if (Array.isArray(entry.matches)) {
      for (const rawMatch of entry.matches) {
        if (!rawMatch || typeof rawMatch !== "object") continue;
        const match = rawMatch as Record<string, unknown>;
        if (typeof match.workspaceId !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(match.workspaceId)) continue;
        const title = typeof match.title === "string" ? match.title.slice(0, 256) : undefined;
        matches.push({ workspaceId: match.workspaceId, ...(title ? { title } : {}) });
        if (matches.length >= 128) break;
      }
    }
    results.push({
      candidate: entry.candidate,
      status: entry.status,
      ...(matches.length ? { matches } : {}),
    });
  }
  return results;
}

export function createFactoryMarkdownLinkProvider(options: {
  readonly workspaces: () => Promise<readonly ViewerWorkspace[]>;
  readonly request: (method: string, params?: unknown) => Promise<unknown>;
  readonly preferredWorkspace: () => string | undefined;
  readonly pageTarget: (
    deepLink: { readonly workspaceId?: string; readonly ticketId?: string },
  ) => FactoryTicketPageTarget;
  readonly pageHref: (target: FactoryTicketPageTarget) => string;
  readonly refresh: () => void;
  readonly now?: () => number;
}): FactoryMarkdownLinkProvider & {
  readonly start: () => void;
  readonly invalidate: () => void;
  readonly dispose: () => void;
} {
  let disposed = false;
  let prefixes: readonly string[] = [];
  let loading: Promise<void> | undefined;
  let generation = 0;
  const now = options.now ?? Date.now;
  const cache = new Map<string, { at: number; value: ReturnType<FactoryMarkdownLinkProvider["resolve"]> }>();

  const resolve = (candidate: string, context: { readonly signal: AbortSignal }) => {
    const cacheKey = `${options.preferredWorkspace() ?? ""}\0${candidate}`;
    const current = cache.get(cacheKey);
    if (current && now() - current.at <= CACHE_TTL_MS) return current.value;
    const request = (async () => {
      const payload = await options.request("factory.viewer.issues.resolveLinks", {
        candidates: [candidate],
        ...(options.preferredWorkspace() ? { preferredWorkspaceId: options.preferredWorkspace() } : {}),
      });
      const result = parseFactoryTicketLinkResult(payload)[0];
      if (disposed || context.signal.aborted || !result || result.status === "not_found") return undefined;
      if (result.status === "unique" && result.matches?.length === 1) {
        const match = result.matches[0]!;
        return {
          href: options.pageHref(options.pageTarget({
            workspaceId: match.workspaceId,
            ticketId: candidate,
          })),
          label: candidate,
          ...(match.title ? { title: match.title } : {}),
        };
      }
      if (result.status === "ambiguous" && result.matches?.length) {
        return {
          href: options.pageHref(options.pageTarget({ ticketId: candidate })),
          label: candidate,
          title: `Choose a workspace for ${candidate}`,
        };
      }
      return undefined;
    })();
    const entry = { at: now(), value: request };
    cache.set(cacheKey, entry);
    while (cache.size > MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
    void request.catch(() => {
      if (cache.get(cacheKey) === entry) cache.delete(cacheKey);
    });
    return request;
  };

  return {
    id: FACTORY_TICKET_LINK_PROVIDER_ID,
    scan: (text) => factoryTicketCandidates(text, prefixes),
    resolve,
    start() {
      if (disposed || loading) return;
      const startGeneration = generation;
      const current = options.workspaces().then((workspaces) => {
        if (disposed || generation !== startGeneration) return;
        prefixes = workspaces.flatMap((workspace) => workspace.linkPrefix ? [workspace.linkPrefix] : []);
        options.refresh();
      }).catch(() => undefined).finally(() => {
        if (loading === current) loading = undefined;
      });
      loading = current;
    },
    invalidate() {
      generation += 1;
      loading = undefined;
      cache.clear();
      prefixes = [];
    },
    dispose() {
      disposed = true;
      cache.clear();
    },
  };
}
