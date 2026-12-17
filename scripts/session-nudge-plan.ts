/**
 * ticket: which linked sessions deserve a wake-up? (ob-3i5.34.6)
 *
 * Plan-only by design: this prints the nudges that are due and, with
 * `--record`, counts the attempts so the next pass respects the cap and the
 * cooldown. The sending happens in an agent turn that has `sessions_send`; a
 * command or script payload cannot start a turn in another session.
 *
 * Usage:
 *   node scripts/session-nudge-plan.ts [--json] [--record]
 *     [--workspace openclaw-factory] [--idle-minutes 30] [--in-progress-minutes 90]
 *     [--max-per-ticket 2] [--cooldown-minutes 30] [--enabled false]
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  DEFAULT_NUDGE_POLICY,
  DEFAULT_NUDGE_PROMPT,
  decideNudge,
  nudgeMessage,
} from "../src/shared/nudge-policy.ts";
import type { NudgePolicyConfig } from "../src/shared/nudge-policy.ts";

const STATE_PATH = path.join(homedir(), ".openclaw", "state", "factory-nudges.json");
const CONFIG_KEY = "plugins.entries.factory.config.sessions.wakeUpEnabled";
const MINUTE = 60_000;

interface Args {
  workspace: string;
  repo: string;
  json: boolean;
  record: boolean;
  policy: NudgePolicyConfig;
  prompt: string;
}

interface SessionRow {
  key: string;
  hasActiveRun?: boolean;
  archived?: boolean;
  lastActivityAt?: number;
  lastInteractionAt?: number;
  pluginExtensions?: { pluginId?: string; namespace?: string; value?: unknown }[];
}

interface Attempt {
  attempts: number;
  lastAt: number;
}

interface Due {
  sessionKey: string;
  ticketId: string;
  title?: string;
  message: string;
  reason: string;
}

function parseArgs(argv: string[]): Args {
  const args: Args = {
    workspace: "openclaw-factory",
    repo: process.cwd(),
    json: false,
    record: false,
    policy: { ...DEFAULT_NUDGE_POLICY },
    prompt: DEFAULT_NUDGE_PROMPT,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const next = () => argv[++index] ?? "";
    switch (flag) {
      case "--workspace":
        args.workspace = next();
        break;
      case "--repo":
        args.repo = next();
        break;
      case "--json":
        args.json = true;
        break;
      case "--record":
        args.record = true;
        break;
      case "--idle-minutes":
        args.policy = { ...args.policy, idleMinutes: Number(next()) };
        break;
      case "--in-progress-minutes":
        args.policy = { ...args.policy, inProgressMinutes: Number(next()) };
        break;
      case "--max-per-ticket":
        args.policy = { ...args.policy, maxPerTicket: Number(next()) };
        break;
      case "--cooldown-minutes":
        args.policy = { ...args.policy, cooldownMinutes: Number(next()) };
        break;
      case "--enabled":
        args.policy = { ...args.policy, enabled: next() !== "false" };
        break;
      case "--config":
        args.policy = { ...args.policy, enabled: wakeUpEnabledFromConfig() };
        break;
      case "--prompt":
        args.prompt = next();
        break;
      default:
        throw new Error(`unknown argument: ${flag}`);
    }
  }
  return args;
}

/** Operator switch from settings; unreadable config keeps the documented default. */
function wakeUpEnabledFromConfig(): boolean {
  try {
    const output = execFileSync("openclaw", ["config", "get", CONFIG_KEY], {
      encoding: "utf8",
      timeout: 20_000,
    }).trim();
    const parsed = JSON.parse(output);
    return parsed !== false;
  } catch {
    return true;
  }
}

function gatewayCall(method: string, params: unknown): unknown {
  const output = execFileSync("openclaw", ["gateway", "call", method, "--params", JSON.stringify(params)], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const body = output.startsWith("Gateway call") ? output.slice(output.indexOf("\n") + 1) : output;
  return JSON.parse(body);
}

interface TicketRow {
  id: string;
  status?: string;
  started_at?: string;
  title?: string;
}

function readFactory(repo: string): Map<string, TicketRow> {
  const output = execFileSync("bd", ["-C", repo, "list", "--all", "--json"], {
    encoding: "utf8",
    timeout: 60_000,
  });
  const rows = JSON.parse(output) as TicketRow[];
  return new Map(rows.map((row) => [row.id, row]));
}

function readState(): Record<string, Attempt> {
  try {
    if (!existsSync(STATE_PATH)) return {};
    return JSON.parse(readFileSync(STATE_PATH, "utf8")) as Record<string, Attempt>;
  } catch {
    return {};
  }
}

function writeState(state: Record<string, Attempt>): void {
  mkdirSync(path.dirname(STATE_PATH), { recursive: true });
  writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`);
}

function linkOf(row: SessionRow): { workspaceId: string; ticketId: string } | undefined {
  if (!Array.isArray(row.pluginExtensions)) return undefined;
  for (const entry of row.pluginExtensions) {
    if (entry?.pluginId !== "factory" || entry?.namespace !== "ticket") continue;
    const value = entry.value as { workspaceId?: unknown; ticketId?: unknown };
    if (typeof value?.workspaceId !== "string" || typeof value?.ticketId !== "string") return undefined;
    return { workspaceId: value.workspaceId, ticketId: value.ticketId };
  }
  return undefined;
}

function plan(args: Args): { due: Due[]; skipped: { ticketId: string; reason: string }[] } {
  const tickets = readFactory(args.repo);
  const state = readState();
  const due: Due[] = [];
  const skipped: { ticketId: string; reason: string }[] = [];
  const now = Date.now();
  let offset = 0;
  for (let page = 0; page < 20; page += 1) {
    const result = gatewayCall("sessions.list", {
      limit: 100,
      offset,
      archived: "all",
    }) as { sessions?: SessionRow[]; hasMore?: boolean; nextOffset?: number };
    const rows = Array.isArray(result.sessions) ? result.sessions : [];
    for (const row of rows) {
      const link = linkOf(row);
      if (!link || link.workspaceId !== args.workspace) continue;
      const ticket = tickets.get(link.ticketId);
      const startedAt = ticket?.started_at ? Date.parse(ticket.started_at) : Number.NaN;
      const lastActivity = row.lastActivityAt ?? row.lastInteractionAt;
      const attempt = state[link.ticketId];
      const decision = decideNudge(
        {
          ticketState: ticket === undefined ? "gone" : (ticket.status ?? "unknown"),
          hasActiveRun: row.hasActiveRun === true,
          idleMs: typeof lastActivity === "number" ? now - lastActivity : undefined,
          inProgressMs: Number.isFinite(startedAt) ? now - startedAt : undefined,
          archived: row.archived === true,
          attempts: attempt?.attempts ?? 0,
          sinceLastNudgeMs: attempt ? now - attempt.lastAt : undefined,
        },
        args.policy,
      );
      if (decision.action === "skip") {
        skipped.push({ ticketId: link.ticketId, reason: decision.reason });
        continue;
      }
      due.push({
        sessionKey: row.key,
        ticketId: link.ticketId,
        ...(ticket?.title ? { title: ticket.title } : {}),
        message: nudgeMessage(args.prompt, { ticketId: link.ticketId, ...(ticket?.title ? { title: ticket.title } : {}) }),
        reason: decision.reason,
      });
    }
    if (!result.hasMore || rows.length === 0) break;
    const next = typeof result.nextOffset === "number" ? result.nextOffset : offset + 100;
    if (next <= offset) break;
    offset = next;
  }
  if (args.record) {
    for (const item of due) {
      const previous = state[item.ticketId];
      state[item.ticketId] = { attempts: (previous?.attempts ?? 0) + 1, lastAt: now };
    }
    // A ticket that left in_progress forgets its cycle, so a later run starts clean.
    for (const ticketId of Object.keys(state)) {
      const ticket = tickets.get(ticketId);
      if (ticket && ticket.status !== "in_progress") delete state[ticketId];
    }
    writeState(state);
  }
  return { due, skipped };
}

function run(argv: string[]): number {
  const args = parseArgs(argv);
  // The scheduler service owns phase routing, accepted-send receipts and
  // escalation now. Do not let an old automation continue maintaining this
  // independent JSON ledger and duplicate a model wake-up.
  if (args.record) {
    const result = {
      due: [],
      skipped: [{ ticketId: "*", reason: "legacy trigger disabled: recovery is owned by factory scheduler state" }],
    };
    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`session-nudge: nothing due (${result.skipped[0]!.reason})`);
    return 0;
  }
  const result = plan(args);
  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!result.due.length) {
    console.log(`session-nudge: nothing due (${result.skipped.length} considered)`);
  } else {
    for (const item of result.due) {
      console.log(`nudge ${item.ticketId} ${item.sessionKey} — ${item.reason}`);
      console.log(`  ${item.message}`);
    }
  }
  return 0;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) {
  try {
    process.exitCode = run(process.argv.slice(2));
  } catch (error) {
    console.error(`session-nudge: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 2;
  }
}

export { run, parseArgs, plan, MINUTE };
