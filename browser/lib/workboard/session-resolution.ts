import { ticketLinkOfRow } from "../factory/session-link.ts";
import type { BoardGetParams } from "@openclaw/gateway-protocol";
import type {
  ControlUiHost,
  ControlUiSessionListResult,
  ControlUiSessionListSubscription,
} from "openclaw/plugin-sdk/control-ui";
import type { GatewaySessionRow } from "../../api/types.ts";
import { factoryHost } from "../../host.ts";
import { formatUiError } from "../format-error.ts";
import { isReservedSessionKey, factorySessionKeyMatches } from "./session-links.ts";

export type FactorySessionResolution =
  | { key: string; status: "resolved"; session: GatewaySessionRow; ticket?: { workspaceId: string; ticketId: string } }
  | {
      key: string;
      status: "unknown" | "unavailable" | "ambiguous";
      candidates?: readonly GatewaySessionRow[];
      error?: string;
    };

export function factoryCardSessionTarget(
  session?: BoardGetParams,
): BoardGetParams | undefined {
  const key = session?.sessionKey;
  // Provisional links need a resolved key; reserved keys also need an explicit owner.
  // The card's current assignee does not identify the original execution.
  if (
    !key ||
    key.toLowerCase().startsWith("subagent:factory-") ||
    (isReservedSessionKey(key) && !session?.agentId)
  ) {
    return undefined;
  }
  return session;
}

function resolveSession(
  key: string,
  result: ControlUiSessionListResult,
): FactorySessionResolution {
  const exact = result.sessions.find(
    (session) => factoryHost().sessions.normalizeKey(session.key) === key,
  );
  if (exact) {
    return { key, status: "resolved", session: exact };
  }
  const candidates = result.sessions.filter((session) =>
    factorySessionKeyMatches(session.key, key),
  );
  if (candidates.length > 1) {
    return { key, status: "ambiguous", candidates };
  }
  // Pending deletions can hide rows without changing pagination metadata.
  // Neither that gap nor a partial page establishes a provisional link's owner.
  if (result.hasMore !== false || (result.totalCount ?? 0) > result.sessions.length) {
    return { key, status: "unknown", candidates };
  }
  const session = candidates[0];
  return session ? { key, status: "resolved", session } : { key, status: "unavailable" };
}

/** One open card owns one bounded lookup; the sidebar is not a session directory. */
export function createFactorySessionResolver(host: ControlUiHost, notify: () => void) {
  let key = "";
  let active = false;
  let identity = "";
  let disposed = false;
  let subscription: ControlUiSessionListSubscription | undefined;
  let resolution: FactorySessionResolution | undefined;

  return {
    get resolution() {
      return resolution;
    },
    sync(sessionKey: string | undefined, enabled: boolean, ticket?: { workspaceId: string; ticketId: string }) {
      const nextKey = factoryHost().sessions.normalizeKey(sessionKey ?? "");
      const nextIdentity = ticket ? `${ticket.workspaceId}#${ticket.ticketId}` : "";
      if (disposed || (key === nextKey && active === enabled && identity === nextIdentity)) {
        return;
      }
      subscription?.dispose();
      subscription = undefined;
      key = nextKey;
      identity = nextIdentity;
      active = enabled;
      const reserved = isReservedSessionKey(key);
      resolution = key ? { key, status: reserved ? "ambiguous" : "unknown" } : undefined;
      if (!active || (!key && !ticket) || reserved) {
        return;
      }
      try {
        subscription = host.sessions.observe(
          {
            ...(key ? { search: key } : {}),
            archived: "all",
            limit: key ? 2 : 200,
            configuredAgentsOnly: false,
            includeGlobal: false,
            includeUnknown: false,
            includeDerivedTitles: false,
            includeLastMessage: false,
          },
          ({ result, error }) => {
            if (!key && ticket && result && !error) {
              const matches = result.sessions.filter((row) => {
                const link = ticketLinkOfRow(row);
                return link?.workspaceId === ticket.workspaceId && link.ticketId === ticket.ticketId;
              });
              const live = matches.filter((row) => row.archived !== true);
              const candidates = (live.length ? live : matches).filter((row) =>
                (ticketLinkOfRow(row)?.role ?? "primary") === "primary"
              );
              resolution = candidates.length === 1 && result.hasMore === false
                ? { key: candidates[0]!.key, status: "resolved", session: candidates[0]!, ticket }
                : { key: "", status: "unknown", candidates };
              notify();
              return;
            }
            resolution =
              result && !error
                ? resolveSession(key, result)
                : {
                    key,
                    status: "unknown",
                    ...(error ? { error } : {}),
                    candidates: result?.sessions.filter((session) =>
                      factorySessionKeyMatches(session.key, key),
                    ),
                  };
            notify();
          },
        );
      } catch (error) {
        resolution = { key, status: "unknown", error: formatUiError(error) };
        notify();
      }
    },
    refresh() {
      const current = subscription;
      if (current) {
        void current.refresh().catch((error: unknown) => {
          if (!disposed && subscription === current) {
            resolution = {
              key,
              status: "unknown",
              candidates:
                resolution?.status === "resolved" ? [resolution.session] : resolution?.candidates,
              error: formatUiError(error),
            };
            notify();
          }
        });
      }
    },
    dispose() {
      disposed = true;
      subscription?.dispose();
      subscription = undefined;
    },
  };
}

/** One bounded roster read supplies linked workspaces to every visible card. */
export function createFactorySessionRoster(host: ControlUiHost, notify: () => void) {
  let active = false;
  let disposed = false;
  let subscription: ControlUiSessionListSubscription | undefined;
  let rows: readonly GatewaySessionRow[] = [];

  return {
    get rows() {
      return rows;
    },
    sync(enabled: boolean) {
      if (disposed || active === enabled) return;
      active = enabled;
      subscription?.dispose();
      subscription = undefined;
      rows = [];
      if (!active) return;
      try {
        subscription = host.sessions.observe(
          {
            archived: "all",
            limit: 500,
            configuredAgentsOnly: false,
            includeGlobal: false,
            includeUnknown: false,
            includeDerivedTitles: false,
            includeLastMessage: false,
          },
          ({ result, error }) => {
            if (disposed || error || !result) return;
            rows = result.sessions;
            notify();
          },
        );
      } catch {
        // The focused resolver still covers an opened card if this broad read
        // is unavailable. This roster is enrichment, not a lifecycle verdict.
        rows = [];
      }
    },
    refresh() {
      const current = subscription;
      return current?.refresh().catch(() => undefined) ?? Promise.resolve();
    },
    dispose() {
      disposed = true;
      subscription?.dispose();
      subscription = undefined;
    },
  };
}
