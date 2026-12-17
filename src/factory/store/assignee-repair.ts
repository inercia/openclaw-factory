import { WRITABLE_STATUSES, type WritableStatus } from "./write-commands.ts";
import { classifyAssignee } from "../../shared/assignees.ts";
import { decodeShowPayload } from "./decode.ts";
import type { RepairResult } from "../../shared/assignee-repair.ts";
import type { FactoryRepository } from "./repository.ts";
import type { FactoryWriteResult } from "./runner.ts";
import type { FactoryWriteRequest } from "./write-commands.ts";

export type { RepairResult } from "../../shared/assignee-repair.ts";

type RecordValue = Record<string, unknown>;
const record = (value: unknown): value is RecordValue =>
  value !== null && typeof value === "object" && !Array.isArray(value);

export interface RepairDependencies {
  readonly reader: FactoryRepository;
  readonly writer: {
    write(workspaceId: string, request: FactoryWriteRequest): Promise<FactoryWriteResult>;
  };
  readonly request: (method: string, params: RecordValue) => Promise<unknown>;
  readonly log: (message: string) => void;
}

/** Full, bounded server-side listing. A failed/partial list never proves idle. */
async function linkedRunsIdle(
  request: RepairDependencies["request"],
  workspaceId: string,
  issueId: string,
): Promise<boolean> {
  let offset = 0;
  for (let page = 0; page < 20; page++) {
    const result = await request("sessions.list", { archived: "all", limit: 200, offset });
    if (!record(result) || !Array.isArray(result.sessions)) throw new Error("Session listing unavailable");
    for (const row of result.sessions) {
      if (!record(row)) throw new Error("Invalid session row");
      // Full Gateway rows omit pluginExtensions when no extension was stored.
      for (const extension of Array.isArray(row.pluginExtensions) ? row.pluginExtensions : []) {
        if (!record(extension) || extension.pluginId !== "factory" || extension.namespace !== "ticket") continue;
        const value = extension.value;
        if (record(value) && value.workspaceId === workspaceId && value.ticketId === issueId) {
          if (row.hasActiveRun !== false) return false;
        }
      }
    }
    if (result.hasMore === false) return true;
    if (result.hasMore !== true || typeof result.nextOffset !== "number" || result.nextOffset <= offset) {
      throw new Error("Incomplete session listing");
    }
    offset = result.nextOffset;
  }
  throw new Error("Session listing budget exceeded");
}

/** Repair is explicit and never retries a failed guard or an uncertain write. */
export async function repairAssignee(
  deps: RepairDependencies,
  workspaceId: string,
  issueId: string,
  expectedAssignee: string,
): Promise<RepairResult> {
  const base = { issueId, previous: expectedAssignee };
  try {
    const roster = await deps.request("agents.list", {});
    if (!record(roster) || !Array.isArray(roster.agents) ||
        !roster.agents.every((agent) => record(agent) && typeof agent.id === "string")) {
      return { ...base, status: "unavailable", message: "Agent roster unavailable" };
    }
    const ids = roster.agents.map((agent) => (agent as RecordValue).id as string);
    const detected = classifyAssignee(expectedAssignee, ids);
    if (detected.matches.length > 1) return { ...base, status: "ambiguous" };
    if (detected.matches.length !== 1) return { ...base, status: "not_detected" };
    const assignee = detected.matches[0]!;
    const read = await deps.reader.read<unknown>(workspaceId, { command: "show", id: issueId });
    if (!read.ok) return { ...base, status: "unavailable", message: "Ticket read failed" };
    const issue = decodeShowPayload(read.value).issues.find((row) => row.id === issueId);
    if (!issue) return { ...base, status: "unavailable", message: "Ticket unavailable" };
    if (issue.assignee === assignee) return { ...base, assignee, status: "unchanged" };
    if ((issue.assignee ?? "") !== expectedAssignee) return { ...base, status: "conflict" };
    // In bd 1.3.4, in_progress + assignee is the live-claim boundary.
    // Repair has no authority to override another actor, even without a session.
    if ((issue.status === "in_progress" || issue.status === "hooked") || !(await linkedRunsIdle(deps.request, workspaceId, issueId))) {
      return { ...base, assignee, status: "busy" };
    }

    if (!(WRITABLE_STATUSES as readonly string[]).includes(issue.status)) {
      return { ...base, status: "unavailable", message: "Unsupported ticket status" };
    }
    const summary = JSON.stringify({ issueId, previous: expectedAssignee, assignee });
    // Record intent before changing assignment: an audit failure must not leave
    // an unaudited mutation. A failed guard leaves this explicitly an intent.
    const intent = await deps.writer.write(workspaceId, {
      kind: "comment", id: issueId, text: "Assignee repair requested (guarded, explicit): " + summary,
    });
    if (!intent.ok) return { ...base, assignee, status: "unavailable", message: "Audit intent failed; assignment unchanged" };
    // Recheck run facts immediately before the guarded write, after the audit.
    if (!(await linkedRunsIdle(deps.request, workspaceId, issueId))) return { ...base, assignee, status: "busy" };
    const write = await deps.writer.write(workspaceId, {
      kind: "assign", id: issueId, assignee, expectedAssignee, expectedStatus: issue.status as WritableStatus,
    });
    if (!write.ok) {
      deps.log("factory: assignee repair refused " + summary + " code=" + write.error.code);
      return { ...base, assignee, status: write.error.code === "conflict" ? "conflict" : "unavailable", message: "Guarded assignment refused; not retried" };
    }
    deps.log("factory: assignee repaired " + summary);
    const audit = await deps.writer.write(workspaceId, {
      kind: "comment", id: issueId, text: "Assignee repair completed: " + summary,
    });
    if (!audit.ok) return { ...base, assignee, status: "audit_failed", message: "Assignment repaired; intent recorded, completion comment failed; do not retry" };
    return { ...base, assignee, status: "repaired" };
  } catch {
    return { ...base, status: "unavailable", message: "Repair could not be verified; no automatic retry" };
  }
}
