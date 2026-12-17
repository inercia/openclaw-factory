/**
 * npx tsx scripts/backfill-session-links.ts <workspace-id> <store-root> [--apply]
 * Reads native metadata without changing the store. Default is report-only.
 */
import { execFileSync } from "node:child_process";
import { backfillLegacyLinks } from "../browser/lib/factory/legacy-session-backfill.ts";

const [workspaceId, root, mode] = process.argv.slice(2);
if (!workspaceId || !root || (mode && mode !== "--apply")) {
  throw new Error("Usage: backfill-session-links <workspace-id> <store-root> [--apply]");
}
const request = async (method: string, params?: unknown): Promise<unknown> =>
  JSON.parse(execFileSync("openclaw", ["gateway", "call", method, "--params", JSON.stringify(params ?? {}), "--json"],
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 }));
const issues = JSON.parse(execFileSync("bd", ["-C", root, "--readonly", "--sandbox", "list", "--all", "--limit", "0", "--json"],
  { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })) as Record<string, any>[];
const rows: Record<string, unknown>[] = [];
let offset = 0;
for (let page = 0; ; page++) {
  if (page >= 50) throw new Error("Listing budget exceeded; no patches applied");
  const result = await request("sessions.list", { archived: "all", limit: 200, offset }) as {
    sessions: Record<string, unknown>[]; hasMore?: boolean; nextOffset?: number;
  };
  if (!Array.isArray(result.sessions)) throw new Error("Invalid session listing");
  rows.push(...result.sessions);
  if (!result.hasMore) break;
  if (!result.sessions.length || typeof result.nextOffset !== "number" || result.nextOffset <= offset) {
    throw new Error("Incomplete session listing; no patches applied");
  }
  offset = result.nextOffset;
}
const candidates = issues.filter((issue) => typeof issue.metadata?.["factory.session"] === "string" && issue.metadata["factory.session"])
  .map((issue) => ({ workspaceId, ticketId: issue.id as string, agentId: typeof issue.assignee === "string" ? issue.assignee : "",
    sessionKey: issue.metadata["factory.session"] as string }));
console.log(JSON.stringify(await backfillLegacyLinks({ request }, candidates, rows, mode === "--apply"), null, 2));
