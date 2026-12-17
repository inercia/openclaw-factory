/**
 * Cascade one assignment from an epic to all of its descendants.
 *
 * Assigning an epic without its children leaves the work undispatched, because
 * dispatch, filters and the scheduler all read the assignee of the ticket they
 * act on. This module keeps that cascade a sequence of independent, guarded
 * writes rather than a transaction:
 *
 *   - the epic is written first with the caller's expected assignee, so the
 *     visible intent is stored even when a descendant fails;
 *   - every descendant keeps its own --if-assignee guard with the value
 *     observed in the plan, so a concurrent change loses and is reported;
 *   - descendants owned by another agent are never overwritten unless the
 *     caller explicitly opted into reassigning them;
 *   - depth and total count are bounded, and a bound that was hit is reported.
 *
 * Only epics cascade. A plain ticket keeps the single-ticket path. Clearing an
 * epic's assignee does not touch descendants: that behaviour is deliberately
 * absent from this module.
 */

import {
  type CascadeAssignWrite,
  type CascadeBlocked,
  type CascadeCaps,
  type CascadeConflict,
  type CascadeCounts,
  type CascadeDisposition,
  type CascadeEntry,
  type CascadeFailureCode,
  type CascadeFailureEntry,
  type CascadeLimits,
  type CascadeOutcome,
  type CascadePlan,
  type CascadeTicket,
  type CascadeWriteResult,
} from "../../shared/cascade.ts";
import { decodeShowPayload } from "./decode.ts";
import type { FactoryReadResult } from "./runner.ts";

export type {
  CascadeAssignWrite,
  CascadeBlocked,
  CascadeCaps,
  CascadeConflict,
  CascadeCounts,
  CascadeDisposition,
  CascadeEntry,
  CascadeFailureCode,
  CascadeFailureEntry,
  CascadeLimits,
  CascadeOutcome,
  CascadePlan,
  CascadeTicket,
  CascadeWriteResult,
} from "../../shared/cascade.ts";

/** Safety bounds for one cascade. The caller can lower, never raise, them. */
export const CASCADE_LIMITS = { maxDepth: 4, maxDescendants: 100 } as const;

export class CascadeError extends Error {
  readonly code: CascadeFailureCode;

  constructor(code: CascadeFailureCode, message: string) {
    super(message);
    this.name = "CascadeError";
    this.code = code;
  }
}

/** Reads the store as the cascade needs it; injected for tests. */
export interface CascadeReadDeps {
  readonly read: (
    workspaceId: string,
    request:
      | { readonly command: "show"; readonly id: string }
      | { readonly command: "children"; readonly id: string },
  ) => Promise<FactoryReadResult<unknown>>;
}

/** Reads and writes the store as the cascade needs it; injected for tests. */
export interface CascadeDeps extends CascadeReadDeps {
  readonly write: (
    workspaceId: string,
    request: CascadeAssignWrite,
  ) => Promise<CascadeWriteResult>;
}

/** The guard only accepts stable agent ids; the same shape the write surface uses. */
const AGENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function assertCascadeAssignee(value: unknown): string {
  if (typeof value !== "string" || !value) {
    throw new CascadeError("unavailable", "Assigning a cascade needs a non-empty agent id");
  }
  if (!AGENT_ID.test(value)) {
    throw new CascadeError("unavailable", "Assignee is not a valid agent id");
  }
  return value;
}

function clampLimit(value: number | undefined, fallback: number, minimum: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.max(minimum, Math.min(fallback, Math.floor(value)));
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function ticketOf(row: Record<string, unknown>): CascadeTicket | undefined {
  const id = typeof row.id === "string" ? row.id : "";
  const title = typeof row.title === "string" ? row.title : "";
  const status = typeof row.status === "string" ? row.status : "";
  if (!id || !title || !status) return undefined;
  return {
    id,
    title,
    status,
    issueType: typeof row.issue_type === "string" && row.issue_type ? row.issue_type : "task",
    assignee: typeof row.assignee === "string" ? row.assignee : "",
  };
}

/** Children rows carry the assignee; a row without one is unassigned. */
export function decodeCascadeChildren(payload: unknown): {
  readonly factory: readonly CascadeTicket[];
  readonly invalidRows: number;
} {
  if (!Array.isArray(payload)) return { factory: [], invalidRows: 0 };
  const factory: CascadeTicket[] = [];
  let invalidRows = 0;
  for (const row of payload) {
    if (!record(row)) {
      invalidRows += 1;
      continue;
    }
    const ticket = ticketOf(row);
    if (!ticket) {
      invalidRows += 1;
      continue;
    }
    factory.push(ticket);
  }
  return { factory, invalidRows };
}

async function readEpic(
  deps: CascadeReadDeps,
  workspaceId: string,
  rootId: string,
): Promise<CascadeTicket> {
  const result = await deps.read(workspaceId, { command: "show", id: rootId });
  if (!result.ok) {
    const code = result.error.code === "not_found" ? "not_found" : "unavailable";
    throw new CascadeError(
      code,
      code === "not_found" ? "Issue not found" : "The issue could not be read",
    );
  }
  const decoded = decodeShowPayload(result.value);
  const issue = decoded.issues.find((row) => row.id === rootId);
  if (!issue) throw new CascadeError("not_found", "Issue not found");
  return {
    id: issue.id,
    title: issue.title,
    issueType: issue.issueType,
    status: issue.status,
    assignee: issue.assignee ?? "",
  };
}

function dispositionOf(
  ticket: CascadeTicket,
  assignee: string,
  reassignExisting: boolean,
): CascadeEntry {
  // "deferred" is this store's archive: archived work is left alone and said so.
  if (ticket.status === "deferred") {
    return { ...ticket, disposition: "blocked", reason: "archived" };
  }
  if (ticket.assignee === assignee) return { ...ticket, disposition: "same" };
  if (!ticket.assignee) return { ...ticket, disposition: "assign" };
  return {
    ...ticket,
    disposition: reassignExisting ? "reassign" : "conflict",
    ...(reassignExisting ? {} : { reason: "another agent" }),
  };
}

/**
 * Reads the tree below an epic and classifies every descendant. The read is
 * breadth-first so the reported ids follow the hierarchy even when a bound is
 * hit; no write happens here.
 */
export async function buildCascadePlan(
  deps: CascadeReadDeps,
  workspaceId: string,
  rootId: string,
  assignee: string,
  options: { readonly reassignExisting?: boolean; readonly limits?: CascadeLimits } = {},
): Promise<CascadePlan> {
  const target = assertCascadeAssignee(assignee);
  const epic = await readEpic(deps, workspaceId, rootId);
  if (epic.issueType !== "epic") {
    throw new CascadeError("not_epic", "Only an epic cascades its assignment to descendants");
  }
  const maxDepth = clampLimit(options.limits?.maxDepth, CASCADE_LIMITS.maxDepth, 1);
  const maxDescendants = clampLimit(
    options.limits?.maxDescendants,
    CASCADE_LIMITS.maxDescendants,
    1,
  );
  const reassignExisting = options.reassignExisting === true;
  const entries: CascadeEntry[] = [];
  const unreadable: string[] = [];
  let invalidRows = 0;
  let depthReached = false;
  let countReached = false;

  const queue: Array<{ readonly id: string; readonly depth: number }> = [
    { id: epic.id, depth: 0 },
  ];
  while (queue.length) {
    const node = queue.shift()!;
    const result = await deps.read(workspaceId, { command: "children", id: node.id });
    if (!result.ok) {
      // A subtree that cannot be read is reported, never treated as empty.
      unreadable.push(node.id);
      continue;
    }
    const decoded = decodeCascadeChildren(result.value);
    invalidRows += decoded.invalidRows;
    for (const child of decoded.factory) {
      if (entries.length >= maxDescendants) {
        countReached = true;
        break;
      }
      entries.push(dispositionOf(child, target, reassignExisting));
      if (child.issueType !== "epic") continue;
      if (node.depth + 1 >= maxDepth) {
        depthReached = true;
        continue;
      }
      queue.push({ id: child.id, depth: node.depth + 1 });
    }
    if (countReached) break;
  }

  const count = (disposition: CascadeDisposition) =>
    entries.filter((entry) => entry.disposition === disposition).length;
  const counts: CascadeCounts = {
    found: entries.length,
    assign: count("assign"),
    reassign: count("reassign"),
    same: count("same"),
    conflict: count("conflict"),
    blocked: count("blocked"),
  };
  return {
    epic,
    assignee: target,
    reassignExisting,
    entries,
    counts,
    caps: {
      maxDepth,
      maxDescendants,
      depthReached,
      countReached,
      unreadable,
      invalidRows,
    },
  };
}

function emptyOutcome(plan: CascadePlan): CascadeOutcome {
  return {
    epicId: plan.epic.id,
    assignee: plan.assignee,
    assigned: [],
    reassigned: [],
    skippedSame: plan.entries
      .filter((entry) => entry.disposition === "same")
      .map((entry) => entry.id),
    // A different assignee that was not explicitly reassigned is a reported
    // conflict even though no write was attempted for it.
    conflicts: plan.entries
      .filter((entry) => entry.disposition === "conflict")
      .map((entry) => ({ id: entry.id, title: entry.title, assignee: entry.assignee })),
    blocked: plan.entries
      .filter((entry) => entry.disposition === "blocked")
      .map((entry) => ({ id: entry.id, title: entry.title, reason: entry.reason ?? "blocked" })),
    failed: [],
    caps: plan.caps,
  };
}

/**
 * Plans and applies one cascade. The epic is written first; a refused epic
 * write stops the operation because the visible intent could not be stored.
 * Every descendant is then an independent guarded write and one failure never
 * hides the rest.
 */
export async function cascadeAssign(
  deps: CascadeDeps,
  workspaceId: string,
  input: {
    readonly rootId: string;
    readonly assignee: string;
    readonly expectedAssignee: string;
    readonly reassignExisting?: boolean;
    readonly limits?: CascadeLimits;
  },
): Promise<{ readonly plan: CascadePlan; readonly outcome: CascadeOutcome }> {
  const plan = await buildCascadePlan(deps, workspaceId, input.rootId, input.assignee, {
    ...(input.reassignExisting !== undefined ? { reassignExisting: input.reassignExisting } : {}),
    ...(input.limits ? { limits: input.limits } : {}),
  });
  const outcome = emptyOutcome(plan);

  const epicWrite = await deps.write(workspaceId, {
    kind: "assign",
    id: plan.epic.id,
    assignee: plan.assignee,
    expectedAssignee: input.expectedAssignee,
  });
  if (!epicWrite.ok) {
    const error = epicWrite.error ?? {
      code: "command_failed",
      message: "The assignment was refused",
    };
    throw new CascadeError(
      error.code === "conflict" || error.code === "claim_held" ? error.code : "unavailable",
      error.message,
    );
  }

  const assigned: string[] = [];
  const reassigned: string[] = [];
  const conflicts: CascadeConflict[] = [];
  const failed: CascadeFailureEntry[] = [];
  for (const entry of plan.entries) {
    if (entry.disposition !== "assign" && entry.disposition !== "reassign") continue;
    const write = await deps.write(workspaceId, {
      kind: "assign",
      id: entry.id,
      assignee: plan.assignee,
      // The guard is the value this run observed, not a fresh read: a change
      // between the confirmation and the write must lose instead of be lost.
      expectedAssignee: entry.assignee,
    });
    if (write.ok) {
      assigned.push(entry.id);
      if (entry.disposition === "reassign") reassigned.push(entry.id);
      continue;
    }
    const error = write.error ?? {
      code: "command_failed",
      message: "The assignment was refused",
    };
    if (error.code === "conflict" || error.code === "claim_held") {
      conflicts.push({ id: entry.id, title: entry.title, assignee: entry.assignee });
    } else {
      failed.push({ id: entry.id, code: error.code, message: error.message });
    }
  }
  return {
    plan,
    outcome: {
      ...outcome,
      assigned,
      reassigned,
      // Planned conflicts plus the writes whose guard lost while in flight.
      conflicts: [...outcome.conflicts, ...conflicts],
      failed,
    },
  };
}

/** Total tickets a cascade may write, including the epic itself. */
export function cascadeWriteCount(plan: CascadePlan): number {
  return 1 + plan.counts.assign + plan.counts.reassign;
}
