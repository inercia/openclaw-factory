import type { LinkedSession } from "../../shared/session-link.ts";
import {
  decideSessionArchive,
  type ArchiveSessionFacts,
} from "../../shared/session-archive-guard.ts";
import type { NativePrAutomationBlockReason } from "./native-pr-automation-status.ts";

export interface FactoryArchiveHookEvent {
  readonly toolName: string;
  readonly params: Record<string, unknown>;
}

export interface FactoryArchiveHookContext {
  readonly sessionKey?: string;
}

export interface FactoryArchiveHookResult {
  readonly block?: boolean;
  readonly blockReason?: string;
}

export type FactoryArchiveHookRegistrar = (
  hook: "before_tool_call",
  handler: (
    event: FactoryArchiveHookEvent,
    ctx: FactoryArchiveHookContext,
  ) => FactoryArchiveHookResult | undefined | Promise<FactoryArchiveHookResult | undefined>,
  options?: { readonly matcher?: readonly ["sessions", ...string[]] },
) => unknown;

export type FactoryArchiveTicketRead =
  | { readonly status: "found"; readonly ticketStatus: string }
  | { readonly status: "missing" };

export interface FactoryArchiveGuardDependencies {
  readonly readLinks: () =>
    | ReadonlyMap<string, LinkedSession>
    | Promise<ReadonlyMap<string, LinkedSession>>;
  readonly readTicket: (
    workspaceId: string,
    ticketId: string,
  ) => Promise<FactoryArchiveTicketRead>;
  readonly readIdleMs: (workspaceId: string) => number | Promise<number>;
  readonly now?: () => number;
  readonly recordBlockReason?: (input: NativePrAutomationBlockReason) => void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Targets of one sessions patch that archives without invoking the tool. */
export function nativeArchiveTargetKeys(
  event: FactoryArchiveHookEvent,
  ctx: FactoryArchiveHookContext = {},
): readonly string[] | undefined {
  if (event.toolName !== "sessions" || event.params.action !== "patch" || event.params.archived !== true) {
    return undefined;
  }
  if (Array.isArray(event.params.targets)) {
    if (!event.params.targets.length) return [];
    const keys: string[] = [];
    for (const target of event.params.targets) {
      if (!isRecord(target) || typeof target.sessionKey !== "string" || !target.sessionKey.trim()) {
        return [];
      }
      keys.push(target.sessionKey.trim());
    }
    return [...new Set(keys)];
  }
  if (typeof event.params.sessionKey === "string" && event.params.sessionKey.trim()) {
    return [event.params.sessionKey.trim()];
  }
  return typeof ctx.sessionKey === "string" && ctx.sessionKey.trim()
    ? [ctx.sessionKey.trim()]
    : [];
}

function linkedTargets(
  links: ReadonlyMap<string, LinkedSession>,
  keys: readonly string[],
): ReadonlyMap<string, LinkedSession[]> {
  const requested = new Set(keys);
  const matches = new Map<string, LinkedSession[]>();
  for (const link of links.values()) {
    if (!requested.has(link.key)) continue;
    const existing = matches.get(link.key) ?? [];
    existing.push(link);
    matches.set(link.key, existing);
  }
  return matches;
}

function sessionFacts(session: LinkedSession): ArchiveSessionFacts {
  return {
    ...(session.key ? { key: session.key } : {}),
    ...(session.sessionId ? { sessionId: session.sessionId } : {}),
    ...(session.lifecycleRevision ? { lifecycleRevision: session.lifecycleRevision } : {}),
    ...(session.archived !== undefined ? { archived: session.archived } : {}),
    ...(session.hasActiveRun !== undefined ? { hasActiveRun: session.hasActiveRun } : {}),
    ...(session.status ? { status: session.status } : {}),
    ...(session.lastActivityAt !== undefined ? { lastActivityAt: session.lastActivityAt } : {}),
    ...(session.updatedAt !== undefined ? { updatedAt: session.updatedAt } : {}),
  };
}

/**
 * Gate native `sessions` tool archival with the same ticket, run and idle facts
 * used by Factory's own archive paths. Factory scheduler archival calls the
 * Gateway method directly, so this agent-tool hook cannot block that internal
 * path.
 */
export async function guardFactoryNativeSessionArchive(
  event: FactoryArchiveHookEvent,
  ctx: FactoryArchiveHookContext,
  deps: FactoryArchiveGuardDependencies,
): Promise<FactoryArchiveHookResult | undefined> {
  const keys = nativeArchiveTargetKeys(event, ctx);
  if (keys === undefined || keys.length === 0) return undefined;

  let links: ReadonlyMap<string, LinkedSession>;
  try {
    links = await deps.readLinks();
  } catch (error) {
    const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
    return {
      block: true,
      blockReason: `Factory session archive guard could not read linked sessions${detail}`,
    };
  }

  const matches = linkedTargets(links, keys);
  if (!matches.size) return undefined;

  const reasons: string[] = [];
  const record = (input: {
    readonly workspaceId: string;
    readonly ticketId: string;
    readonly reason: string;
  }) => {
    reasons.push(input.reason);
    deps.recordBlockReason?.({ ...input, concern: "autoArchive" });
  };
  const now = deps.now?.() ?? Date.now();
  for (const [sessionKey, candidates] of matches) {
    if (candidates.length !== 1 || candidates[0]?.linkAmbiguous === true) {
      const tickets = [...new Set(candidates.map((candidate) => candidate.link.ticketId))].join(", ");
      for (const candidate of candidates) {
        deps.recordBlockReason?.({
          workspaceId: candidate.link.workspaceId,
          ticketId: candidate.link.ticketId,
          concern: "autoArchive",
          reason: `${sessionKey}: Factory ticket link is ambiguous${tickets ? ` (${tickets})` : ""}`,
        });
      }
      reasons.push(`${sessionKey}: Factory ticket link is ambiguous${tickets ? ` (${tickets})` : ""}`);
      continue;
    }
    const candidate = candidates[0]!;
    if (candidate.archived === true) continue;
    const { workspaceId, ticketId } = candidate.link;
    let ticket: FactoryArchiveTicketRead;
    let idleMs: number;
    try {
      ticket = await deps.readTicket(workspaceId, ticketId);
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      record({
        workspaceId,
        ticketId,
        reason: `${sessionKey}: ticket ${ticketId} could not be read${detail}`,
      });
      continue;
    }
    if (ticket.status === "found" && ticket.ticketStatus !== "closed") {
      record({
        workspaceId,
        ticketId,
        reason: `${sessionKey}: ticket ${ticketId} is still ${ticket.ticketStatus}; Factory retains the session until closure`,
      });
      continue;
    }
    try {
      idleMs = await deps.readIdleMs(workspaceId);
    } catch (error) {
      const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
      record({
        workspaceId,
        ticketId,
        reason: `${sessionKey}: ticket ${ticketId} archive policy could not be read${detail}`,
      });
      continue;
    }
    const decision = decideSessionArchive({
      session: sessionFacts(candidate),
      now,
      idleMs,
      enabled: true,
    });
    if (decision.action === "skip") {
      record({ workspaceId, ticketId, reason: `${sessionKey}: ticket ${ticketId} ${decision.reason}` });
    }
  }

  return reasons.length
    ? {
        block: true,
        blockReason: `Factory retained-session archive blocked: ${reasons.join("; ")}`,
      }
    : undefined;
}

export function registerFactoryNativeSessionArchiveGuard(input: {
  readonly api: { readonly on?: FactoryArchiveHookRegistrar };
  readonly dependencies: FactoryArchiveGuardDependencies;
  readonly isCurrent?: () => boolean;
}): boolean {
  if (typeof input.api.on !== "function") return false;
  input.api.on(
    "before_tool_call",
    (event, ctx) => {
      if (input.isCurrent && !input.isCurrent()) return undefined;
      return guardFactoryNativeSessionArchive(event, ctx, input.dependencies);
    },
    { matcher: ["sessions"] },
  );
  return true;
}
