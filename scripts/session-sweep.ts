/**
 * ticket: one bounded pass over sessions linked to a ticket (ob-3i5.34.7).
 *
 * Runs as an automation command payload: a process on the Gateway host, no
 * model call, with the admin authority of the job that owns it. It reads the
 * link index from session rows, resolves each ticket, and archives what the
 * policy allows. Dry run by default; `--apply` performs the archive.
 *
 * It never infers work from session activity, never deletes anything, and
 * never touches a session without a tickets/ticket link.
 *
 * Usage:
 *   node scripts/session-sweep.ts --workspace openclaw-factory [--apply] [--json]
 *     [--idle-minutes 60] [--blocked-minutes 240] [--grace-minutes 10]
 *     [--max-pages 20] [--page-size 100]
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_ARCHIVE_POLICY, ticketStateOf, decideArchive } from "../src/factory/delivery/archive-policy.ts";
import type { ArchivePolicyConfig, TicketState } from "../src/factory/delivery/archive-policy.ts";

const LOCK_PATH = path.join(tmpdir(), "openclaw-factory-session-sweep.lock");
const LOCK_STALE_MS = 15 * 60_000;
const MINUTE = 60_000;

interface Args {
  workspace: string;
  repo: string;
  apply: boolean;
  json: boolean;
  maxPages: number;
  pageSize: number;
  /** Restrict the pass to one ticket, for a targeted verification. */
  only?: string;
  policy: ArchivePolicyConfig;
}

interface SessionRow {
  key: string;
  sessionId?: string;
  agentId?: string;
  archived?: boolean;
  hasActiveRun?: boolean;
  lastActivityAt?: number;
  lastInteractionAt?: number;
  createdAt?: number;
  pluginExtensions?: { pluginId?: string; namespace?: string; value?: unknown }[];
}

interface Link {
  workspaceId: string;
  ticketId: string;
  launchSource?: string;
}

interface Line {
  sessionKey: string;
  ticketId: string;
  ticketState: TicketState;
  idleMinutes: number | null;
  action: "archive" | "skip" | "archived" | "failed";
  reason: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    workspace: "openclaw-factory",
    repo: process.cwd(),
    apply: false,
    json: false,
    maxPages: 20,
    pageSize: 100,
    policy: { ...DEFAULT_ARCHIVE_POLICY },
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = () => argv[++index];
    switch (flag) {
      case "--workspace":
        args.workspace = value();
        break;
      case "--repo":
        args.repo = value();
        break;
      case "--apply":
        args.apply = true;
        break;
      case "--json":
        args.json = true;
        break;
      case "--only":
        args.only = value();
        break;
      case "--max-pages":
        args.maxPages = Number(value());
        break;
      case "--page-size":
        args.pageSize = Number(value());
        break;
      case "--idle-minutes":
        args.policy = { ...args.policy, idleMinutes: Number(value()) };
        break;
      case "--blocked-minutes":
        args.policy = { ...args.policy, blockedMinutes: Number(value()) };
        break;
      case "--grace-minutes":
        args.policy = { ...args.policy, openGraceMinutes: Number(value()) };
        break;
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  return args;
}

function gatewayCall(method: string, params: unknown): unknown {
  const output = execFileSync(
    "openclaw",
    ["gateway", "call", method, "--params", JSON.stringify(params)],
    { encoding: "utf8", timeout: 60_000 },
  );
  const body = output.startsWith("Gateway call") ? output.slice(output.indexOf("\n") + 1) : output;
  return JSON.parse(body);
}

function readFactory(repo: string): Map<string, string> {
  // `bd list` omits closed tickets unless asked, and a closed ticket is the most
  // common archive case: read the whole store so "gone" means gone.
  const output = execFileSync("bd", ["-C", repo, "list", "--all", "--json"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const rows = JSON.parse(output) as { id: string; status?: string }[];
  return new Map(rows.map((row) => [row.id, row.status ?? "unknown"]));
}

function ticketLinkOf(row: SessionRow): Link | undefined {
  if (!Array.isArray(row.pluginExtensions)) return undefined;
  for (const entry of row.pluginExtensions) {
    if (entry?.pluginId !== "factory" || entry?.namespace !== "ticket") continue;
    const value = entry.value as { workspaceId?: unknown; ticketId?: unknown; launchSource?: unknown };
    if (typeof value?.workspaceId !== "string" || typeof value?.ticketId !== "string") return undefined;
    return {
      workspaceId: value.workspaceId,
      ticketId: value.ticketId,
      ...(typeof value.launchSource === "string" ? { launchSource: value.launchSource } : {}),
    };
  }
  return undefined;
}

function archiveSession(row: SessionRow): void {
  if (!row.sessionId) throw new Error("the row did not expose a sessionId");
  gatewayCall("sessions.patch", {
    key: row.key,
    expectedSessionId: row.sessionId,
    archived: true,
  });
}

function acquireLock(): boolean {
  if (existsSync(LOCK_PATH)) {
    try {
      const previous = Number(readFileSync(LOCK_PATH, "utf8").split("\n")[0]);
      if (Number.isFinite(previous) && Date.now() - previous < LOCK_STALE_MS) return false;
    } catch {
      // An unreadable lock is treated as stale.
    }
  }
  writeFileSync(LOCK_PATH, `${Date.now()}\n${hostname()}\n${process.pid}\n`);
  return true;
}

function releaseLock(): void {
  try {
    unlinkSync(LOCK_PATH);
  } catch {
    // The lock is already gone.
  }
}

function run(argv: string[]): number {
  const args = parseArgs(argv);
  if (!acquireLock()) {
    console.log("session-sweep: another pass is still running; skipped");
    return 0;
  }
  try {
    const tickets = readFactory(args.repo);
    const lines: Line[] = [];
    let offset = 0;
    for (let page = 0; page < args.maxPages; page += 1) {
      const result = gatewayCall("sessions.list", {
        limit: args.pageSize,
        offset,
        archived: "all",
      }) as { sessions?: SessionRow[]; hasMore?: boolean; nextOffset?: number };
      const rows = Array.isArray(result.sessions) ? result.sessions : [];
      for (const row of rows) {
        const link = ticketLinkOf(row);
        if (!link || link.workspaceId !== args.workspace) continue;
        if (args.only && link.ticketId !== args.only) continue;
        const stored = tickets.get(link.ticketId);
        const ticketState: TicketState = stored === undefined ? "gone" : ticketStateOf(stored);
        const lastActivity = row.lastActivityAt ?? row.lastInteractionAt;
        const idleMs = typeof lastActivity === "number" ? Date.now() - lastActivity : undefined;
        const ageMs = typeof row.createdAt === "number" ? Date.now() - row.createdAt : undefined;
        const decision = decideArchive(
          {
            ticketState,
            hasActiveRun: row.hasActiveRun === true,
            idleMs,
            ageMs,
            archived: row.archived === true,
          },
          args.policy,
        );
        const idleMinutes = idleMs === undefined ? null : Math.round(idleMs / MINUTE);
        if (decision.action === "skip") {
          lines.push({ sessionKey: row.key, ticketId: link.ticketId, ticketState, idleMinutes, action: "skip", reason: decision.reason });
          continue;
        }
        if (!args.apply) {
          lines.push({ sessionKey: row.key, ticketId: link.ticketId, ticketState, idleMinutes, action: "archive", reason: `${decision.reason} (dry run)` });
          continue;
        }
        try {
          archiveSession(row);
          lines.push({ sessionKey: row.key, ticketId: link.ticketId, ticketState, idleMinutes, action: "archived", reason: decision.reason });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          lines.push({ sessionKey: row.key, ticketId: link.ticketId, ticketState, idleMinutes, action: "failed", reason: message });
        }
      }
      if (!result.hasMore || rows.length === 0) break;
      const next = typeof result.nextOffset === "number" ? result.nextOffset : offset + args.pageSize;
      if (next <= offset) break;
      offset = next;
    }

    if (args.json) {
      console.log(JSON.stringify({ workspace: args.workspace, apply: args.apply, lines }, null, 2));
    } else {
      for (const line of lines) {
        console.log(
          `${line.action.padEnd(8)} ${line.ticketId} ${line.ticketState.padEnd(11)} idle=${line.idleMinutes ?? "?"}m ${line.sessionKey} — ${line.reason}`,
        );
      }
      const counts = lines.reduce<Record<string, number>>((acc, line) => {
        acc[line.action] = (acc[line.action] ?? 0) + 1;
        return acc;
      }, {});
      console.log(
        `session-sweep: ${lines.length} linked session(s) ${args.apply ? "examined" : "examined (dry run)"} — ${Object.entries(counts)
          .map(([action, count]) => `${count} ${action}`)
          .join(", ") || "nothing to do"}`,
      );
    }
    return lines.some((line) => line.action === "failed") ? 1 : 0;
  } finally {
    releaseLock();
  }
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    console.error(`session-sweep: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}

export { run, parseArgs, ticketLinkOf };
