/**
 * Client side of an epic assignment cascade (ob-3i5.88).
 *
 * The gateway owns the traversal, the guards and the caps; this module only
 * turns its plan into the confirmation the operator reads and its outcome into
 * the report the board shows. Nothing here writes: a declined confirmation
 * leaves the epic and every descendant untouched.
 */

import type { CascadeCaps, CascadeOutcome, CascadePlan } from "../../../src/shared/cascade.ts";
import { t } from "../../i18n/index.ts";
import type { FactoryCard } from "./types.ts";

/** An epic is the native issue type the adapter captured, never a guess. */
export function isEpicCard(card: FactoryCard): boolean {
  return card.metadata?.tickets?.type === "epic";
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === "string");
}

function capsOf(value: unknown): CascadeCaps | undefined {
  if (!record(value)) return undefined;
  const maxDepth = number(value.maxDepth);
  const maxDescendants = number(value.maxDescendants);
  const unreadable = stringList(value.unreadable);
  if (maxDepth === undefined || maxDescendants === undefined || unreadable === undefined) {
    return undefined;
  }
  return {
    maxDepth,
    maxDescendants,
    depthReached: value.depthReached === true,
    countReached: value.countReached === true,
    unreadable,
    invalidRows: number(value.invalidRows) ?? 0,
  };
}

/** Reads the gateway plan payload; a malformed answer is not an empty epic. */
export function normalizeCascadePlan(payload: unknown): CascadePlan | undefined {
  const plan = record(payload) && record(payload.plan) ? payload.plan : undefined;
  if (!plan) return undefined;
  const epic = record(plan.epic) ? plan.epic : undefined;
  const counts = record(plan.counts) ? plan.counts : undefined;
  const caps = capsOf(plan.caps);
  if (!epic || typeof epic.id !== "string" || !counts || !caps) return undefined;
  if (!Array.isArray(plan.entries)) return undefined;
  const entries = plan.entries.flatMap((entry) => {
    if (!record(entry) || typeof entry.id !== "string" || typeof entry.disposition !== "string") {
      return [];
    }
    return [{
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title : entry.id,
      issueType: typeof entry.issueType === "string" ? entry.issueType : "task",
      status: typeof entry.status === "string" ? entry.status : "open",
      assignee: typeof entry.assignee === "string" ? entry.assignee : "",
      disposition: entry.disposition as CascadePlan["entries"][number]["disposition"],
      ...(typeof entry.reason === "string" ? { reason: entry.reason } : {}),
    }];
  });
  return {
    epic: {
      id: epic.id,
      title: typeof epic.title === "string" ? epic.title : epic.id,
      issueType: typeof epic.issueType === "string" ? epic.issueType : "epic",
      status: typeof epic.status === "string" ? epic.status : "open",
      assignee: typeof epic.assignee === "string" ? epic.assignee : "",
    },
    assignee: typeof plan.assignee === "string" ? plan.assignee : "",
    reassignExisting: plan.reassignExisting === true,
    entries,
    counts: {
      found: number(counts.found) ?? entries.length,
      assign: number(counts.assign) ?? 0,
      reassign: number(counts.reassign) ?? 0,
      same: number(counts.same) ?? 0,
      conflict: number(counts.conflict) ?? 0,
      blocked: number(counts.blocked) ?? 0,
    },
    caps,
  };
}

function conflictList(value: unknown): CascadeOutcome["conflicts"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!record(entry) || typeof entry.id !== "string") return [];
    return [{
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title : entry.id,
      assignee: typeof entry.assignee === "string" ? entry.assignee : "",
    }];
  });
}

function blockedList(value: unknown): CascadeOutcome["blocked"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!record(entry) || typeof entry.id !== "string") return [];
    return [{
      id: entry.id,
      title: typeof entry.title === "string" ? entry.title : entry.id,
      reason: typeof entry.reason === "string" ? entry.reason : "blocked",
    }];
  });
}

function failedList(value: unknown): CascadeOutcome["failed"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (!record(entry) || typeof entry.id !== "string") return [];
    return [{
      id: entry.id,
      code: typeof entry.code === "string" ? entry.code : "command_failed",
      message: typeof entry.message === "string" ? entry.message : "",
    }];
  });
}

/** Reads the gateway write payload; the outcome carries what actually landed. */
export function normalizeCascadeOutcome(payload: unknown): CascadeOutcome | undefined {
  // The transport hands back { card, cascade }; a raw gateway answer carries
  // { schemaVersion, workspaceId, result }. Accept both so the epic card and
  // the board are refreshed from the write that actually landed.
  const result =
    record(payload) && record(payload.cascade)
      ? payload.cascade
      : record(payload) && record(payload.result)
        ? payload.result
        : undefined;
  const caps = result ? capsOf(result.caps) : undefined;
  if (!record(result) || !caps || typeof result.epicId !== "string") return undefined;
  const assigned = stringList(result.assigned);
  const reassigned = stringList(result.reassigned);
  const skippedSame = stringList(result.skippedSame);
  if (!assigned || !reassigned || !skippedSame) return undefined;
  return {
    epicId: result.epicId,
    assignee: typeof result.assignee === "string" ? result.assignee : "",
    assigned,
    reassigned,
    skippedSame,
    conflicts: conflictList(result.conflicts),
    blocked: blockedList(result.blocked),
    failed: failedList(result.failed),
    caps,
  };
}

function capDetail(caps: CascadeCaps): string {
  const parts: string[] = [];
  if (caps.depthReached) parts.push(`depth ${caps.maxDepth}`);
  if (caps.countReached) parts.push(`count ${caps.maxDescendants}`);
  if (caps.unreadable.length) parts.push(`unreadable ${caps.unreadable.join(", ")}`);
  if (caps.invalidRows) parts.push(`unreadable rows ${caps.invalidRows}`);
  return parts.join("; ");
}

function boundedIds(ids: readonly string[]): string {
  const shown = ids.slice(0, 6);
  return ids.length > shown.length ? `${shown.join(", ")} +${ids.length - shown.length}` : shown.join(", ");
}

/** Explains why a plan is unsafe to apply in full. */
export function cascadePlanCapWarning(plan: CascadePlan): string | undefined {
  const { caps } = plan;
  if (!caps.depthReached && !caps.countReached && !caps.unreadable.length && !caps.invalidRows) {
    return undefined;
  }
  return t("factory.cascadeCapped", { detail: capDetail(caps) });
}

/** The confirmation shown on the epic before anything is written. */
export function cascadePlanPrompt(plan: CascadePlan): string {
  const lines = [
    t("factory.cascadeConfirm", { agent: plan.assignee, count: String(plan.counts.found) }),
    t("factory.cascadeSummary", {
      unassigned: String(plan.counts.assign),
      same: String(plan.counts.same),
      different: String(plan.counts.conflict + plan.counts.reassign),
      blocked: String(plan.counts.blocked),
    }),
  ];
  const warning = cascadePlanCapWarning(plan);
  if (warning) lines.push(warning);
  if (plan.counts.conflict > 0) {
    lines.push(t("factory.cascadeConflictHint", { count: String(plan.counts.conflict) }));
  }
  return lines.join("\n");
}

/** The explicit opt-in for descendants that already have another agent. */
export function cascadeReassignPrompt(plan: CascadePlan): string {
  const conflicts = plan.entries.filter((entry) => entry.disposition === "conflict");
  const rows = conflicts.slice(0, 10).map((entry) => `${entry.id} — ${entry.assignee}`);
  const more = conflicts.length > rows.length ? `\n+${conflicts.length - rows.length}` : "";
  return [
    t("factory.cascadeReassign", { count: String(conflicts.length), agent: plan.assignee }),
    ...rows,
  ].join("\n") + more;
}

/** The report the board keeps after a cascade, whatever it achieved. */
export function cascadeOutcomeText(outcome: CascadeOutcome): string {
  const lines = [
    t("factory.cascadeResult", {
      agent: outcome.assignee,
      assigned: String(outcome.assigned.length),
      reassigned: String(outcome.reassigned.length),
      same: String(outcome.skippedSame.length),
      conflicts: String(outcome.conflicts.length),
      failed: String(outcome.failed.length),
    }),
  ];
  if (outcome.failed.length) {
    lines.push(t("factory.cascadeFailed", {
      ids: boundedIds(outcome.failed.map((entry) => entry.id)),
    }));
  }
  if (outcome.conflicts.length) {
    lines.push(t("factory.cascadeSkipped", {
      ids: boundedIds(outcome.conflicts.map((entry) => entry.id)),
    }));
  }
  if (outcome.blocked.length) {
    lines.push(t("factory.cascadeBlocked", {
      ids: boundedIds(outcome.blocked.map((entry) => entry.id)),
    }));
  }
  if (outcome.caps.depthReached || outcome.caps.countReached || outcome.caps.unreadable.length) {
    lines.push(t("factory.cascadeCapped", { detail: capDetail(outcome.caps) }));
  }
  return lines.join(" ");
}
