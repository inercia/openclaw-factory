import { managedCheckoutOfRow, ticketLinkOfRow, linkSessionToTicket, type SessionLinkClient } from "./session-link.ts";

export interface LegacyLink {
  workspaceId: string;
  ticketId: string;
  agentId: string;
  sessionKey: string;
}
export interface BackfillResult {
  ticketId: string;
  outcome: "linked" | "unchanged" | "conflict";
  reason?: string;
}

/** Never creates sessions or sends work. Missing/hidden rows are conflicts. */
export async function backfillLegacyLinks(
  client: SessionLinkClient,
  candidates: readonly LegacyLink[],
  rows: readonly Record<string, unknown>[],
  apply = false,
): Promise<BackfillResult[]> {
  const results: BackfillResult[] = [];
  let inventory: readonly Record<string, unknown>[] | undefined;
  let inventoryError = false;
  const readManagedOwner = async (row: Record<string, unknown>): Promise<string | undefined> => {
    const checkout = managedCheckoutOfRow(row);
    if (!checkout) return undefined;
    if (!inventory && !inventoryError) {
      try {
        const payload = await client.request("worktrees.list", {});
        const rows = typeof payload === "object" && payload !== null && !Array.isArray(payload) &&
          Array.isArray((payload as { worktrees?: unknown }).worktrees)
          ? (payload as { worktrees: readonly unknown[] }).worktrees
          : undefined;
        if (!rows) {
          inventoryError = true;
        } else {
          inventory = rows.filter((entry): entry is Record<string, unknown> =>
            typeof entry === "object" && entry !== null && !Array.isArray(entry));
        }
      } catch {
        inventoryError = true;
      }
    }
    if (inventoryError || !inventory) return "managed worktree registry is unreadable";
    const matches = inventory.filter((entry) => entry.path === checkout.path && entry.removedAt === undefined);
    if (matches.length !== 1) return "managed checkout is not uniquely registered";
    const owner = matches[0]!;
    return owner.ownerKind === "session" && typeof owner.ownerId === "string" &&
      owner.ownerId.toLowerCase() === String(row.key).toLowerCase()
      ? undefined
      : "managed checkout belongs to another session";
  };
  for (const candidate of candidates) {
    const matches = rows.filter((row) => row.key === candidate.sessionKey);
    const row = matches.length === 1 ? matches[0] : undefined;
    let reason: string | undefined;
    if (candidates.some((other) => other !== candidate && other.sessionKey === candidate.sessionKey &&
      (other.workspaceId !== candidate.workspaceId || other.ticketId !== candidate.ticketId))) reason = "multiple factory reference the same session";
    else if (!row) reason = "key not uniquely visible";
    else if (!candidate.agentId || row.agentId !== candidate.agentId ||
      !candidate.sessionKey.startsWith(`agent:${candidate.agentId}:`)) reason = "agent mismatch";
    else if (row.archived === true) reason = "archived attempt";
    else if (!Array.isArray(row.pluginExtensions)) reason = "full extension projection unavailable";
    const existing = ticketLinkOfRow(row);
    if (!reason && existing && (existing.workspaceId !== candidate.workspaceId || existing.ticketId !== candidate.ticketId)) {
      reason = "conflicting extension";
    }
    if (!reason && !existing && (row!.pluginExtensions as Record<string, unknown>[]).some(
      (entry) => entry.pluginId === "factory" && entry.namespace === "ticket",
    )) reason = "unrecognized extension";
    if (!reason && row) reason = await readManagedOwner(row);
    if (reason) {
      results.push({ ticketId: candidate.ticketId, outcome: "conflict", reason });
      continue;
    }
    if (existing) {
      results.push({ ticketId: candidate.ticketId, outcome: "unchanged" });
      continue;
    }
    if (apply) await linkSessionToTicket(client, {
      key: candidate.sessionKey, agentId: candidate.agentId,
      link: { schemaVersion: 1, workspaceId: candidate.workspaceId, ticketId: candidate.ticketId,
        launchSource: "manual", startedAt: "" },
    });
    results.push({ ticketId: candidate.ticketId, outcome: "linked", ...(!apply ? { reason: "dry run" } : {}) });
  }
  return results;
}
